/** Use-case: `aggregate_benchmark`'s fs-touching operations --
 * `discoverEvalDirs`/`loadRunResults` (reading grading.json/timing.json/
 * eval_metadata.json trees) and `generateBenchmark` (their orchestration
 * plus `deps.now()` for `metadata.timestamp`). Ported from the flat
 * `aggregate_benchmark.ts` (behavior-pinned; do not "improve"), rewired so
 * this module never touches `node:fs`/the wall clock directly --
 * `composition/aggregate_benchmark.ts` binds the real deps singleton.
 *
 * **`deps` singleton contract**: `AggregateBenchmarkDeps` mirrors the flat
 * script's own `deps` object (`now`) exactly, plus one added property (`fs`)
 * for the file reads this use-case needs -- a new property, not a
 * renamed/removed one (the contract only requires existing property names
 * and default bindings survive unchanged). Every function below takes
 * `deps` (or a narrower `Pick<AggregateBenchmarkDeps, ...>`) as an explicit
 * parameter and reads its members at call time (`deps.fs.readFileSync(...)`,
 * `deps.now()`, never a destructured local) -- the composition layer builds
 * the ONE mutable singleton instance and threads the SAME object reference
 * through every call. No mutable slot lives in core itself -- see
 * `composition/aggregate_benchmark.ts`'s doc comment for where the
 * singleton object literal actually lives (`now`'s default reads the wall
 * clock, which is non-deterministic platform tech `core/**` is kept out of
 * by convention -- there is no `ClockPort`, since no ported command needs
 * one; this is the same behavior-freeze convention `core/application/services/
 * executors/base.ts`'s direct `Date.now()`/`performance.now()` calls
 * document for themselves -- even though the mechanical purity guard only
 * forbids `Bun.`/`process.` globals and `node:*` beyond `node:path`).
 *
 * `loadRunResults`' `console.log`/`console.error` calls are kept as bare
 * global calls, inline, exactly where the flat script had them (not
 * restructured into a returned list of warnings): they are tightly
 * interleaved with the nested eval/config/run directory walk, no pytest
 * case spies on them, and a bare `console.*` call is neither `Bun.`/
 * `process.` nor a `node:*` import -- the architecture purity test does not
 * flag it (same allowance `core/application/use-cases/grade_result.ts`'s
 * `cmdRun`/`cmdReview` already rely on). */

import { basename, join } from "node:path";
import type { FileSystemPort } from "../ports/file-system";
import { pyRepr } from "../../../shared/py";
import {
  AggregationError,
  CLI_NAMES,
  aggregateResults,
  compareEvalIds,
  numericOrNone,
  resolveConfigPair,
  utcTimestamp,
  type Benchmark,
  type BenchmarkRunEntry,
  type GenerateBenchmarkOptions,
  type LoadedRunResult,
} from "../../domain/aggregate_benchmark";

// ---------------------------------------------------------------------------
// Injectable side-effect seam: the flat script's own `export const deps` had
// exactly one member (`now`, overridable in tests mirroring pytest's monkeypatch
// boundary -- unused by today's pytest-ported suite, but the contract is
// preserved regardless). `fs` is an ADDED member for the file reads
// `discoverEvalDirs`/`loadRunResults` need.

export interface AggregateBenchmarkDeps {
  fs: FileSystemPort;
  now: () => Date;
}

// ---------------------------------------------------------------------------
// fs-backed local helpers (module-private; not part of the flat script's
// public surface either).

function isDir(fs: Pick<FileSystemPort, "statSync">, path: string): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Python int(str) (base 10), or null where Python raises ValueError. */
function pythonIntOrNull(text: string): number | null {
  const trimmed = text.trim();
  return /^[+-]?\d+$/.test(trimmed) ? Number(trimmed) : null;
}

// ---------------------------------------------------------------------------
// discover_eval_dirs / load_run_results

/** Port of `discover_eval_dirs`: an eval directory is any directory
 * directly under benchmarkDir that contains an eval_metadata.json, or
 * (legacy) is named eval-*. Workspace records (skills-as-run/,
 * harness-failures/, ...) match neither rule and are never eval dirs.
 * Returns absolute paths, sorted by name (mirrors `sorted(benchmark_dir.iterdir())`,
 * which for a shared parent is equivalent to sorting by name). */
