/** Primary adapter: `run_loop`'s CLI entry point. Port of `run_loop.py`'s
 * `main` -- argv parsing, `-h`/`--help`, and the stdout/stderr + exit-code
 * contract. Moved verbatim from the flat `run_loop.ts` (behavior-pinned; do
 * not "improve").
 *
 * The only side effects this command needs (SKILL.md existence probe,
 * eval-set JSON read, `parseSkillMd`, `now`, `openBrowser`, the OS temp dir,
 * artifact writes, and the full `runLoop` call) live behind `RunLoopUseCase`
 * in `core/application/use-cases/run_loop.ts`. This adapter may only import
 * `core/**`/`shared/**` (never `composition/run_loop.ts`), so it never
 * constructs the real adapters/deps singleton itself: `createMain(deps)`
 * takes the wired `RunLoopUseCase` as an explicit parameter -- plain
 * dependency injection, no service-locator/mutable-slot indirection.
 * `composition/run_loop.ts` builds the real instance and calls
 * `createMain(...)` once, at wiring time, exporting the result as
 * `main`. */

import { CLI_NAMES, type CliName } from "../../../../core/application/services/executors/index";
import { generateHtml, type ReportData } from "../../../../core/domain/generate_report";
import type { TriggerEvalItem } from "../../../../core/domain/run_eval";
import {
  buildAutoReportPath,
  buildLogDirPath,
  buildReportHtmlPath,
  buildResultsDirPath,
  buildResultsJsonPath,
  formatRunLoopOutputJson,
  type RunLoopOptions,
  type RunLoopOutput,
} from "../../../../core/domain/run_loop";
import type { RunLoopUseCase } from "../../../../core/application/use-cases/run_loop";

// ---------------------------------------------------------------------------
// CLI argument parsing
//
// No Bun built-in equivalent to argparse; a small hand-rolled parser scoped
// to this script's flags, following the same idiom as
// `improve_description.ts` (no positional arguments -- any non-`--flag`
// token is immediately "unrecognized arguments") and `run_eval.ts` (numeric
// `int()`/`float()` parity, the negative-number value exception).

const PROG = "run_loop.ts";
const USAGE_LINE = `usage: ${PROG} [-h] --eval-set EVAL_SET --skill-path SKILL_PATH
                   [--description DESCRIPTION] [--num-workers NUM_WORKERS]
                   [--timeout TIMEOUT] [--max-iterations MAX_ITERATIONS]
                   [--runs-per-query RUNS_PER_QUERY]
                   [--trigger-threshold TRIGGER_THRESHOLD]
                   [--holdout HOLDOUT] --model MODEL --cli {claude,codex}
                   [--verbose] [--report REPORT] [--open]
                   [--results-dir RESULTS_DIR]`;

const HELP_TEXT = `${USAGE_LINE}

Run eval + improve loop

options:
  -h, --help            show this help message and exit
  --eval-set EVAL_SET   Path to eval set JSON file
  --skill-path SKILL_PATH
                        Path to skill directory
  --description DESCRIPTION
                        Override starting description
  --num-workers NUM_WORKERS
                        Number of parallel workers
  --timeout TIMEOUT     Timeout per query in seconds
  --max-iterations MAX_ITERATIONS
                        Max improvement iterations
  --runs-per-query RUNS_PER_QUERY
                        Number of runs per query
  --trigger-threshold TRIGGER_THRESHOLD
                        Trigger rate threshold
  --holdout HOLDOUT     Fraction of eval set to hold out for testing (0 to
                        disable)
  --model MODEL         Model for improvement
  --cli {claude,codex}  Headless CLI for trigger and improvement runs
                        (required)
  --verbose             Print progress to stderr
  --report REPORT       Generate HTML report at this path (default: 'auto'
                        for temp file, 'none' to disable)
  --open                Open the HTML report in a browser (default: print
                        the report path)
  --results-dir RESULTS_DIR
                        Save all outputs (results.json, report.html,
                        log.txt) to a timestamped subdirectory here
`;

