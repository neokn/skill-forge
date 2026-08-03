/** Primary adapter: `run_eval`'s CLI entry point. Port of `run_eval.py`'s
 * `main` -- argv parsing, `-h`/`--help`, and the stdout/stderr + exit-code
 * contract. Moved verbatim from the flat `run_eval.ts` (behavior-pinned; do
 * not "improve").
 *
 * The only side effects this command needs (runbook load, SKILL.md
 * existence probe, eval-set JSON read, `parseSkillMd`, `findProjectRoot`,
 * and the full `runEval` call) live behind `RunEvalUseCase` in
 * `core/application/use-cases/run_eval.ts`. This adapter may only import
 * `core/**`/`shared/**` (never `composition/run_eval.ts`), so it never
 * constructs the real adapters/deps singleton itself: `createMain(deps)`
 * takes the wired `RunEvalUseCase` as an explicit parameter -- plain
 * dependency injection, no service-locator/mutable-slot indirection.
 * `composition/run_eval.ts` builds the real instance and calls
 * `createMain(...)` once, at wiring time, exporting the result as
 * `main`. */

import { CLI_NAMES, type CliName } from "../../../../core/application/services/executors/index";
import type { RunEvalUseCase } from "../../../../core/application/use-cases/run_eval";
import {
  formatEvalOutputFileJson,
  formatEvalOutputJson,
  isPyFalsy,
  validateEvalSet,
  type EvalOutput,
  type RunEvalInvocation,
  type RunEvalOptions,
  type TriggerEvalItem,
} from "../../../../core/domain/run_eval";
import {
  assertFixtureExerciseDestination,
  isFixtureExerciseTarget,
  repoRootFromFixturePath,
} from "../../../../core/domain/run_behavioral";
import { UsageError } from "../../../../shared/errors";
import { pyRepr } from "../../../../shared/py";

// ---------------------------------------------------------------------------
// CLI argument parsing
//
// argparse has no Bun built-in equivalent, so this is a small hand-rolled
// parser scoped to exactly this script's flags (kept in this file, not a
// shared module, per the port's "flat per-script file" constraint), built
// on the same idiom as check_trace.ts/matrix_report.ts: `--flag value` and
// `--flag=value` both accepted, `-h`/`--help` recognized as its OWN token
// at the top of the loop (never swallowed as a value slot), and a value
// slot rejects a token that looks like another flag UNLESS that token
// looks like a negative number (`^-\d+$|^-\d*\.\d+$`) -- real argparse's
// own `_negative_number_matcher` exception, verified against a live
// `PYTHONPATH=. python3 scripts/run_eval.py` run: `--num-workers -1` and
// `--trigger-threshold -0.5` are BOTH accepted as values (not rejected as
// "expected one argument"), confirmed live against real argparse.

class CliUsageError extends Error {}
class HelpRequested extends Error {}

interface ParsedArgs {
  runbookPath: string | null;
  evalSetPath: string | null;
  skillPath: string | null;
  description: string | null;
  numWorkers: number;
  timeout: number;
  runsPerQuery: number | null;
  triggerThreshold: number;
  model: string | null;
  effort: string | null;
  cli: CliName | null;
  verbose: boolean;
  out: string | null;
}

/** argparse's own negative-number exception: a value slot that looks like
 * another option (`-` prefixed) is normally rejected as a missing
 * argument, EXCEPT when it looks like a negative number and the parser has
 * no option strings that themselves look like one -- true for every flag
 * in this script (its only short option is `-h`). Verified against real
 * argparse: `--num-workers -1`, `--trigger-threshold -0.5`, even
 * `--skill-path -5` (a STRING flag) all accept the negative-number-shaped
 * token as their value; `--model -foo` and `--num-workers -5e2` (no
 * exponent support in argparse's own matcher) do not. */
const NEGATIVE_NUMBER_PATTERN = /^-\d+$|^-\d*\.\d+$/;

/** Mirrors Python's `int()`: optional sign, one or more digits, optional
 * surrounding whitespace. Deliberately stricter than `Number()` coercion,
 * which also accepts floats ("5.0"), exponent notation ("1e1"), hex
 * literals ("0x5"), and the empty string -- all of which Python's `int()`
 * rejects with a `ValueError` that argparse turns into "invalid int
 * value". */
const INT_PATTERN = /^\s*[+-]?\d+\s*$/;