export function discoverEvalDirs(deps: Pick<AggregateBenchmarkDeps, "fs">, benchmarkDir: string): string[] {
  const names = deps.fs.readdirSync(benchmarkDir).sort();
  const dirs: string[] = [];
  for (const name of names) {
    const full = join(benchmarkDir, name);
    if (!isDir(deps.fs, full)) continue;
    if (deps.fs.existsSync(join(full, "eval_metadata.json")) || name.startsWith("eval-")) {
      dirs.push(full);
    }
  }
  return dirs;
}

/** Port of `load_run_results`: all run results from a benchmark directory
 * (iteration-N layout: eval directories directly under benchmarkDir,
 * identified by an eval_metadata.json or an eval-* name). Returns
 * [results, nInconclusive]: results is keyed by config name (e.g.
 * "with_skill"/"without_skill", or "new_skill"/"old_skill"), each holding a
 * list of run results; nInconclusive is the total count of runs excluded
 * because grading.json's status != "complete" (harness failures, never
 * counted toward any config's pass rate). */
export function loadRunResults(
  deps: Pick<AggregateBenchmarkDeps, "fs">,
  benchmarkDir: string,
  expectedCli: string,
): [Record<string, LoadedRunResult[]>, number] {
  const evalDirs = discoverEvalDirs(deps, benchmarkDir);
  if (evalDirs.length === 0) {
    console.log(`No eval directories found in ${benchmarkDir}`);
    return [{}, 0];
  }

  const results: Record<string, LoadedRunResult[]> = {};
  let nInconclusive = 0;

  evalDirs.forEach((evalDir, evalIdx) => {
    const metadataPath = join(evalDir, "eval_metadata.json");
    const dirName = basename(evalDir);
    let evalName = dirName;
    let evalId: number | string = evalIdx;
    if (deps.fs.existsSync(metadataPath)) {
      try {
        const metadata = JSON.parse(deps.fs.readFileSync(metadataPath, "utf-8")) as Record<string, unknown>;
        evalId = ("eval_id" in metadata ? metadata["eval_id"] : evalIdx) as number | string;
        evalName = ("eval_name" in metadata ? metadata["eval_name"] : evalName) as string;
      } catch {
        evalId = evalIdx;
      }
    } else {
      const parsed = pythonIntOrNull(dirName.split("-")[1] ?? "");
      evalId = parsed ?? evalIdx;
    }

    for (const configName of deps.fs.readdirSync(evalDir).sort()) {
      const configDir = join(evalDir, configName);
      if (!isDir(deps.fs, configDir)) continue;
      // Skip non-config directories (inputs, outputs, etc.)
      const runNames = deps.fs
        .readdirSync(configDir)
        .filter((name) => name.startsWith("run-"))
        .sort();
      if (runNames.length === 0) continue;
      const config = configName;
      results[config] ??= [];

      for (const runName of runNames) {
        const runDir = join(configDir, runName);
        const runNumberText = runName.split("-")[1] ?? "";
        const runNumber = pythonIntOrNull(runNumberText);
        if (runNumber === null) {
          throw new AggregationError(`invalid literal for int() with base 10: ${pyRepr(runNumberText)}`);
        }
        const gradingFile = join(runDir, "grading.json");

        if (!deps.fs.existsSync(gradingFile)) {
          console.log(`Warning: grading.json not found in ${runDir}`);
          continue;
        }

        let grading: Record<string, unknown>;
        try {
          grading = JSON.parse(deps.fs.readFileSync(gradingFile, "utf-8")) as Record<string, unknown>;
        } catch (error) {
          console.log(`Warning: Invalid JSON in ${gradingFile}: ${messageOf(error)}`);
          continue;
        }

        const grader = (grading["grader"] as Record<string, unknown> | null | undefined) ?? {};
        const gradingCli = grader["cli"];
        if (gradingCli !== expectedCli) {
          throw new AggregationError(
            `${gradingFile} records grader.cli=${pyRepr(gradingCli)}; expected ${pyRepr(expectedCli)} from --cli`,
          );
        }

        // grading.json "status" guard: absent status = legacy-complete; an
        // explicit non-complete status means the run is excluded and
        // reported loudly (harness failure, not a target result).
        const status = grading["status"];
        if (status !== undefined && status !== null && status !== "complete") {
          console.log(`Warning: excluding ${gradingFile} — status=${pyRepr(status)} (not complete)`);
          nInconclusive += 1;
          continue;
        }

        const missingMetrics: string[] = [];

        // Extract metrics -- derive pass_rate/total from raw counts when
        // the grader omits them; counts are the source of truth.
        const summary = (grading["summary"] as Record<string, unknown> | null | undefined) ?? {};
        const passed = (summary["passed"] as number | null | undefined) ?? 0;
        const failed = (summary["failed"] as number | null | undefined) ?? 0;
        let total = summary["total"] as number | null | undefined;
        if (total == null) total = passed + failed;
        let passRate = summary["pass_rate"] as number | null | undefined;
        if (passRate == null) {
          missingMetrics.push("pass_rate");
          passRate = total ? passed / total : 0.0;
        }

        // Extract timing -- check grading.json first, then sibling
        // timing.json; never default to 0.0 (that biases stats toward
        // zero) -- null is preserved and filtered before aggregation.
        const timing = (grading["timing"] as Record<string, unknown> | null | undefined) ?? {};
        let timeSeconds = (timing["total_duration_seconds"] as number | null | undefined) ?? null;
        let tokens = (timing["total_tokens"] as number | null | undefined) ?? null;
        let costUsd = numericOrNone(timing["total_cost_usd"]);
        const timingFile = join(runDir, "timing.json");
        if (deps.fs.existsSync(timingFile)) {
          try {
            const timingData = JSON.parse(deps.fs.readFileSync(timingFile, "utf-8")) as Record<string, unknown>;
            if (timeSeconds === null) {
              timeSeconds = (timingData["total_duration_seconds"] as number | null | undefined) ?? null;
            }
            if (tokens === null) {
              tokens = (timingData["total_tokens"] as number | null | undefined) ?? null;
            }
            if (costUsd === null) {
              costUsd = numericOrNone(timingData["total_cost_usd"]);
            }
          } catch {
            // invalid timing.json: keep grading.json's values (Python `pass`)
          }
        }
        if (timeSeconds === null) missingMetrics.push("time_seconds");
        if (tokens === null) missingMetrics.push("tokens");
        if (costUsd === null) missingMetrics.push("cost_usd");

        // Extract metrics if available -- output_chars is kept separate
        // from tokens, never substituted for them
        const metrics = (grading["execution_metrics"] as Record<string, unknown> | null | undefined) ?? {};
        const toolCalls = (metrics["total_tool_calls"] as number | null | undefined) ?? 0;
        const outputChars = (metrics["output_chars"] as number | null | undefined) ?? null;
        const errors = (metrics["errors_encountered"] as number | null | undefined) ?? 0;

        // Extract expectations -- viewer requires fields: text, passed, evidence
        const rawExpectations = (grading["expectations"] as Record<string, unknown>[] | null | undefined) ?? [];
        for (const exp of rawExpectations) {
          if (!("text" in exp) || !("passed" in exp)) {
            console.log(
              `Warning: expectation in ${gradingFile} missing required fields (text, passed, evidence): ${pyRepr(exp)}`,
            );
          }
        }

        // Extract notes from user_notes_summary
        const notesSummary = (grading["user_notes_summary"] as Record<string, unknown> | null | undefined) ?? {};
        const notes: unknown[] = [
          ...((notesSummary["uncertainties"] as unknown[] | null | undefined) ?? []),
          ...((notesSummary["needs_review"] as unknown[] | null | undefined) ?? []),
          ...((notesSummary["workarounds"] as unknown[] | null | undefined) ?? []),
        ];

        results[config]!.push({
          eval_id: evalId,
          eval_name: evalName,
          run_number: runNumber,
          pass_rate: passRate,
          passed,
          failed,
          total,
          time_seconds: timeSeconds,
          tokens,
          cost_usd: costUsd,
          tool_calls: toolCalls,
          output_chars: outputChars,
          errors,
          missing_metrics: missingMetrics,
          expectations: rawExpectations,
          notes,
        });
      }
    }
  });

  return [results, nInconclusive];
}

