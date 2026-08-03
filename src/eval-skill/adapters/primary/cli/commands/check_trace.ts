/** Primary adapter: `check_trace`'s CLI entry point. Port of
 * `check_trace.py`'s `main` — argv parsing, `-h`/`--help`, and the
 * stdout/stderr + exit-code contract. Moved verbatim from the flat
 * `check_trace.ts` (behavior-pinned; do not "improve").
 *
 * Exit codes: 0 = all checks passed, 1 = at least one check failed,
 * 2 = harness failure (missing/empty/unparseable events file) — never a
 * target verdict. Malformed arguments (invalid regex, a malformed --order
 * pair, or no assertion flag at all) are also exit 2, never 0 or 1 — this
 * was a real regression once (commit 3e15e0a), pytest pins it explicitly.
 *
 * The only side effect this command needs is plain file I/O (reading
 * events_path via `loadEvents`/probing it via `isFile`) — both live in
 * `core/application/use-cases/check_trace.ts`. This adapter may only import
 * `core/**`/`shared/**` (never `composition/check_trace.ts`), so it never
 * constructs the real adapter itself: `createMain(deps)` takes the wired
 * `CheckTraceUseCase` as an explicit parameter — plain dependency injection,
 * no service-locator/mutable-slot indirection. `composition/check_trace.ts`
 * builds the real instance and calls `createMain(...)` once, at wiring
 * time, exporting the result as `main`. */

import {
  EXTRACTORS,
  partitionComma,
  runChecks,
  type CliName,
  type TraceAssertions,
} from "../../../../core/domain/check_trace";
import type { CheckTraceUseCase } from "../../../../core/application/use-cases/check_trace";
import { pyRepr } from "../../../../shared/py";

// ---------------------------------------------------------------------------
// CLI argument parsing
//
// argparse has no Bun built-in equivalent, so this is a small hand-rolled
// parser scoped to exactly this script's flags (kept in this file, not a
// shared module, per the port's "flat per-script file" constraint). It
// supports both `--flag value` and `--flag=value` forms, matching every
// invocation shape used by the pytest suite and by SKILL.md's usage
// examples. Argparse-level failures (missing --cli, bad --cli choice,
// unrecognized argument, missing positional) exit 2 with a short
// `error: ...` line — these are not byte-matched against argparse's
// auto-generated usage text because no pytest case pins that text; only
// the exit code (2, argparse's own convention) is a documented contract.

interface ParsedCliArgs {
  eventsPath: string;
  cli: CliName;
  ran: string[];
  notRan: string[];
  order: string[];
  maxCommands: number | null;
  json: boolean;
}

class CliUsageError extends Error {}

/** Short, hand-written stand-in for argparse's auto-generated `-h`/`--help`
 * output. Not a byte-for-byte reproduction of argparse's usage-block
 * formatting (no pytest case pins that text — only the exit code is a
 * documented contract, same rationale as the argparse-level error messages
 * above) but covers every flag so a human running `--help` gets real use out
 * of it. */
const HELP_TEXT = `usage: check_trace.ts [-h] --cli {claude,codex} [--ran RAN]
                       [--not-ran NOT_RAN] [--order ORDER]
                       [--max-commands MAX_COMMANDS] [--json]
                       events_path

Deterministic trace assertions over a run's events.jsonl.

positional arguments:
  events_path           path to the run's events.jsonl

options:
  -h, --help            show this help message and exit
  --cli {claude,codex}  which platform produced the events
  --ran RAN             regex an executed command must match (repeatable)
  --not-ran NOT_RAN     regex no executed command may match (repeatable)
  --order ORDER         "RX1,RX2" — first RX1 match must precede first RX2
                        match
  --max-commands MAX_COMMANDS
                        fail when more than N commands were executed
  --json                emit JSON`;

/** Signals `-h`/`--help` was seen where argparse would treat it as its own
 * option — as opposed to appearing in the *value* slot of a preceding
 * option that still needs an argument, which is a different, exit-2 error
 * path (see `takeValue` below). Caught separately from `CliUsageError` in
 * `main` so it exits 0 with help text instead of 2 with an error line. */
