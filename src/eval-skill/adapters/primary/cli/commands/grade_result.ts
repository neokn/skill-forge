/** Primary adapter: `grade_result`'s CLI entry point. Port of
 * `grade_result.py`'s two-level argparse (`--cli`/`--model`/`--timeout` at
 * the top level; `run`/`review` subcommands with their own flags), `-h`/
 * `--help` at every level, and the stdout/stderr + exit-code contract.
 * Moved verbatim from the flat `grade_result.ts` (behavior-pinned; do not
 * "improve").
 *
 * The only side effects this command needs beyond argv parsing (grading a
 * batch of run dirs, gating + reviewing an iteration) live behind
 * `GradeResultUseCase` in `core/application/use-cases/grade_result.ts`. This
 * adapter may only import `core/**`/`shared/**` (never
 * `composition/grade_result.ts`), so it never constructs the real
 * adapters/deps singleton itself: `createMain(deps)` takes the wired
 * `GradeResultUseCase` as an explicit parameter -- plain dependency
 * injection, no service-locator/mutable-slot indirection.
 * `composition/grade_result.ts` builds the real instance and calls
 * `createMain(...)` once, at wiring time, exporting the result as
 * `main`. */

import type { CliName } from "../../../../core/application/services/executors/index";
import type { GradeResultUseCase } from "../../../../core/application/use-cases/grade_result";
import type { ReviewArgs, RunArgs } from "../../../../core/domain/grade_result";
import { pyRepr } from "../../../../shared/py";

const DEFAULT_TIMEOUT = 600;
const PROG = "grade_result.ts";

// ---------------------------------------------------------------------------
// main / CLI argument parsing
//
// Two-level argparse subparsers: --cli/--model/--timeout are TOP-level flags
// that must precede the "run"/"review" subcommand token (once that token is
// consumed, every remaining token belongs to the chosen subparser -- real
// argparse's subparsers action hands off the whole remainder). An
// unrecognized flag encountered by EITHER level is deferred rather than
// raising immediately: real argparse only reports "unrecognized arguments"
// after both levels finish their OWN required/choice/value validation, using
// the TOP-level prog+usage banner regardless of which level rejected the
// token -- verified empirically against the real grade_result.py binary
// (see task report for the transcript this order was derived from).

class CliUsageError extends Error {}
class HelpRequested extends Error {}

const TOP_USAGE = `usage: ${PROG} [-h] --cli {claude,codex} [--model MODEL] [--timeout TIMEOUT] {run,review} ...`;
const RUN_USAGE = `usage: ${PROG} run [-h] [--regrade] [--runbook RUNBOOK] targets [targets ...]`;
const REVIEW_USAGE = `usage: ${PROG} review [-h] [--runbook RUNBOOK] [--min-pass-rate MIN_PASS_RATE] iteration_dir`;

const TOP_HELP = `${TOP_USAGE}

Grade eval results with a fresh headless CLI process per run.

positional arguments:
  {run,review}
    run                 grade run directories (writes grading.json)
    review              gate verdict + improvement suggestions

optional arguments:
  -h, --help            show this help message and exit
  --cli {claude,codex}  headless CLI for grader/reviewer processes
  --model MODEL         model id for the CLI (platform-scoped)
  --timeout TIMEOUT     seconds per CLI process (default ${DEFAULT_TIMEOUT})`;

const RUN_HELP = `${RUN_USAGE}

positional arguments:
  targets     run dirs, or any ancestor dir to scan for run-* dirs

optional arguments:
  -h, --help  show this help message and exit
  --regrade   overwrite existing grading.json files
  --runbook RUNBOOK
              runbook YAML supplying evals[].expected_output; when the
              graded eval has one, grading.json also gets
              expected_output_comparison`;

const REVIEW_HELP = `${REVIEW_USAGE}

positional arguments:
  iteration_dir         iteration dir containing benchmark.json

optional arguments:
  -h, --help            show this help message and exit
  --runbook RUNBOOK     runbook YAML supplying the gates{} config
  --min-pass-rate MIN_PASS_RATE
                        override the min_pass_rate gate (default 0.8)`;

const INT_PATTERN = /^\s*[+-]?\d+\s*$/;
const FLOAT_PATTERN = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/;

/** True when a value-taking flag's next token is missing, or is itself
 * flag-shaped (starts with `-`). Either case must take argparse's `expected
 * one argument` error path rather than silently swallowing a `-`-prefixed
 * token as the flag's value (global constraint 16). */
function isMissingFlagValue(value: string | undefined): boolean {
  return value === undefined || value.startsWith("-");
}

interface TopLevelParsed {
  /** `null` when `--cli` was never seen anywhere before the subcommand
   * token. NOT checked here -- see `createMain`'s comment on why the
   * `--cli`-required check must run strictly AFTER the chosen subparser's
   * own (recursive) parse has fully succeeded. */
  cli: CliName | null;
  model: string | null;
  timeout: number;
  command: "run" | "review";
  rest: string[];
  extras: string[];
}

