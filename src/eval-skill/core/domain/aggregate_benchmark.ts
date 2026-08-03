/** Domain: pure types, constants, and pure computation for
 * `aggregate_benchmark.ts` — statistics (`calculateStats`, `aggregateResults`),
 * primary/baseline resolution (`resolveConfigPair`), markdown rendering
 * (`generateMarkdown`), and every plain data shape the pipeline passes
 * around (`Benchmark`, `RunSummary`, ...). Moved verbatim from the flat
 * `aggregate_benchmark.ts` (behavior-pinned; do not "improve") — everything
 * here touches only its in-memory arguments, never a file, a clock, or
 * `console`.
 *
 * Aggregate individual run results into benchmark summary statistics. Port
 * of `aggregate_benchmark.py`.
 *
 * Reads grading.json (and sibling timing.json) files from run directories
 * and produces:
 * - run_summary with mean, stddev, min, max, raw counts for each metric
 * - delta between the primary and baseline configurations
 *
 * The script supports the normative layout only:
 *
 *   <benchmark_dir>/            (an iteration-N directory)
 *   └── eval-N/
 *       ├── with_skill/
 *       │   ├── run-1/grading.json
 *       │   └── run-2/grading.json
 *       └── without_skill/
 *           ├── run-1/grading.json
 *           └── run-2/grading.json
 *
 * The primary configuration is resolved by name ("with_skill", else
 * "new_skill") and the baseline likewise ("without_skill", else
 * "old_skill"). Other config names require explicit --primary/--baseline.
 *
 * The fs-touching half of the pipeline (`discoverEvalDirs`, `loadRunResults`,
 * `generateBenchmark`) lives in
 * `core/application/use-cases/aggregate_benchmark.ts`, behind the `deps`
 * singleton composition binds (`composition/aggregate_benchmark.ts`); the
 * argv/console/exit-code shim lives in
 * `adapters/primary/cli/commands/aggregate_benchmark.ts`. `CLI_NAMES`/
 * `CliName` here are this module's OWN copy — deliberately not unified with
 * `core/application/services/executors/index.ts`'s identically-shaped
 * `CliName` (kept module-local per this task's brief). */

import { join, parse as parsePath } from "node:path";
import { pyRepr } from "../../shared/py";

// ---------------------------------------------------------------------------
// constants

export const PRIMARY_NAMES = ["with_skill", "new_skill"] as const;
export const BASELINE_NAMES = ["without_skill", "old_skill"] as const;
export const CLI_NAMES = ["claude", "codex"] as const;
export type CliName = (typeof CLI_NAMES)[number];

/** Surfaces as `sys.exit("Error: ...")` / `ValueError` do in
 * `aggregate_benchmark.main()`: caught by `main()`, printed to stderr as
 * `Error: <message>`, exit 1 -- never a UsageError (exit 2, argparse-level). */
export class AggregationError extends Error {}

// ---------------------------------------------------------------------------
// numeric coercion / python-format helpers

/** Port of `_numeric_or_none`: coerce a JSON-decoded value to a number when
 * it's actually numeric (Python's `isinstance(value, (int, float))`, which
 * -- since Python's `bool` is an `int` subclass -- also accepts booleans);
 * null otherwise. Guards the cost_usd extraction in
 * `core/application/use-cases/aggregate_benchmark.ts`'s `loadRunResults` --
 * absent or non-numeric total_cost_usd must be reported as missing, never
 * fabricated as a zero (same discipline as tokens/time_seconds). Exported
 * for that use-case (pure; kept here rather than duplicated there). */
export function numericOrNone(value: unknown): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return null;
}

/** Python round(value, ndigits): nearest multiple of 10^-ndigits, exact
 * decimal ties to even. */
function pythonRound(value: number, ndigits: number): number {
  const factor = 10 ** ndigits;
  const scaled = value * factor;
  if (!Number.isFinite(scaled)) return value;
  if (Math.abs(scaled % 1) === 0.5) {
    const floor = Math.floor(scaled);
    return (floor % 2 === 0 ? floor : floor + 1) / factor;
  }
  return Math.round(scaled) / factor;
}