class CliUsageError extends Error {}
class HelpRequested extends Error {}

interface ParsedCliArgs {
  evalSetPath: string;
  skillPath: string;
  description: string | null;
  numWorkers: number;
  timeout: number;
  maxIterations: number;
  runsPerQuery: number;
  triggerThreshold: number;
  holdout: number;
  model: string;
  cli: CliName;
  verbose: boolean;
  report: string;
  open: boolean;
  resultsDir: string | null;
}

const NEGATIVE_NUMBER_PATTERN = /^-\d+$|^-\d*\.\d+$/;
const INT_PATTERN = /^\s*[+-]?\d+\s*$/;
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

function parseCliArgs(argv: string[]): ParsedCliArgs {
  let evalSetPath: string | null = null;
  let skillPath: string | null = null;
  let description: string | null = null;
  let numWorkers = 10;
  let timeout = 30;
  let maxIterations = 5;
  let runsPerQuery = 3;
  let triggerThreshold = 0.5;
  let holdout = 0.4;
  let model: string | null = null;
  let cli: CliName | null = null;
  let verbose = false;
  let report = "auto";
  let open = false;
  let resultsDir: string | null = null;

  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;

    if (token === "-h" || token === "--help") {
      throw new HelpRequested();
    }

    // No positional arguments at all -- any token that isn't a `--flag` is
    // unrecognized (there is no positional slot to fall into).
    if (!token.startsWith("--")) {
      throw new CliUsageError(`unrecognized arguments: ${token}`);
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
      case "--eval-set":
        evalSetPath = takeValue(name);
        break;
      case "--skill-path":
        skillPath = takeValue(name);
        break;
      case "--description":
        description = takeValue(name);
        break;
      case "--num-workers":
        numWorkers = parseIntFlag(name, takeValue(name));
        break;
      case "--timeout":
        timeout = parseIntFlag(name, takeValue(name));
        break;
      case "--max-iterations":
        maxIterations = parseIntFlag(name, takeValue(name));
        break;
      case "--runs-per-query":
        runsPerQuery = parseIntFlag(name, takeValue(name));
        break;
      case "--trigger-threshold":
        triggerThreshold = parseFloatFlag(name, takeValue(name));
        break;
      case "--holdout":
        holdout = parseFloatFlag(name, takeValue(name));
        break;
      case "--model":
        model = takeValue(name);
        break;
      case "--cli": {
        const value = takeValue(name);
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
      case "--report":
        report = takeValue(name);
        break;
      case "--open":
        if (inlineValue !== null) {
          throw new CliUsageError(`argument --open: ignored explicit argument '${inlineValue}'`);
        }
        open = true;
        i += 1;
        break;
      case "--results-dir":
        resultsDir = takeValue(name);
        break;
      default:
        throw new CliUsageError(`unrecognized arguments: ${token}`);
    }
  }

  // Matches argparse's actual behavior: ALL missing required arguments are
  // collected into one error message, comma-separated, in add_argument
  // order -- not reported one at a time.
  const missing: string[] = [];
  if (evalSetPath === null) missing.push("--eval-set");
  if (skillPath === null) missing.push("--skill-path");
  if (model === null) missing.push("--model");
  if (cli === null) missing.push("--cli");
  if (missing.length > 0) {
    throw new CliUsageError(`the following arguments are required: ${missing.join(", ")}`);
  }

  return {
    evalSetPath: evalSetPath!,
    skillPath: skillPath!,
    description,
    numWorkers,
    timeout,
    maxIterations,
    runsPerQuery,
    triggerThreshold,
    holdout,
    model: model!,
    cli: cli!,
    verbose,
    report,
    open,
    resultsDir,
  };
}

// ---------------------------------------------------------------------------
// main