function parseTopLevel(argv: string[]): TopLevelParsed {
  let cli: CliName | null = null;
  let model: string | null = null;
  let timeout = DEFAULT_TIMEOUT;
  const extras: string[] = [];
  let i = 0;

  while (i < argv.length) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help") {
      throw new HelpRequested();
    }

    const isLong = token.startsWith("--");
    const eq = isLong ? token.indexOf("=") : -1;
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inlineValue = eq >= 0 ? token.slice(eq + 1) : null;

    const takeValue = (flagName: string): string => {
      if (inlineValue !== null) return inlineValue;
      const next = argv[i + 1];
      if (isMissingFlagValue(next)) {
        throw new CliUsageError(`argument ${flagName}: expected one argument`);
      }
      i += 1;
      return next!;
    };

    if (name === "--cli") {
      const value = takeValue("--cli");
      if (value !== "claude" && value !== "codex") {
        throw new CliUsageError(`argument --cli: invalid choice: '${value}' (choose from 'claude', 'codex')`);
      }
      cli = value;
      i += 1;
      continue;
    }
    if (name === "--model") {
      model = takeValue("--model");
      i += 1;
      continue;
    }
    if (name === "--timeout") {
      const value = takeValue("--timeout");
      if (!INT_PATTERN.test(value)) {
        throw new CliUsageError(`argument --timeout: invalid int value: '${value}'`);
      }
      timeout = Number(value);
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      // Unrecognized top-level flag: defer (real argparse keeps scanning
      // for the required subcommand positional rather than failing here).
      extras.push(token);
      i += 1;
      continue;
    }

    // First non-flag token: the subcommand selector. Everything else
    // belongs to the chosen subparser (subparsers hand off the whole
    // remainder once matched).
    const command = token;
    const rest = argv.slice(i + 1);
    if (command !== "run" && command !== "review") {
      throw new CliUsageError(`argument command: invalid choice: ${pyRepr(command)} (choose from 'run', 'review')`);
    }
    return { cli, model, timeout, command, rest, extras };
  }

  const missing: string[] = [];
  if (cli === null) missing.push("--cli");
  missing.push("command");
  throw new CliUsageError(`the following arguments are required: ${missing.join(", ")}`);
}

interface RunParsed {
  targets: string[];
  regrade: boolean;
  /** Additive (Pipeline changes item 2): `--runbook` on `run` supplies
   * `evals[].expected_output` for `expected_output_comparison`, mirroring
   * `review`'s existing `--runbook` in flag syntax only -- the two carry
   * unrelated payloads (gates config there, expected_output here) and are
   * validated independently. */
  runbook: string | null;
  extras: string[];
}

function parseRunArgs(rest: string[]): RunParsed {
  let regrade = false;
  let runbook: string | null = null;
  const targets: string[] = [];
  const extras: string[] = [];
  let i = 0;

  while (i < rest.length) {
    const token = rest[i]!;
    if (token === "-h" || token === "--help") {
      throw new HelpRequested();
    }

    const isLong = token.startsWith("--");
    const eq = isLong ? token.indexOf("=") : -1;
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inlineValue = eq >= 0 ? token.slice(eq + 1) : null;

    const takeValue = (flagName: string): string => {
      if (inlineValue !== null) return inlineValue;
      const next = rest[i + 1];
      if (isMissingFlagValue(next)) {
        throw new CliUsageError(`argument ${flagName}: expected one argument`);
      }
      i += 1;
      return next!;
    };

    if (token === "--regrade") {
      regrade = true;
      i += 1;
      continue;
    }
    if (name === "--runbook") {
      runbook = takeValue("--runbook");
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      extras.push(token);
      i += 1;
      continue;
    }
    targets.push(token);
    i += 1;
  }
  if (targets.length === 0) {
    throw new CliUsageError("the following arguments are required: targets");
  }
  return { targets, regrade, runbook, extras };
}

interface ReviewParsed {
  iterationDir: string;
  runbook: string | null;
  minPassRate: number | null;
  extras: string[];
}