/** f"{value:.{decimals}f}". Exported: also used by the primary adapter's
 * final CLI summary printout (`main`'s trailing `Summary:` block). */
export function formatFixed(value: number, decimals: number): string {
  return pythonRound(value, decimals).toFixed(decimals);
}

/** f"{value:+.{decimals}f}" -- explicit sign, negative zero (and any
 * negative value that rounds to zero) keeps "-", matching Python's own
 * sign-before-rounding behavior. */
function formatSigned(value: number, decimals: number): string {
  const rounded = pythonRound(value, decimals);
  const negative = value < 0 || Object.is(value, -0);
  return (negative ? "-" : "+") + Math.abs(rounded).toFixed(decimals);
}

/** str.title() over each "_"->" " word, e.g. "with_skill" -> "With Skill".
 * Exported: also used by the primary adapter's final CLI summary printout. */
export function titleCase(text: string): string {
  return text.replace(/[A-Za-z]+/g, (word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase());
}

/** Python list repr of strings: ['a', 'b']. */
function pyListRepr(items: string[]): string {
  return `[${items.map((item) => pyRepr(item)).join(", ")}]`;
}

// ---------------------------------------------------------------------------
// domain types

export interface StatBlock {
  mean: number | null;
  stddev: number | null;
  min: number | null;
  max: number | null;
}

export interface MetricStats extends StatBlock {
  n: number;
  n_missing?: number;
}

/** The per-run fields aggregateResults() reads -- a subset of
 * LoadedRunResult, mirroring the synthetic dicts in the pytest suite. */
export interface RunMetrics {
  pass_rate: number;
  passed: number;
  failed: number;
  total: number;
  time_seconds?: number | null;
  tokens?: number | null;
  cost_usd?: number | null;
  output_chars?: number | null;
}

/** One loaded run result (load_run_results' per-run dict). */
export interface LoadedRunResult extends RunMetrics {
  eval_id: number | string;
  eval_name: string;
  run_number: number;
  tool_calls: number;
  errors: number;
  missing_metrics: string[];
  expectations: unknown[];
  notes: unknown[];
}

export interface ConfigSummary {
  runs: number;
  passes: string;
  pass_rate: StatBlock;
  time_seconds: MetricStats;
  tokens: MetricStats;
  cost_usd: MetricStats;
  output_chars?: MetricStats;
  low_n?: boolean;
}

export interface DeltaSummary {
  primary: string;
  baseline: string;
  pass_rate: string;
  time_seconds: string | null;
  tokens: string | null;
  cost_usd: string | null;
}

/** Config name -> ConfigSummary, plus the "delta" key when resolvable. */
export type RunSummary = Record<string, ConfigSummary | DeltaSummary>;

export interface BenchmarkMetadata {
  skill_name: string;
  skill_path: string;
  cli: string;
  executor_model: string | null;
  executor_effort: string | null;
  analyzer_model: string | null;
  timestamp: string;
  evals_run: (number | string)[];
  runs_per_configuration: number;
  run_counts: Record<string, Record<string, number>>;
  n_inconclusive: number;
}

export interface BenchmarkRunEntry {
  eval_id: number | string;
  eval_name: string | null;
  configuration: string;
  run_number: number;
  result: {
    pass_rate: number;
    passed: number;
    failed: number;
    total: number;
    time_seconds: number | null;
    tokens: number | null;
    cost_usd: number | null;
    output_chars: number | null;
    tool_calls: number;
    errors: number;
  };
  expectations: unknown[];
  notes: unknown[];
  missing_metrics: string[];
}

export interface Benchmark {
  metadata: BenchmarkMetadata;
  runs: BenchmarkRunEntry[];
  run_summary: RunSummary;
  notes: unknown[];
}

export interface GenerateBenchmarkOptions {
  skillName?: string;
  skillPath?: string;
  primary?: string | null;
  baseline?: string | null;
  executorModel?: string | null;
  analyzerModel?: string | null;
  executorEffort?: string | null;
}

// ---------------------------------------------------------------------------
// calculate_stats

/** Port of `calculate_stats`: mean, sample stddev (0.0 when n == 1), min,
 * max -- all rounded to 4 decimals; all-null block for an empty list. */
export function calculateStats(values: number[]): StatBlock {
  if (values.length === 0) {
    return { mean: null, stddev: null, min: null, max: null };
  }
  const n = values.length;
  const mean = values.reduce((acc, x) => acc + x, 0) / n;
  let stddev = 0.0;
  if (n > 1) {
    const variance = values.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (n - 1);
    stddev = Math.sqrt(variance);
  }
  return {
    mean: pythonRound(mean, 4),
    stddev: pythonRound(stddev, 4),
    min: pythonRound(Math.min(...values), 4),
    max: pythonRound(Math.max(...values), 4),
  };
}

// ---------------------------------------------------------------------------
// resolve_config_pair

/** Port of `resolve_config_pair`: explicit --primary/--baseline win
 * (validated), otherwise the conventional names. Throws AggregationError
 * (mirrors Python's `sys.exit("Error: ...")`, which also surfaces on
 * stderr with exit 1 -- the "Error: " prefix Python bakes into the message
 * itself is added uniformly by the CLI layer here instead, so every exit-1
 * path -- this and the ValueError ones below -- looks identical to the
 * caller regardless of which Python mechanism produced it) when two or
 * more configs exist but the pair cannot be determined. */
export function resolveConfigPair(
  configs: string[],
  primaryArg: string | null = null,
  baselineArg: string | null = null,
): [string | null, string | null] {
  if (primaryArg || baselineArg) {
    if (!(primaryArg && baselineArg)) {
      throw new AggregationError("--primary and --baseline must be provided together");
    }
    for (const [flag, name] of [
      ["--primary", primaryArg],
      ["--baseline", baselineArg],
    ] as const) {
      if (!configs.includes(name)) {
        throw new AggregationError(
          `${flag} config '${name}' not found; discovered configs: ${pyListRepr([...configs].sort())}`,
        );
      }
    }
    if (primaryArg === baselineArg) {
      throw new AggregationError("--primary and --baseline must name different configs");
    }
    return [primaryArg, baselineArg];
  }

  const primary = PRIMARY_NAMES.find((name) => configs.includes(name)) ?? null;
  const baseline = BASELINE_NAMES.find((name) => configs.includes(name)) ?? null;

  if (primary && baseline) return [primary, baseline];

  if (configs.length < 2) return [primary ?? configs[0] ?? null, null];

  throw new AggregationError(
    `cannot determine primary/baseline pair from configs ${pyListRepr([...configs].sort())} ` +
      `(expected ${PRIMARY_NAMES[0]}/${BASELINE_NAMES[0]} or ${PRIMARY_NAMES[1]}/${BASELINE_NAMES[1]}); ` +
      "pass --primary and --baseline explicitly",
  );
}

// ---------------------------------------------------------------------------
// aggregate_results

/** Port of `aggregate_results`: per-config stats with the n/n_missing
 * discipline (tokens/time/cost blocks always present; n_missing only when
 * nonzero; output_chars only when any run reported it), plus the
 * primary-minus-baseline delta resolved by config NAME, never dict/insertion
 * order. */
export function aggregateResults(
  results: Record<string, RunMetrics[]>,
  primary: string | null = null,
  baseline: string | null = null,
): RunSummary {
  const runSummary: RunSummary = {};

  for (const [config, runs] of Object.entries(results)) {
    const n = runs.length;
    const passRates = runs.map((r) => r.pass_rate);
    const timeValues = runs.map((r) => r.time_seconds).filter((v): v is number => v !== null && v !== undefined);
    const tokenValues = runs.map((r) => r.tokens).filter((v): v is number => v !== null && v !== undefined);
    const costValues = runs.map((r) => r.cost_usd).filter((v): v is number => v !== null && v !== undefined);
    const charValues = runs.map((r) => r.output_chars).filter((v): v is number => v !== null && v !== undefined);
    const passedCount = runs.reduce((acc, r) => acc + r.passed, 0);
    const expectationCount = runs.reduce((acc, r) => acc + r.total, 0);

    const tokensStats: MetricStats = { ...calculateStats(tokenValues), n: tokenValues.length };
    const tokensMissing = n - tokenValues.length;
    if (tokensMissing) tokensStats.n_missing = tokensMissing;

    const timeStats: MetricStats = { ...calculateStats(timeValues), n: timeValues.length };
    const timeMissing = n - timeValues.length;
    if (timeMissing) timeStats.n_missing = timeMissing;

    // Same shape and missing-value discipline as tokensStats/timeStats
    // above: always present (never conditionally omitted the way
    // output_chars is below), n_missing added only when nonzero.
    const costStats: MetricStats = { ...calculateStats(costValues), n: costValues.length };
    const costMissing = n - costValues.length;
    if (costMissing) costStats.n_missing = costMissing;

    const summary: ConfigSummary = {
      runs: n,
      passes: `${passedCount}/${expectationCount}`,
      pass_rate: calculateStats(passRates),
      time_seconds: timeStats,
      tokens: tokensStats,
      cost_usd: costStats,
    };

    if (charValues.length > 0) {
      const charStats: MetricStats = { ...calculateStats(charValues), n: charValues.length };
      const charsMissing = n - charValues.length;
      if (charsMissing) charStats.n_missing = charsMissing;
      summary.output_chars = charStats;
    }

    if (n < 3) summary.low_n = true;

    runSummary[config] = summary;
  }

  if (primary && baseline && primary in runSummary && baseline in runSummary) {
    const p = runSummary[primary] as ConfigSummary;
    const b = runSummary[baseline] as ConfigSummary;

    const deltaPassRate = (p.pass_rate.mean ?? 0) - (b.pass_rate.mean ?? 0);

    const delta: DeltaSummary = {
      primary,
      baseline,
      pass_rate: formatSigned(deltaPassRate, 2),
      time_seconds: null,
      tokens: null,
      cost_usd: null,
    };

    if (p.time_seconds.n && b.time_seconds.n) {
      delta.time_seconds = formatSigned((p.time_seconds.mean ?? 0) - (b.time_seconds.mean ?? 0), 1);
    }
    if (p.tokens.n && b.tokens.n) {
      delta.tokens = formatSigned((p.tokens.mean ?? 0) - (b.tokens.mean ?? 0), 0);
    }
    if (p.cost_usd.n && b.cost_usd.n) {
      delta.cost_usd = formatSigned((p.cost_usd.mean ?? 0) - (b.cost_usd.mean ?? 0), 4);
    }

    runSummary["delta"] = delta;
  }

  return runSummary;
}

// ---------------------------------------------------------------------------
// generate_benchmark helpers (the fs-orchestrating body itself lives in
// core/application/use-cases/aggregate_benchmark.ts's `generateBenchmark`)

/** Python's `sorted()` over eval ids (homogeneous int or str in practice;
 * this port tolerates a mix instead of Python's `TypeError` -- not
 * exercised by any test, see the report's Deviations). Exported: used by
 * the use-case's `generateBenchmark` to sort `metadata.evals_run`. */
export function compareEvalIds(a: number | string, b: number | string): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/** `datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")`. Exported:
 * used by the use-case's `generateBenchmark` on `deps.now()`'s result. */
export function utcTimestamp(date: Date): string {
  return date.toISOString().slice(0, 19) + "Z";
}

// ---------------------------------------------------------------------------
// generate_markdown

/** Port of `_format_stat_cell`: "mean ± stddev" (scaled, suffixed), or an
 * em dash when no data exists. */
function formatStatCell(stats: Partial<StatBlock> | undefined, scale = 1.0, suffix = "", decimals = 0): string {
  if (!stats || stats.mean == null) return "—";
  const mean = stats.mean * scale;
  const stddev = (stats.stddev ?? 0) * scale;
  return `${formatFixed(mean, decimals)}${suffix} ± ${formatFixed(stddev, decimals)}${suffix}`;
}

/** Port of `generate_markdown`: human-readable benchmark.md. Column order
 * follows the resolved primary/baseline pair, not dict order. No trailing
 * newline -- parity with the Python writer. */
export function generateMarkdown(benchmark: Benchmark): string {
  const metadata = benchmark.metadata;
  const runSummary = benchmark.run_summary;

  const configs = Object.keys(runSummary).filter((k) => k !== "delta");
  const delta: Partial<DeltaSummary> = (runSummary["delta"] as DeltaSummary | undefined) ?? {};

  const configA = delta.primary || (configs[0] ?? "config_a");
  const configB = delta.baseline || (configs[1] ?? "config_b");
  const labelA = titleCase(configA.replaceAll("_", " "));
  const labelB = titleCase(configB.replaceAll("_", " "));

  const aSummary: Partial<ConfigSummary> = (runSummary[configA] as ConfigSummary | undefined) ?? {};
  const bSummary: Partial<ConfigSummary> = (runSummary[configB] as ConfigSummary | undefined) ?? {};
  const nA = aSummary.runs ?? 0;
  const nB = bSummary.runs ?? 0;

  const lines = [
    `# Skill Benchmark: ${metadata.skill_name}`,
    "",
    `**CLI**: ${metadata.cli}`,
    `**Model**: ${metadata.executor_model || "not recorded"}`,
    `**Date**: ${metadata.timestamp}`,
    `**Evals**: ${metadata.evals_run.map(String).join(", ")} (up to ${metadata.runs_per_configuration} runs per configuration)`,
  ];
  if (metadata.n_inconclusive) {
    lines.push(
      `**Excluded (inconclusive)**: ${metadata.n_inconclusive} run(s) — harness failures, not counted in any pass rate`,
    );
  }
  lines.push("");
  lines.push(
    "## Summary",
    "",
    `| Metric | ${labelA} (n=${nA}) | ${labelB} (n=${nB}) | Delta (${labelA} − ${labelB}) |`,
    "|--------|------------|---------------|-------|",
  );

  // Format pass rate with raw expectation counts
  let aPr = formatStatCell(aSummary.pass_rate, 100, "%");
  let bPr = formatStatCell(bSummary.pass_rate, 100, "%");
  if (aSummary.passes) aPr += ` (${aSummary.passes})`;
  if (bSummary.passes) bPr += ` (${bSummary.passes})`;
  lines.push(`| Pass Rate | ${aPr} | ${bPr} | ${delta.pass_rate || "—"} |`);

  // Format time
  const aTime = formatStatCell(aSummary.time_seconds, 1.0, "s", 1);
  const bTime = formatStatCell(bSummary.time_seconds, 1.0, "s", 1);
  const deltaTime = delta.time_seconds ? `${delta.time_seconds}s` : "—";
  lines.push(`| Time | ${aTime} | ${bTime} | ${deltaTime} |`);

  // Format tokens (total_tokens only, never mixed with output_chars)
  const aTokens = formatStatCell(aSummary.tokens);
  const bTokens = formatStatCell(bSummary.tokens);
  lines.push(`| Tokens | ${aTokens} | ${bTokens} | ${delta.tokens || "—"} |`);

  // Format cost (USD; missing entirely on CLIs/runs that don't report it,
  // e.g. codex -- shows as "—" via formatStatCell, never a fabricated $0)
  const aCost = formatStatCell(aSummary.cost_usd, 1.0, "", 4);
  const bCost = formatStatCell(bSummary.cost_usd, 1.0, "", 4);
  lines.push(`| Cost (USD) | ${aCost} | ${bCost} | ${delta.cost_usd || "—"} |`);

  // Format output chars as a separate optional stat
  if (aSummary.output_chars || bSummary.output_chars) {
    const aChars = formatStatCell(aSummary.output_chars);
    const bChars = formatStatCell(bSummary.output_chars);
    lines.push(`| Output Chars | ${aChars} | ${bChars} | — |`);
  }

  const caveats: string[] = [];
  for (const config of configs) {
    const summary = runSummary[config] as ConfigSummary;
    const tokensStats = summary.tokens ?? {};
    if (tokensStats.n_missing) {
      caveats.push(
        `Tokens for ${config}: aggregated over ${tokensStats.n ?? 0} of ` +
          `${summary.runs ?? 0} runs (n_missing: ${tokensStats.n_missing}).`,
      );
    }
    const timeStats = summary.time_seconds ?? {};
    if (timeStats.n_missing) {
      caveats.push(
        `Time for ${config}: aggregated over ${timeStats.n ?? 0} of ` +
          `${summary.runs ?? 0} runs (n_missing: ${timeStats.n_missing}).`,
      );
    }
    const costStats = summary.cost_usd ?? {};
    if (costStats.n_missing) {
      caveats.push(
        `Cost for ${config}: aggregated over ${costStats.n ?? 0} of ` +
          `${summary.runs ?? 0} runs (n_missing: ${costStats.n_missing}).`,
      );
    }
  }
  for (const config of configs) {
    const summary = runSummary[config] as ConfigSummary;
    if (summary.low_n) {
      caveats.push(`Warning: ${config} has only ${summary.runs} run(s) ` + "(fewer than 3) — results are anecdotal.");
    }
  }
  if (caveats.length > 0) {
    lines.push("");
    for (const caveat of caveats) lines.push(`- ${caveat}`);
  }

  // Notes section
  if (benchmark.notes && benchmark.notes.length > 0) {
    lines.push("", "## Notes", "");
    for (const note of benchmark.notes) lines.push(`- ${note}`);
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// output path / JSON-serialization helpers -- pure path arithmetic and
// value formatting the primary adapter's `main` needs but cannot do itself
// (`adapters/primary/**` may not import `node:path` directly per the
// dependency-rule table; same rationale as `matrix_report.ts`'s
// `defaultOutPath`).

/** `--output`'s default value: "<benchmark_dir>/benchmark.json". Pure path
 * arithmetic, ported verbatim from `main`'s own
 * `args.output ?? join(args.benchmarkDir, "benchmark.json")`. */
export function defaultBenchmarkJsonPath(benchmarkDir: string): string {
  return join(benchmarkDir, "benchmark.json");
}

/** `Path.with_suffix(".md")`: replace the final extension (or append one
 * when there isn't already one). */
export function withMdSuffix(jsonPath: string): string {
  const parsed = parsePath(jsonPath);
  return join(parsed.dir, parsed.name + ".md");
}

/** `json.dump(benchmark, f, indent=2)` with Python's default
 * `ensure_ascii=True`: every character outside the printable-ASCII range
 * `0x20`-`0x7e` is escaped as `\uXXXX` (Python's own `ESCAPE_ASCII` pattern
 * is `[^\ -~]`, i.e. "not space through tilde"). `JSON.stringify` already
 * escapes control characters `0x00`-`0x1f` and quote/backslash the same way
 * JSON requires either way, so the only characters it leaves literal that
 * Python would still escape are `0x7f` (DEL) and everything from `0x80` up
 * (CJK, em dashes, emoji, ...) -- exactly the range this regex covers. No
 * trailing newline, matching `json.dump`'s own output. */
// Built from numeric code points (rather than a `\uXXXX` regex literal)
// so the source file never has to carry a raw DEL byte or a raw
// noncharacter glyph -- this is a character class range, one code point
// per boundary.
const NON_PRINTABLE_ASCII_RANGE_START = String.fromCharCode(127); // DEL
const NON_PRINTABLE_ASCII_RANGE_END = String.fromCharCode(65535); // U+FFFF
const NON_PRINTABLE_ASCII = new RegExp(
  "[" + NON_PRINTABLE_ASCII_RANGE_START + "-" + NON_PRINTABLE_ASCII_RANGE_END + "]",
  "g",
);

/** Exported: the primary adapter's `main` calls this to build
 * `benchmark.json`'s written text; the actual write goes through
 * `AggregateBenchmarkUseCase.writeFile` (fs, use-case). */
export function toPythonJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(NON_PRINTABLE_ASCII, (ch) =>
    "\\u".concat(ch.charCodeAt(0).toString(16).padStart(4, "0")),
  );
}
