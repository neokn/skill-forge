/** Composition root for `aggregate_benchmark.ts`. Wires the real `node:fs`
 * adapter (`NodeFileSystem`) and the real wall clock (`() => new Date()`)
 * into `core/application/use-cases/aggregate_benchmark.ts` and re-exports
 * the flat module's exact public surface (Appendix A: `deps`,
 * `PRIMARY_NAMES`, `BASELINE_NAMES`, `CLI_NAMES`, `CliName`,
 * `AggregationError`, `StatBlock`, `MetricStats`, `RunMetrics`,
 * `LoadedRunResult`, `ConfigSummary`, `DeltaSummary`, `RunSummary`,
 * `BenchmarkMetadata`, `BenchmarkRunEntry`, `Benchmark`, `calculateStats`,
 * `resolveConfigPair`, `discoverEvalDirs`, `loadRunResults`,
 * `aggregateResults`, `GenerateBenchmarkOptions`, `generateBenchmark`,
 * `generateMarkdown`).
 *
 * **`deps` singleton contract**: `deps` below is THE one mutable object
 * instance -- same property name (`now`) and same default binding
 * (`() => new Date()`) as the pre-migration flat script's own `export const
 * deps` (plus one ADDED property, `fs`, for the grading.json/timing.json/
 * eval_metadata.json reads `discoverEvalDirs`/`loadRunResults` need; the
 * contract only requires existing properties survive unchanged, not that no
 * new ones are added). This module IS the import path tests use, so
 * `deps.now = fake` would be
 * visible to every call below: `discoverEvalDirs`/`loadRunResults`/
 * `generateBenchmark` all read `deps.<member>` at call time (never a
 * destructured local), and this file's own bound wrapper functions
 * (`discoverEvalDirs`, `loadRunResults`, `generateBenchmark` below) pass
 * THIS SAME object reference into the core functions on every call -- never
 * a snapshot taken once.
 *
 * **Why the singleton's default binding lives HERE, not in core**: `fs`
 * (`NodeFileSystem`) is platform tech `core/**` is forbidden from touching
 * (machine-enforced -- see `tests/architecture/dependency-rule.test.ts`'s
 * `node:*` guard). `now`'s default (`() => new Date()`) reads the wall
 * clock -- non-deterministic, so it is kept out of core by the same
 * behavior-freeze convention `core/application/services/executors/base.ts`'s
 * direct `Date.now()`/`performance.now()` calls document for themselves,
 * even though the mechanical purity guard (`Bun.`/`process.`/`node:*`
 * beyond `node:path`) would not by itself flag a bare `new Date()` call.
 * There is no `ClockPort` here to route through -- introducing one just for
 * this binding (`new Date(clock.nowEpochMs())`) would be a DIFFERENT
 * binding than the original's exact `() => new Date()` -- the singleton
 * contract preserves the original binding verbatim, not a lookalike. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import {
  discoverEvalDirs as coreDiscoverEvalDirs,
  generateBenchmark as coreGenerateBenchmark,
  loadRunResults as coreLoadRunResults,
  type AggregateBenchmarkDeps,
  type AggregateBenchmarkUseCase,
} from "../core/application/use-cases/aggregate_benchmark";
import type {
  Benchmark,
  GenerateBenchmarkOptions,
  LoadedRunResult,
} from "../core/domain/aggregate_benchmark";

export * from "../core/domain/aggregate_benchmark";

// ---------------------------------------------------------------------------
// THE deps singleton

/** The ONE mutable deps instance -- see this module's doc comment. */
export const deps: AggregateBenchmarkDeps = {
  fs: nodeFileSystem,
  now: () => new Date(),
};

// ---------------------------------------------------------------------------
// bound API -- exact original (zero-deps-parameter) signatures, closing
// over the singleton above.

export function discoverEvalDirs(benchmarkDir: string): string[] {
  return coreDiscoverEvalDirs(deps, benchmarkDir);
}

export function loadRunResults(
  benchmarkDir: string,
  expectedCli: string,
): [Record<string, LoadedRunResult[]>, number] {
  return coreLoadRunResults(deps, benchmarkDir, expectedCli);
}

export function generateBenchmark(
  benchmarkDir: string,
  cli: string,
  options: GenerateBenchmarkOptions = {},
): Benchmark {
  return coreGenerateBenchmark(deps, benchmarkDir, cli, options);
}

// ---------------------------------------------------------------------------
// the wired AggregateBenchmarkUseCase -- injected into createMain(deps)
// below. Reuses the SAME bound `generateBenchmark` above (no second
// copy).

export const aggregateBenchmarkMainDeps: AggregateBenchmarkUseCase = {
  benchmarkDirExists: (benchmarkDir) => deps.fs.existsSync(benchmarkDir),
  generateBenchmark,
  writeFile: (path, content) => deps.fs.writeFileSync(path, content, "utf-8"),
};

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/aggregate_benchmark";
export const main = createMain(aggregateBenchmarkMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