function parseReviewArgs(rest: string[]): ReviewParsed {
  let iterationDir: string | null = null;
  let runbook: string | null = null;
  let minPassRate: number | null = null;
  const extras: string[] = [];
  let i = 0;

  while (i < rest.length) {
    const token = rest[i]!;
    if (token === "-h" || token === "--help") {
      throw new HelpRequested();
    }

    const isLong = token.startsWith("--");
    const eq = isLong ? token.indexOf("=") : -1;
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inlineValue = eq >= 0 ? token.slice(eq + 1) : null;

    const takeValue = (flagName: string): string => {
      if (inlineValue !== null) return inlineValue;
      const next = rest[i + 1];
      if (isMissingFlagValue(next)) {
        throw new CliUsageError(`argument ${flagName}: expected one argument`);
      }
      i += 1;
      return next!;
    };

    if (name === "--runbook") {
      runbook = takeValue("--runbook");
      i += 1;
      continue;
    }
    if (name === "--min-pass-rate") {
      const value = takeValue("--min-pass-rate");
      if (!FLOAT_PATTERN.test(value)) {
        throw new CliUsageError(`argument --min-pass-rate: invalid float value: '${value}'`);
      }
      minPassRate = Number(value);
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      extras.push(token);
      i += 1;
      continue;
    }
    if (iterationDir === null) {
      iterationDir = token;
    } else {
      extras.push(token);
    }
    i += 1;
  }

  if (iterationDir === null) {
    throw new CliUsageError("the following arguments are required: iteration_dir");
  }
  return { iterationDir, runbook, minPassRate, extras };
}

// ---------------------------------------------------------------------------
// main

/** Builds `main(argv)`, closing over the already-wired `GradeResultUseCase`
 * (`cmdRun`/`cmdReview`, both already bound to the real adapters/deps
 * singleton by `composition/grade_result.ts`). Plain dependency injection:
 * `deps` is an ordinary function parameter, not a service-locator or a slot
 * this module writes into. The composition module calls
 * `createMain(deps)` exactly once, at wiring time, and exports the
 * returned function as `main`.
 *
 * `argv` excludes the bun executable and script path (matching the
 * entry-point convention shared across this port).
 *
 * Verified empirically against the real grade_result.py binary: the chosen
 * subparser's ENTIRE own parse (its own `-h`, its own flag validation, and
 * critically its own required-positional check) runs as part of consuming
 * the subcommand token -- real argparse's subparsers action recursively
 * invokes the child parser's `parse_known_args` right there, as an action
 * callback, which is strictly BEFORE the top-level parser reaches its own
 * end-of-parse required-argument check for `--cli`. Concretely: `run` with
 * no targets and NO `--cli` at all still reports `run: error: the
 * following arguments are required: targets` -- never `--cli` -- because
 * the subparser's own required-check fires first. Only once the child
 * parse fully succeeds does control return here to check `--cli` and
 * combine both levels' unrecognized-argument extras. */
export function createMain(deps: GradeResultUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    let top: TopLevelParsed;
    try {
      top = parseTopLevel(argv);
    } catch (error) {
      if (error instanceof HelpRequested) {
        console.log(TOP_HELP);
        return 0;
      }
      if (error instanceof CliUsageError) {
        console.error(`${TOP_USAGE}\n${PROG}: error: ${error.message}`);
        return 2;
      }
      throw error;
    }

    if (top.command === "run") {
      let runArgs: RunParsed;
      try {
        runArgs = parseRunArgs(top.rest);
      } catch (error) {
        if (error instanceof HelpRequested) {
          console.log(RUN_HELP);
          return 0;
        }
        if (error instanceof CliUsageError) {
          console.error(`${RUN_USAGE}\n${PROG} run: error: ${error.message}`);
          return 2;
        }
        throw error;
      }
      if (top.cli === null) {
        console.error(`${TOP_USAGE}\n${PROG}: error: the following arguments are required: --cli`);
        return 2;
      }
      const extras = [...top.extras, ...runArgs.extras];
      if (extras.length > 0) {
        console.error(`${TOP_USAGE}\n${PROG}: error: unrecognized arguments: ${extras.join(" ")}`);
        return 2;
      }
      const args: RunArgs = {
        cli: top.cli,
        model: top.model,
        timeout: top.timeout,
        targets: runArgs.targets,
        regrade: runArgs.regrade,
        runbook: runArgs.runbook,
      };
      return await deps.cmdRun(args);
    }

    let reviewArgs: ReviewParsed;
    try {
      reviewArgs = parseReviewArgs(top.rest);
    } catch (error) {
      if (error instanceof HelpRequested) {
        console.log(REVIEW_HELP);
        return 0;
      }
      if (error instanceof CliUsageError) {
        console.error(`${REVIEW_USAGE}\n${PROG} review: error: ${error.message}`);
        return 2;
      }
      throw error;
    }
    if (top.cli === null) {
      console.error(`${TOP_USAGE}\n${PROG}: error: the following arguments are required: --cli`);
      return 2;
    }
    const extras = [...top.extras, ...reviewArgs.extras];
    if (extras.length > 0) {
      console.error(`${TOP_USAGE}\n${PROG}: error: unrecognized arguments: ${extras.join(" ")}`);
      return 2;
    }
    const args: ReviewArgs = {
      cli: top.cli,
      model: top.model,
      timeout: top.timeout,
      iterationDir: reviewArgs.iterationDir,
      runbook: reviewArgs.runbook,
      minPassRate: reviewArgs.minPassRate,
    };
    return await deps.cmdReview(args);
  };
}