/** Mirrors Python's `float()` grammar IN FULL (constraint 13 is a MUST,
 * not narrowable to "nonsensical for a [0, 1] threshold" -- fix-round-1
 * correction of an earlier, too-narrow version of this pattern): optional
 * sign, then EITHER a decimal/scientific-notation number with optional
 * underscore digit-group separators (`5`, `5.`, `.5`, `5.5`, `1_000.5`,
 * `1e1_0`) OR the case-insensitive special tokens `"inf"`/`"infinity"`/
 * `"nan"`. Every acceptance/rejection below verified against a live
 * `python3 -c "float(...)"`:
 *   accept: "inf" "-inf" "+inf" "Infinity" "INFINITY" "nan" "NaN" "-nan"
 *           "1_000.5" "1_000" "1_0.5_0" "1_0_0_0.5" "1e1_0" "  inf  "
 *   reject: "" " " "_1000.5" "1000_.5" "1000._5" "1000.5_" "1__000.5"
 *           "1_e10" "1e_10" "0x5" "infi" "infinit" "naan"
 * An underscore is only valid strictly BETWEEN two digits (leading,
 * trailing, doubled, or adjacent to `.`/`e`/a sign all reject) --
 * `FLOAT_DIGITS` encodes exactly that via `\d(?:_?\d)*`. */
const FLOAT_DIGITS = String.raw`\d(?:_?\d)*`;
const FLOAT_NUMBER = String.raw`(?:${FLOAT_DIGITS}(?:\.(?:${FLOAT_DIGITS})?)?|\.${FLOAT_DIGITS})(?:[eE][+-]?${FLOAT_DIGITS})?`;
const FLOAT_SPECIAL = String.raw`inf(?:inity)?|nan`;
const FLOAT_PATTERN = new RegExp(`^\\s*[+-]?(?:${FLOAT_NUMBER}|${FLOAT_SPECIAL})\\s*$`, "i");

function isCliName(value: string): value is CliName {
  return (CLI_NAMES as readonly string[]).includes(value);
}

function parseIntFlag(name: string, raw: string): number {
  if (!INT_PATTERN.test(raw)) {
    throw new CliUsageError(`argument ${name}: invalid int value: '${raw}'`);
  }
  return Number(raw);
}

/** `Number(raw)` alone can't be used for the accepted forms above:
 * JS's `Number()` doesn't recognize lowercase `"infinity"`/`"inf"` (only
 * exact-case `"Infinity"`) and doesn't understand digit-group underscores
 * at all (`Number("1_000.5")` is `NaN`). This extracts the sign, checks
 * for the special tokens case-insensitively, and otherwise strips
 * underscores before delegating to `Number()` -- `FLOAT_PATTERN` above
 * already proved the shape is valid, so this never needs its own error
 * path. */
function parseFloatFlag(name: string, raw: string): number {
  if (!FLOAT_PATTERN.test(raw)) {
    throw new CliUsageError(`argument ${name}: invalid float value: '${raw}'`);
  }
  const trimmed = raw.trim();
  const signMatch = /^[+-]?/.exec(trimmed)!;
  const sign = signMatch[0] === "-" ? "-" : "";
  const body = trimmed.slice(signMatch[0].length);
  if (/^inf(?:inity)?$/i.test(body)) return sign === "-" ? -Infinity : Infinity;
  if (/^nan$/i.test(body)) return NaN;
  return Number(sign + body.replace(/_/g, ""));
}

