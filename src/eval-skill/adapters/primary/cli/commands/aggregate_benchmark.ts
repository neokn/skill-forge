/** Primary adapter: `aggregate_benchmark`'s CLI entry point. Port of
 * `aggregate_benchmark.py`'s `main` — argv parsing, `-h`/`--help`, and the
 * stdout/stderr + exit-code contract. Moved verbatim from the flat
 * `aggregate_benchmark.ts` (behavior-pinned; do not "improve").
 *
 * Usage:
 *   bun run aggregate_benchmark.ts --cli <claude|codex> <benchmark_dir>
 *
 * Exit codes: 0 = benchmark.json/benchmark.md written; 1 = benchmark_dir
 * missing, or aggregation failed (unknown --cli, no graded runs found, a
 * grading.json's grader.cli disagreeing with --cli, an unresolvable
 * primary/baseline pair, ...) -- these print "Error: <message>" to stderr,
 * mirroring Python's `raise ValueError(...)` (caught by main) and
 * `sys.exit("Error: ...")` paths, which both surface identically at the
 * shell; 2 = CLI usage error (bad/missing flags).
 *
 * The only side effects this command needs -- checking the benchmark dir
 * exists, aggregating run results, and writing the two output files -- live
 * behind `AggregateBenchmarkUseCase` in
 * `core/application/use-cases/aggregate_benchmark.ts`. This adapter may only
 * import `core/**`/`shared/**` (never `composition/aggregate_benchmark.ts`),
 * so it never constructs the real adapters/deps singleton itself:
 * `createMain(deps)` takes the wired `AggregateBenchmarkUseCase` as an
 * explicit parameter — plain dependency injection, no
 * service-locator/mutable-slot indirection. `composition/aggregate_benchmark.ts`
 * builds the real instance and calls `createMain(...)` once, at wiring
 * time, exporting the result as `main`.
 *
 * `benchmark.json`'s text (`toPythonJson`) and `benchmark.md`'s text
 * (`generateMarkdown`) are both pure domain formatting, called here directly
 * (`adapters/primary/**` may import `core/**`) -- only the actual file
 * writes go through `deps.writeFile`. Same split for the two path helpers
 * (`defaultBenchmarkJsonPath`, `withMdSuffix`): pure `node:path` arithmetic
 * that must live in `core/domain/**` because this adapter may not import
 * `node:path` directly (dependency-rule table), same rationale as
 * `matrix_report.ts`'s `defaultOutPath`. */

import {
  AggregationError,
  defaultBenchmarkJsonPath,
  formatFixed,
  generateMarkdown,
  titleCase,
  toPythonJson,
  withMdSuffix,
  type Benchmark,
  type CliName,
  type ConfigSummary,
  type DeltaSummary,
  type GenerateBenchmarkOptions,
} from "../../../../core/domain/aggregate_benchmark";
import type { AggregateBenchmarkUseCase } from "../../../../core/application/use-cases/aggregate_benchmark";

// ---------------------------------------------------------------------------
// CLI argument parsing
//
// argparse has no Bun built-in equivalent, so this is a small hand-rolled
// parser scoped to exactly this script's flags (kept in this file, not a
// shared module, per the port's "flat per-script file" constraint). It
// supports `--flag value`, `--flag=value`, and (for -o only) `-oVALUE`.
// Argparse-level failures exit 2 with a short `error: ...` line -- not
// byte-matched against argparse's auto-generated usage text (no pytest case
// pins that text; only the exit code is a documented contract).

const PROG = "aggregate_benchmark.ts";
const USAGE_LINE =
  `usage: ${PROG} [-h] --cli {claude,codex} [--skill-name SKILL_NAME] ` +
  "[--skill-path SKILL_PATH] [--primary PRIMARY] [--baseline BASELINE] " +
  "[--output OUTPUT] [--executor-model EXECUTOR_MODEL] " +
  "[--analyzer-model ANALYZER_MODEL] [--effort EFFORT] benchmark_dir";