class HelpRequested extends Error {}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  let eventsPath: string | null = null;
  let cli: CliName | null = null;
  const ran: string[] = [];
  const notRan: string[] = [];
  const order: string[] = [];
  let maxCommands: number | null = null;
  let json = false;

  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;

    // `-h`/`--help` only means "show help" when it's being examined here,
    // at the top of the loop, as its OWN token — i.e. argparse is deciding
    // what kind of option (or positional) this position is. A `-h`/`--help`
    // sitting in the *value* slot of a preceding option (`--not-ran -h`) is
    // never reached by this check at all: `takeValue` below consumes it via
    // `i += 2` before the loop ever loops back around to inspect it, and
    // — per argparse's own behavior — a value slot that looks like another
    // option string is instead rejected as a missing argument (see
    // `takeValue`), never treated as help. That ordering is what keeps
    // `--not-ran -h` (asserting "no command ran `-h`") from being silently
    // swallowed into a false "help requested, exit 0" instead of the
    // exit-2 "expected one argument" argparse itself gives.
    if (token === "-h" || token === "--help") {
      throw new HelpRequested();
    }

    if (!token.startsWith("--")) {
      if (eventsPath !== null) {
        throw new CliUsageError(`unrecognized arguments: ${token}`);
      }
      eventsPath = token;
      i += 1;
      continue;
    }

    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inlineValue = eq >= 0 ? token.slice(eq + 1) : null;

    const takeValue = (): string => {
      if (inlineValue !== null) {
        i += 1;
        return inlineValue;
      }
      const next = argv[i + 1];
      // A missing next token, OR one that itself looks like another option
      // (starts with "-" — this is what makes `--not-ran -h`, `--ran -x`,
      // `--cli -h`, etc. all fail with "expected one argument" in argparse
      // rather than silently consuming the flag-shaped token as this
      // option's value). Note this is a simplification of argparse's own
      // rule, which special-cases tokens that merely *look* like negative
      // numbers (e.g. `--not-ran -5` IS accepted as the value "-5" by real
      // argparse, since none of this parser's options look like negative
      // numbers) — untested by the pytest suite and not exercised by any
      // documented usage of this script, so not replicated here.
      if (next === undefined || next.startsWith("-")) {
        throw new CliUsageError(`argument ${name}: expected one argument`);
      }
      i += 2;
      return next;
    };

    switch (name) {
      case "--cli": {
        const value = takeValue();
        if (value !== "claude" && value !== "codex") {
          throw new CliUsageError(`argument --cli: invalid choice: '${value}' (choose from 'claude', 'codex')`);
        }
        // `value: string` doesn't narrow to the CliName literal union from
        // inequality checks alone (TS only eliminates from an existing
        // union, not from a wide `string`); the checks above already prove
        // it's one of the two literals, so assert it explicitly.
        cli = value as CliName;
        break;
      }
      case "--ran":
        ran.push(takeValue());
        break;
      case "--not-ran":
        notRan.push(takeValue());
        break;
      case "--order":
        order.push(takeValue());
        break;
      case "--max-commands": {
        const value = takeValue();
        // Mirrors Python's `int(value)`: only an optional sign followed by
        // one or more digits (surrounding whitespace allowed, same as
        // `int()`'s own stripping). This is deliberately stricter than
        // `Number()` coercion, which would also accept floats ("5.0"),
        // exponent notation ("1e1"), hex literals ("0x5"), and the empty
        // string (`Number("") === 0`) — all of which Python's `int()`
        // rejects with a `ValueError` that argparse turns into this same
        // "invalid int value" exit-2 path.
        if (!/^\s*[+-]?\d+\s*$/.test(value)) {
          throw new CliUsageError(`argument --max-commands: invalid int value: '${value}'`);
        }
        maxCommands = Number(value);
        break;
      }
      case "--json":
        if (inlineValue !== null) {
          throw new CliUsageError(`argument --json: ignored explicit argument '${inlineValue}'`);
        }
        json = true;
        i += 1;
        break;
      default:
        throw new CliUsageError(`unrecognized arguments: ${token}`);
    }
  }

  if (eventsPath === null) {
    throw new CliUsageError("the following arguments are required: events_path");
  }
  if (cli === null) {
    throw new CliUsageError("the following arguments are required: --cli");
  }

  return { eventsPath, cli, ran, notRan, order, maxCommands, json };
}