function parseCliArgs(argv: string[]): ParsedArgs {
  let runbookPath: string | null = null;
  let evalSetPath: string | null = null;
  let skillPath: string | null = null;
  let description: string | null = null;
  let numWorkers = 4;
  let timeout = 30;
  // null = not given on the command line -- resolved in main() to the
  // runbook's `runs_per_configuration` when running in --runbook mode, or
  // 3 otherwise (matches this flag's own longstanding standalone default).
  let runsPerQuery: number | null = null;
  let triggerThreshold = 0.5;
  let model: string | null = null;
  let effort: string | null = null;
  let cli: CliName | null = null;
  let verbose = false;
  // Additive: writes the same JSON `formatEvalOutputJson` prints to stdout
  // to this path too (wrapped with an added `invocation` block) -- see
  // core/domain/run_eval.ts's `formatEvalOutputFileJson`. `null` (not
  // given) means stdout-only, today's behavior, byte-identical.
  let out: string | null = null;
  // Real argparse does NOT abort on the first unrecognized token -- it
  // defers each one into `extras` and keeps parsing (`parse_args()` is
  // `parse_known_args()` plus a check that `extras` ends up empty), so a
  // LATER `-h` in the same argv still wins and exits 0. Verified live:
  // `--bogus -h`, `--bogus foo -h`, and `--cli claude stray-token -h` all
  // print help and exit 0 in real argparse, never "unrecognized
  // arguments". Recognized-but-invalid values (bad --cli choice, a value
  // slot argparse can't fill, a mutex conflict) are NOT deferred this way
  // -- those still fire immediately, which is what keeps `--cli bogus -h`
  // (exit 2, "invalid choice") and `--runbook a --eval-set b -h` (exit 2,
  // "not allowed with") correct: an invalid CHOICE for a recognized flag
  // is a different case from the flag itself being unrecognized.
  const extras: string[] = [];

  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;

    // `-h`/`--help` only means "show help" when examined here, at the top
    // of the loop, as its OWN token -- a `-h`/`--help` sitting in the
    // *value* slot of a preceding option (`--model -h`) is never reached
    // by this check: `takeValue` below rejects it first (a value slot that
    // looks like another option is "expected one argument", never help;
    // verified live against real argparse).
    if (token === "-h" || token === "--help") {
      throw new HelpRequested();
    }

    if (!token.startsWith("--")) {
      extras.push(token);
      i += 1;
      continue;
    }

    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inlineValue = eq >= 0 ? token.slice(eq + 1) : null;

    const takeValue = (optName: string): string => {
      if (inlineValue !== null) {
        i += 1;
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith("-") && !NEGATIVE_NUMBER_PATTERN.test(next))) {
        throw new CliUsageError(`argument ${optName}: expected one argument`);
      }
      i += 2;
      return next;
    };

    switch (name) {
      case "--runbook": {
        const value = takeValue("--runbook");
        if (evalSetPath !== null) {
          throw new CliUsageError("argument --runbook: not allowed with argument --eval-set");
        }
        runbookPath = value;
        break;
      }
      case "--eval-set": {
        const value = takeValue("--eval-set");
        if (runbookPath !== null) {
          throw new CliUsageError("argument --eval-set: not allowed with argument --runbook");
        }
        evalSetPath = value;
        break;
      }
      case "--skill-path":
        skillPath = takeValue("--skill-path");
        break;
      case "--description":
        description = takeValue("--description");
        break;
      case "--num-workers":
        numWorkers = parseIntFlag("--num-workers", takeValue("--num-workers"));
        break;
      case "--timeout":
        timeout = parseIntFlag("--timeout", takeValue("--timeout"));
        break;
      case "--runs-per-query":
        runsPerQuery = parseIntFlag("--runs-per-query", takeValue("--runs-per-query"));
        break;
      case "--trigger-threshold":
        triggerThreshold = parseFloatFlag("--trigger-threshold", takeValue("--trigger-threshold"));
        break;
      case "--model":
        model = takeValue("--model");
        break;
      case "--effort":
        effort = takeValue("--effort");
        break;
      case "--cli": {
        const value = takeValue("--cli");
        if (!isCliName(value)) {
          const choices = CLI_NAMES.map((c) => `'${c}'`).join(", ");
          throw new CliUsageError(`argument --cli: invalid choice: '${value}' (choose from ${choices})`);
        }
        cli = value;
        break;
      }
      case "--verbose":
        if (inlineValue !== null) {
          throw new CliUsageError(`argument --verbose: ignored explicit argument '${inlineValue}'`);
        }
        verbose = true;
        i += 1;
        break;
      case "--out":
        out = takeValue("--out");
        break;
      default:
        extras.push(token);
        i += 1;
        break;
    }
  }

  // Order matters: real argparse checks its individually-`required=True`
  // actions (only --cli here) BEFORE checking the required mutually
  // exclusive group's own "one of ... is required" -- verified live: with
  // NEITHER --cli nor --runbook/--eval-set given, argparse reports ONLY
  // "the following arguments are required: --cli", never the mutex
  // group's message too. Both required-checks, in turn, come BEFORE the
  // deferred-`extras` check below -- verified live: `--bogus foo` with no
  // --cli at all reports the missing --cli, never "unrecognized
  // arguments" (matches `parse_known_args()` running to completion,
  // including every required-check, before `parse_args()` inspects
  // `extras`).
  if (cli === null) {
    throw new CliUsageError("the following arguments are required: --cli");
  }
  if (runbookPath === null && evalSetPath === null) {
    throw new CliUsageError("one of the arguments --runbook --eval-set is required");
  }
  if (extras.length > 0) {
    throw new CliUsageError(`unrecognized arguments: ${extras.join(" ")}`);
  }

  return {
    runbookPath,
    evalSetPath,
    skillPath,
    description,
    numWorkers,
    timeout,
    runsPerQuery,
    triggerThreshold,
    model,
    effort,
    cli,
    verbose,
    out,
  };
}