/** Builds `main(argv)`, closing over the already-wired `RunLoopUseCase`
 * (real SKILL.md/eval-set reads, `parseSkillMd`, `now`, `openBrowser`, the
 * OS temp dir, artifact writes, and the full `runLoop` -- all bound to the
 * real adapters/deps singleton by `composition/run_loop.ts`). Plain
 * dependency injection: `deps` is an ordinary function parameter, not a
 * service-locator or a slot this module writes into. `composition`/the root
 * shim call `createMain(deps)` exactly once, at wiring time, and export the
 * returned function as `main`.
 *
 * Port of `main()`. `argv` excludes the bun executable and script path
 * (matching the entry-point convention shared across this port). */
export function createMain(deps: RunLoopUseCase): (argv: string[]) => Promise<number> {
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
        console.error(USAGE_LINE);
        console.error(`${PROG}: error: ${error.message}`);
        return 2;
      }
      throw error;
    }

    // Matches run_loop.py's own order: the eval-set file is read (and would
    // crash uncaught if missing/invalid) BEFORE the SKILL.md existence
    // check.
    const evalSet = deps.readEvalSetFile(args.evalSetPath) as TriggerEvalItem[];
    const skillPath = args.skillPath;

    if (!deps.skillMdExists(skillPath)) {
      console.error(`Error: No SKILL.md found at ${skillPath}`);
      return 1;
    }

    const [name] = deps.parseSkillMd(skillPath);

    // Set up the live report path.
    let liveReportPath: string | null = null;
    if (args.report !== "none") {
      if (args.report === "auto") {
        liveReportPath = buildAutoReportPath(deps.tmpDir(), skillPath, deps.now());
      } else {
        liveReportPath = args.report;
      }
      // Write the report immediately so the user can watch.
      deps.writeFile(
        liveReportPath,
        "<html><body><h1>Starting optimization loop...</h1><meta http-equiv='refresh' content='5'></body></html>",
      );
      if (args.open) {
        deps.openBrowser(liveReportPath);
      } else {
        console.error(`Live report: ${liveReportPath}`);
      }
    }

    // Determine the output directory (create before runLoop so logs can be
    // written).
    let resultsDir: string | null = null;
    if (args.resultsDir) {
      resultsDir = buildResultsDirPath(args.resultsDir, deps.now());
      deps.ensureDir(resultsDir);
    }
    const logDir = resultsDir ? buildLogDirPath(resultsDir) : null;

    const options: RunLoopOptions = {
      evalSet,
      skillPath,
      descriptionOverride: args.description,
      numWorkers: args.numWorkers,
      timeout: args.timeout,
      maxIterations: args.maxIterations,
      runsPerQuery: args.runsPerQuery,
      triggerThreshold: args.triggerThreshold,
      holdout: args.holdout,
      model: args.model,
      cli: args.cli,
      verbose: args.verbose,
      liveReportPath,
      logDir,
    };
    const output: RunLoopOutput = await deps.runLoop(options);

    // Save JSON output.
    const jsonOutput = formatRunLoopOutputJson(output);
    console.log(jsonOutput);
    if (resultsDir) {
      deps.writeFile(buildResultsJsonPath(resultsDir), jsonOutput);
    }

    // Write the final HTML report (without auto-refresh). `output`'s type
    // (`RunLoopOutput`) has no index signature, which `ReportData`
    // (`Record<string, unknown>`) requires structurally -- same interop gap
    // as the `EvalResultRow`/`EvalResultsSummary` cast in
    // `core/application/use-cases/run_loop.ts`, not a real type hazard
    // (every field `generateHtml` reads is present).
    const outputAsReportData = output as unknown as ReportData;
    if (liveReportPath) {
      deps.writeFile(liveReportPath, generateHtml(outputAsReportData, false, name));
      console.error(`\nReport: ${liveReportPath}`);
    }

    if (resultsDir && liveReportPath) {
      deps.writeFile(buildReportHtmlPath(resultsDir), generateHtml(outputAsReportData, false, name));
    }

    if (resultsDir) {
      console.error(`Results saved to: ${resultsDir}`);
    }

    return 0;
  };
}