const HELP_TEXT = `${USAGE_LINE}

Aggregate benchmark run results into summary statistics

positional arguments:
  benchmark_dir         path to the benchmark directory (iteration-N layout:
                        eval-*/<config>/run-*)

options:
  -h, --help            show this help message and exit
  --cli {claude,codex}  CLI that ran this platform-scoped benchmark
  --skill-name SKILL_NAME
                        name of the skill being benchmarked
  --skill-path SKILL_PATH
                        path to the skill being benchmarked
  --primary PRIMARY     config name to treat as primary (required with
                        --baseline when configs are not
                        with_skill/without_skill or new_skill/old_skill)
  --baseline BASELINE   config name to treat as baseline (required with
                        --primary when configs are not
                        with_skill/without_skill or new_skill/old_skill)
  --output OUTPUT, -o OUTPUT
                        output path for benchmark.json (default:
                        <benchmark_dir>/benchmark.json)
  --executor-model EXECUTOR_MODEL
                        identifier of the model that ran the with-
                        skill/baseline executors (recorded in metadata)
  --analyzer-model ANALYZER_MODEL
                        identifier of the model used to grade/analyze runs
                        (recorded in metadata)
  --effort EFFORT       reasoning-effort value passed to the executor CLI
                        (recorded in metadata.executor_effort; default: null)
`;

class CliUsageError extends Error {}

/** Python's `_negative_number_matcher` (`^-\d+$|^-\d*\.\d+$`): a leading-
 * dash token that looks like a negative number is treated as an ordinary
 * value, never as the start of another option -- verified against argparse
 * directly (`--skill-name -5` -> skill_name='-5'; `--skill-name -x` ->
 * "expected one argument"). */
const NEGATIVE_NUMBER = /^-\d+$|^-\d*\.\d+$/;

/** True when `token` should be treated as the start of another flag rather
 * than a value being consumed by the previous one (constraint 16's
 * dash-value-theft guard). A bare "-" (length 1) and any negative-number-
 * shaped token are excluded -- both are accepted as ordinary values by real
 * argparse, confirmed empirically during implementation. */
function isFlagLike(token: string): boolean {
  if (token.length <= 1 || token[0] !== "-") return false;
  return !NEGATIVE_NUMBER.test(token);
}

/** `-h`/`--help` short-circuits everything else in argparse -- no matter
 * what else is missing or malformed on the command line (even a value that
 * happens to look like `-h` right after a flag expecting one) it prints
 * help and exits 0. Scanned for up front, over the raw argv, matching the
 * established pattern in `check_trace.ts`. */
function wantsHelp(argv: string[]): boolean {
  return argv.some((token) => token === "-h" || token === "--help");
}

interface ParsedArgs {
  cli: CliName;
  benchmarkDir: string;
  skillName: string;
  skillPath: string;
  primary: string | null;
  baseline: string | null;
  output: string | null;
  executorModel: string | null;
  analyzerModel: string | null;
  effort: string | null;
}

function parseArgs(argv: string[]): ParsedArgs {
  let cli: CliName | null = null;
  let benchmarkDir: string | null = null;
  let skillName = "";
  let skillPath = "";
  let primary: string | null = null;
  let baseline: string | null = null;
  let output: string | null = null;
  let executorModel: string | null = null;
  let analyzerModel: string | null = null;
  let effort: string | null = null;
  const extras: string[] = [];

  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;

    if (!isFlagLike(token)) {
      if (benchmarkDir === null) {
        benchmarkDir = token;
      } else {
        extras.push(token);
      }
      i += 1;
      continue;
    }

    // Concatenated short-option form: -oVALUE (single-dash options only;
    // "--" long options use "=value" instead, handled below).
    if (!token.startsWith("--") && token.startsWith("-o") && token.length > 2) {
      output = token.slice(2);
      i += 1;
      continue;
    }

    const isLong = token.startsWith("--");
    const eq = isLong ? token.indexOf("=") : -1;
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inlineValue = eq >= 0 ? token.slice(eq + 1) : null;

    const takeValue = (label: string): string => {
      if (inlineValue !== null) return inlineValue;
      const next = argv[i + 1];
      if (next === undefined || isFlagLike(next)) {
        throw new CliUsageError(`argument ${label}: expected one argument`);
      }
      i += 1;
      return next;
    };

    switch (name) {
      case "--cli": {
        const value = takeValue("--cli");
        if (value !== "claude" && value !== "codex") {
          throw new CliUsageError(`argument --cli: invalid choice: '${value}' (choose from 'claude', 'codex')`);
        }
        cli = value;
        break;
      }
      case "--skill-name":
        skillName = takeValue("--skill-name");
        break;
      case "--skill-path":
        skillPath = takeValue("--skill-path");
        break;
      case "--primary":
        primary = takeValue("--primary");
        break;
      case "--baseline":
        baseline = takeValue("--baseline");
        break;
      case "--output":
      case "-o":
        output = takeValue("--output/-o");
        break;
      case "--executor-model":
        executorModel = takeValue("--executor-model");
        break;
      case "--analyzer-model":
        analyzerModel = takeValue("--analyzer-model");
        break;
      case "--effort":
        effort = takeValue("--effort");
        break;
      default:
        extras.push(token);
    }
    i += 1;
  }

  if (cli === null || benchmarkDir === null) {
    const missing: string[] = [];
    if (cli === null) missing.push("--cli");
    if (benchmarkDir === null) missing.push("benchmark_dir");
    throw new CliUsageError(`the following arguments are required: ${missing.join(", ")}`);
  }
  if (extras.length > 0) {
    throw new CliUsageError(`unrecognized arguments: ${extras.join(" ")}`);
  }

  return {
    cli,
    benchmarkDir,
    skillName,
    skillPath,
    primary,
    baseline,
    output,
    executorModel,
    analyzerModel,
    effort,
  };
}