// ---------------------------------------------------------------------------
// main

const PROG = "run_eval.ts";
const USAGE_LINE = `usage: ${PROG} [-h] (--runbook RUNBOOK | --eval-set EVAL_SET)
                   [--skill-path SKILL_PATH] [--description DESCRIPTION]
                   [--num-workers NUM_WORKERS] [--timeout TIMEOUT]
                   [--runs-per-query RUNS_PER_QUERY]
                   [--trigger-threshold TRIGGER_THRESHOLD] [--model MODEL]
                   [--effort EFFORT] --cli {claude,codex} [--verbose]
                   [--out OUT]`;

const HELP_TEXT = `${USAGE_LINE}

Run trigger evaluation for a skill description

options:
  -h, --help            show this help message and exit
  --runbook RUNBOOK     Runbook YAML path (trigger_evals[] source;
                        --skill-path defaults to its target_skill)
  --eval-set EVAL_SET   Path to eval set JSON file
  --skill-path SKILL_PATH
                        Path to skill directory (required with --eval-set;
                        with --runbook, defaults to the runbook's
                        target_skill resolved against the current working
                        directory)
  --description DESCRIPTION
                        Override description to test
  --num-workers NUM_WORKERS
                        Parallel worker processes. Keep low (<=4) when nesting
                        inside a live CLI session: many concurrent nested
                        claude -p / codex exec runs contend for the same
                        account and get rate-limited, and a run killed at
                        --timeout is booked inconclusive, not as a non-trigger
  --timeout TIMEOUT     Timeout per query in seconds
  --runs-per-query RUNS_PER_QUERY
                        Number of runs per query (default: the runbook's
                        runs_per_configuration with --runbook, else 3)
  --trigger-threshold TRIGGER_THRESHOLD
                        Trigger rate threshold
  --model MODEL         Model for the selected CLI (default: its configured
                        model)
  --effort EFFORT       Reasoning-effort value passed to the selected CLI
  --cli {claude,codex}  Headless CLI to use (required)
  --verbose             Print progress to stderr
  --out OUT             Also write the eval output JSON to PATH, adding a
                        file-only invocation block (cli/model/effort) as the
                        first key; stdout is unchanged
`;

function isNodeFsError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string";
}

/** Builds `main(argv)`, closing over the already-wired `RunEvalUseCase`
 * (real runbook/fs reads, `parseSkillMd`, `findProjectRoot`, and `runEval`
 * -- all bound to the real adapters/deps singleton by
 * `composition/run_eval.ts`). Plain dependency injection: `deps` is an
 * ordinary function parameter, not a service-locator or a slot this module
 * writes into. The composition module calls `createMain(deps)` exactly
 * once, at wiring time, and exports the returned function as `main`.
 *
 * `argv` excludes the bun executable and script path (matching the
 * entry-point convention shared across this port). */