// ---------------------------------------------------------------------------
// generate_benchmark

/** Port of `generate_benchmark`: complete benchmark.json payload from run
 * results. Throws AggregationError for Python's `raise ValueError(...)`
 * paths (unknown --cli, no graded runs found) -- see domain's
 * `resolveConfigPair` doc comment for why this and its sys.exit paths are
 * unified under one error type. */
export function generateBenchmark(
  deps: AggregateBenchmarkDeps,
  benchmarkDir: string,
  cli: string,
  options: GenerateBenchmarkOptions = {},
): Benchmark {
  if (!(CLI_NAMES as readonly string[]).includes(cli)) {
    throw new AggregationError(`Unknown CLI '${cli}'. Available: ${CLI_NAMES.join(", ")}`);
  }

  const [results, nInconclusive] = loadRunResults(deps, benchmarkDir, cli);
  if (Object.keys(results).length === 0) {
    throw new AggregationError(`No graded runs found in ${benchmarkDir}`);
  }

  const [resolvedPrimary, resolvedBaseline] = resolveConfigPair(
    Object.keys(results),
    options.primary ?? null,
    options.baseline ?? null,
  );
  const runSummary = aggregateResults(results, resolvedPrimary, resolvedBaseline);

  // Build runs array for benchmark.json
  const runs: BenchmarkRunEntry[] = [];
  for (const [config, configRuns] of Object.entries(results)) {
    for (const result of configRuns) {
      runs.push({
        eval_id: result.eval_id,
        eval_name: result.eval_name ?? null,
        configuration: config,
        run_number: result.run_number,
        result: {
          pass_rate: result.pass_rate,
          passed: result.passed,
          failed: result.failed,
          total: result.total,
          time_seconds: result.time_seconds ?? null,
          tokens: result.tokens ?? null,
          cost_usd: result.cost_usd ?? null,
          output_chars: result.output_chars ?? null,
          tool_calls: result.tool_calls ?? 0,
          errors: result.errors ?? 0,
        },
        expectations: result.expectations,
        notes: result.notes,
        missing_metrics: result.missing_metrics ?? [],
      });
    }
  }

  // Determine eval IDs from results
  const evalIds = [...new Set(Object.values(results).flatMap((rs) => rs.map((r) => r.eval_id)))].sort(
    compareEvalIds,
  );

  // run_counts: nested {config: {str(eval_id): count}} -- exposes asymmetric
  // per-eval counts (e.g. a crashed baseline run) instead of just the max.
  const runCounts: Record<string, Record<string, number>> = {};
  for (const [config, configRuns] of Object.entries(results)) {
    for (const result of configRuns) {
      const configCounts = (runCounts[config] ??= {});
      const evalKey = String(result.eval_id);
      configCounts[evalKey] = (configCounts[evalKey] ?? 0) + 1;
    }
  }
  const allCounts = Object.values(runCounts).flatMap((counts) => Object.values(counts));
  const runsPerConfiguration = allCounts.length > 0 ? Math.max(...allCounts) : 0;

  return {
    metadata: {
      skill_name: options.skillName || "<skill-name>",
      skill_path: options.skillPath || "<path/to/skill>",
      cli,
      executor_model: options.executorModel ?? null,
      executor_effort: options.executorEffort ?? null,
      analyzer_model: options.analyzerModel ?? null,
      timestamp: utcTimestamp(deps.now()),
      evals_run: evalIds,
      runs_per_configuration: runsPerConfiguration,
      run_counts: runCounts,
      n_inconclusive: nInconclusive,
    },
    runs,
    run_summary: runSummary,
    notes: [], // To be filled by analyzer
  };
}

// ---------------------------------------------------------------------------
// main()'s use-case surface: bundles the three operations `main` (the
// primary adapter) calls beyond pure domain formatting -- same shape as
// every other per-command primary adapter (see `MatrixReportUseCase`/
// `GenerateReportUseCase`). Pure formatting (`toPythonJson`, `generateMarkdown`,
// path defaults) stays in the primary adapter, imported straight from
// `core/domain/aggregate_benchmark` -- no need to route it through here.

export interface AggregateBenchmarkUseCase {
  /** Port of `main`'s `existsSync(args.benchmarkDir)` check. */
  benchmarkDirExists(benchmarkDir: string): boolean;
  /** The same `generateBenchmark` as above, already bound to the real
   * `AggregateBenchmarkDeps` singleton by composition -- the original
   * zero-deps-parameter signature. */
  generateBenchmark(benchmarkDir: string, cli: string, options?: GenerateBenchmarkOptions): Benchmark;
  /** Port of `main`'s two `writeFileSync(path, content, "utf-8")` calls
   * (benchmark.json and benchmark.md) -- the primary adapter builds each
   * file's text itself via domain's `toPythonJson`/`generateMarkdown`. */
  writeFile(path: string, content: string): void;
}