// ---------------------------------------------------------------------------
// main

/** Builds `main(argv)`, closing over the already-wired
 * `AggregateBenchmarkUseCase` (real fs I/O + wall clock, bound to the real
 * adapters by `composition/aggregate_benchmark.ts`). Plain dependency
 * injection: `deps` is an ordinary function parameter, not a
 * service-locator or a slot this module writes into. `composition`/the root
 * shim call `createMain(deps)` exactly once, at wiring time, and export the
 * returned function as `main`.
 *
 * Port of `main()`. `argv` excludes the bun executable and script path
 * (matching the entry-point convention shared across this port); pytest's
 * `monkeypatch.setattr(sys, "argv", ["aggregate_benchmark.py", ...])` has no
 * TS counterpart to port -- ported tests pass the equivalent argv slice
 * (everything after the prog name) directly to `main()`. */
export function createMain(deps: AggregateBenchmarkUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    if (wantsHelp(argv)) {
      console.log(HELP_TEXT);
      return 0;
    }

    let args: ParsedArgs;
    try {
      args = parseArgs(argv);
    } catch (error) {
      if (error instanceof CliUsageError) {
        console.error(`${USAGE_LINE}\n${PROG}: error: ${error.message}`);
        return 2;
      }
      throw error;
    }

    if (!deps.benchmarkDirExists(args.benchmarkDir)) {
      console.log(`Directory not found: ${args.benchmarkDir}`);
      return 1;
    }

    let benchmark: Benchmark;
    try {
      const options: GenerateBenchmarkOptions = {
        skillName: args.skillName,
        skillPath: args.skillPath,
        primary: args.primary,
        baseline: args.baseline,
        executorModel: args.executorModel,
        analyzerModel: args.analyzerModel,
        executorEffort: args.effort,
      };
      benchmark = deps.generateBenchmark(args.benchmarkDir, args.cli, options);
    } catch (error) {
      if (error instanceof AggregationError) {
        console.error(`Error: ${error.message}`);
        return 1;
      }
      throw error;
    }

    // Determine output paths
    const outputJson = args.output ?? defaultBenchmarkJsonPath(args.benchmarkDir);
    const outputMd = withMdSuffix(outputJson);

    // Write benchmark.json
    deps.writeFile(outputJson, toPythonJson(benchmark));
    console.log(`Generated: ${outputJson}`);

    // Write benchmark.md
    const markdown = generateMarkdown(benchmark);
    deps.writeFile(outputMd, markdown);
    console.log(`Generated: ${outputMd}`);

    // Print summary
    const runSummary = benchmark.run_summary;
    const configs = Object.keys(runSummary).filter((k) => k !== "delta");
    const delta: Partial<DeltaSummary> = (runSummary["delta"] as DeltaSummary | undefined) ?? {};

    console.log("\nSummary:");
    for (const config of configs) {
      const summary = runSummary[config] as ConfigSummary;
      const pr = summary.pass_rate.mean ?? 0;
      const label = titleCase(config.replaceAll("_", " "));
      const lowN = summary.low_n ? " [low n]" : "";
      console.log(
        `  ${label}: ${formatFixed(pr * 100, 1)}% pass rate (${summary.passes}, ${summary.runs} runs)${lowN}`,
      );
    }
    console.log(`  Delta:         ${delta.pass_rate ?? "—"}`);

    return 0;
  };
}