export function createMain(deps: RunEvalUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    let args: ParsedArgs;
    try {
      args = parseCliArgs(argv);
    } catch (error) {
      if (error instanceof HelpRequested) {
        console.log(HELP_TEXT);
        return 0;
      }
      if (error instanceof CliUsageError) {
        console.error(USAGE_LINE);
        console.error(`${PROG}: error: ${error.message}`);
        return 2;
      }
      throw error;
    }

    const cli = args.cli as CliName; // parseCliArgs guarantees non-null past this point
    const runbookMode = Boolean(args.runbookPath);

    let loadedRunbook: Record<string, unknown> | null = null;
    let evalSetRaw: unknown;
    let skillPath: string;

    if (runbookMode) {
      try {
        loadedRunbook = deps.loadRunbook(args.runbookPath as string);
      } catch (error) {
        if (isNodeFsError(error)) {
          console.error(`ERROR: runbook not found: ${args.runbookPath}`);
          return 2;
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`ERROR: ${message}`);
        return 2;
      }

      const triggerEvalsRaw = loadedRunbook["trigger_evals"];
      if (isPyFalsy(triggerEvalsRaw)) {
        console.error("ERROR: runbook has no trigger_evals");
        return 2;
      }
      evalSetRaw = triggerEvalsRaw;

      if (args.skillPath) {
        skillPath = args.skillPath;
      } else {
        const targetSkill = loadedRunbook["target_skill"];
        if (isPyFalsy(targetSkill)) {
          console.error("ERROR: runbook has no target_skill and no --skill-path was given");
          return 2;
        }
        skillPath = deps.resolveSkillPathFromTarget(targetSkill as string);
      }
    } else {
      if (!args.skillPath) {
        console.error("ERROR: --skill-path is required with --eval-set");
        return 2;
      }
      evalSetRaw = deps.readEvalSetFile(args.evalSetPath as string);
      skillPath = args.skillPath;
    }

    // Fixture-exercise guard: a Tier 1 measurement OF fixture material must
    // not mint first-class result/ entries in the repo. Tier 1 execution
    // itself legitimately stays in-vivo — only the persisted --out file is
    // constrained: outside the repo, or under a fixture-exercises/ snapshot
    // dir inside a real iteration workspace. Stdout-only runs (no --out)
    // write nothing and pass untouched.
    if (args.out !== null) {
      const runbookTarget = loadedRunbook ? ((loadedRunbook["target_skill"] as string | null | undefined) ?? null) : null;
      const fixtureSource = [skillPath, runbookTarget].find((p) => isFixtureExerciseTarget(p)) ?? null;
      if (fixtureSource !== null) {
        try {
          assertFixtureExerciseDestination(
            fixtureSource,
            args.out,
            repoRootFromFixturePath(process.cwd(), fixtureSource),
            process.cwd(),
          );
        } catch (err) {
          if (err instanceof UsageError) {
            console.error(`ERROR: ${err.message}`);
            return 2;
          }
          throw err;
        }
      }
    }

    let evalSet: TriggerEvalItem[];
    try {
      evalSet = validateEvalSet(evalSetRaw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`ERROR: ${message}`);
      return 2;
    }

    if (!deps.skillMdExists(skillPath)) {
      console.error(`Error: No SKILL.md found at ${skillPath}`);
      return 1;
    }

    const [name, originalDescription] = deps.parseSkillMd(skillPath);
    const description = args.description || originalDescription;
    const projectRoot = deps.findProjectRoot(cli);

    if (args.verbose) {
      console.error(`Evaluating (${cli}): ${description}`);
    }

    // --runs-per-query, when omitted, defaults to the runbook's own
    // `runs_per_configuration` in --runbook mode (the same repetition count
    // Tier 2/3 use for that runbook) rather than this flag's standalone
    // default of 3 -- a runbook that dials repetitions down (or up) now
    // does so for every tier it declares, not just Tier 2/3. An explicit
    // --runs-per-query always wins over both.
    let runsPerQuery = args.runsPerQuery;
    if (runsPerQuery === null) {
      const runbookValue = loadedRunbook ? loadedRunbook["runs_per_configuration"] : undefined;
      runsPerQuery = typeof runbookValue === "number" ? runbookValue : 3;
    }

    const evalOptions: RunEvalOptions = {
      evalSet,
      skillName: name,
      description,
      numWorkers: args.numWorkers,
      timeout: args.timeout,
      projectRoot,
      cli,
      runsPerQuery,
      triggerThreshold: args.triggerThreshold,
      model: args.model,
      effort: args.effort,
    };
    const evalResult = await deps.runEval(evalOptions);

    const output: EvalOutput = { ...evalResult, effort: args.effort };
    if (runbookMode) {
      output.runbook = (loadedRunbook!["runbook"] as string | undefined) ?? null;
    }

    if (args.verbose) {
      const summary = output.summary;
      console.error(`Results: ${summary.passed}/${summary.total} passed (${summary.inconclusive} inconclusive)`);
      for (const r of output.results) {
        const status = r.pass === null ? "INCONCLUSIVE" : r.pass ? "PASS" : "FAIL";
        let rateStr = `${r.triggers}/${r.runs}`;
        if (r.errors) rateStr += ` (+${r.errors} errored)`;
        console.error(`  [${status}] rate=${rateStr} expected=${pyRepr(r.should_trigger)}: ${r.query.slice(0, 70)}`);
      }
    }

    console.log(formatEvalOutputJson(output));

    // Additive, file-only persistence -- stdout above is already fully
    // printed and its contract is closed by this point; a write failure
    // from here on must surface as its own distinct exit code (1) without
    // retracting or altering anything already on stdout. `invocation`
    // records what actually ran: the bound --cli plus the raw --model/
    // --effort flag VALUES (null when not given), never a resolved/defaulted
    // stand-in.
    if (args.out !== null) {
      const invocation: RunEvalInvocation = { cli, model: args.model, effort: args.effort };
      try {
        deps.writeOutputFile(args.out, formatEvalOutputFileJson(invocation, output));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Error: failed to write --out file ${args.out}: ${message}`);
        return 1;
      }
    }

    return 0;
  };
}