// ---------------------------------------------------------------------------
// main

/** `re.compile(pattern)` equivalent: null when the pattern compiles, the
 * engine's error message otherwise. Message text is JS RegExp's own (not
 * Python's re.error text) — no pytest case pins the message body, only the
 * resulting exit code. */
function regexCompileError(pattern: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Builds `main(argv)`, closing over the already-wired `CheckTraceUseCase`
 * (real `loadEvents`/`isFile`, bound to the real fs adapter by
 * `composition/check_trace.ts`). Plain dependency injection: `deps` is an
 * ordinary function parameter, not a service-locator or a slot this module
 * writes into. The composition module calls `createMain(deps)` exactly
 * once, at wiring time, and exports the returned function as `main`. */
export function createMain(deps: CheckTraceUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    let args: ParsedCliArgs;
    try {
      args = parseCliArgs(argv);
    } catch (error) {
      if (error instanceof HelpRequested) {
        console.log(HELP_TEXT);
        return 0;
      }
      if (error instanceof CliUsageError) {
        console.error(`check_trace.ts: error: ${error.message}`);
        return 2;
      }
      throw error;
    }

    if (args.ran.length === 0 && args.notRan.length === 0 && args.order.length === 0 && args.maxCommands === null) {
      console.error(
        "HARNESS-FAILURE: no assertion flag given — pass at least one of " +
          "--ran, --not-ran, --order, or --max-commands",
      );
      return 2;
    }

    for (const pattern of [...args.ran, ...args.notRan]) {
      const error = regexCompileError(pattern);
      if (error !== null) {
        console.error(`HARNESS-FAILURE: invalid regex ${pyRepr(pattern)}: ${error}`);
        return 2;
      }
    }

    for (const pair of args.order) {
      const [rawFirst, rawSecond] = partitionComma(pair);
      const firstPattern = rawFirst.trim();
      const secondPattern = rawSecond.trim();
      if (firstPattern === "" || secondPattern === "") {
        console.error(
          `HARNESS-FAILURE: --order ${pyRepr(pair)} must be "RX1,RX2" with a ` +
            "non-empty regex on each side of the comma",
        );
        return 2;
      }
      for (const pattern of [firstPattern, secondPattern]) {
        const error = regexCompileError(pattern);
        if (error !== null) {
          console.error(`HARNESS-FAILURE: invalid regex ${pyRepr(pattern)} in --order ${pyRepr(pair)}: ${error}`);
          return 2;
        }
      }
    }

    if (!deps.isFile(args.eventsPath)) {
      console.error(`HARNESS-FAILURE: events file not found: ${args.eventsPath}`);
      return 2;
    }
    const events = deps.loadEvents(args.eventsPath);
    if (events.length === 0) {
      console.error(`HARNESS-FAILURE: no parseable events in ${args.eventsPath}`);
      return 2;
    }

    const commands = EXTRACTORS[args.cli](events);
    const assertions: TraceAssertions = {
      ran: args.ran,
      notRan: args.notRan,
      order: args.order,
      maxCommands: args.maxCommands,
    };
    const checks = runChecks(commands, assertions);
    const passedAll = checks.every((check) => check.passed);

    if (args.json) {
      console.log(
        JSON.stringify(
          { cli: args.cli, commands_total: commands.length, checks, passed_all: passedAll },
          null,
          2,
        ),
      );
    } else {
      for (const check of checks) {
        const tag = check.passed ? "PASS" : "FAIL";
        console.log(`[${tag}] ${check.check} — ${check.evidence}`);
      }
      console.log(`Result: ${passedAll ? "PASS" : "FAIL"} (${commands.length} commands examined)`);
    }

    return passedAll ? 0 : 1;
  };
}
