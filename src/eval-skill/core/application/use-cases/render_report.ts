/** Use-case: `render_report`'s I/O orchestration — discovering combo
 * directories inside a workspace base (copies `matrix_report.ts`'s
 * `discoverComboDirs`/`loadJson`/`asRecord` tolerance patterns locally, per
 * the one-file-per-command house convention: copy, don't import across
 * commands), then reading the runbook plus every combo's `benchmark.json` /
 * `review.json` / per-run `timing.json` / `grading.json` / `outputs/` and
 * shaping all of it into the `ReportData` the domain layer's
 * `renderReportHtml` (and its pure builders `computeHighlights`/
 * `computePerEvalGrid`/`computeRunbookVerdict`/`meanSd`) consume.
 *
 * Rewired onto `FileSystemPort` + an injected `loadRunbook` so this module
 * never touches `node:fs` directly — `composition/render_report.ts` binds
 * the real adapters (the real `nodeFileSystem` and the real
 * `services/runbook.ts`'s `loadRunbook`, the same way `composition/
 * grade_result.ts` wires its own `loadRunbook` dependency).
 *
 * Data-source split (design doc "Data sources" table):
 * `benchmark.json`'s `runs[]` is authoritative for WHICH (eval, config, run)
 * triples exist, their pass/fail result, and per-expectation pass/fail +
 * evidence (already copied there verbatim by `aggregate-benchmark` from each
 * run's own `grading.json`) — a missing `benchmark.json` degrades the whole
 * combo to a "benchmark missing" stub, mirroring `matrix_report`'s own
 * tolerance. Each run's OWN `timing.json` supplies the token in/out
 * breakdown `benchmark.json`'s `run_summary` never aggregates (it only ever
 * sums a single combined `tokens` figure) — this use-case reads it directly,
 * never invents an in/out split from the combined total. Each run's OWN
 * `grading.json` supplies exactly one thing `benchmark.json` doesn't carry:
 * the optional `expected_output_comparison` field. */

import { basename, dirname, extname, join } from "node:path";
import type { DirentLike, FileSystemPort } from "../ports/file-system";
import {
  computeHighlights,
  computePerEvalGrid,
  computeRunbookVerdict,
  meanSd,
  type ComboAgg,
  type ComboDetail,
  type ComparisonPoint,
  type EvalConfigMetrics,
  type EvalDetail,
  type ExpectationRow,
  type GateDisplay,
  type ReportData,
  type RunPairPanel,
  type RunSideDetail,
  type SuggestionDisplay,
  type TriggerRowDisplay,
  type TriggerSectionData,
} from "../../domain/render_report";

export interface RenderReportUseCaseDeps {
  fs: FileSystemPort;
  loadRunbook: (path: string) => Record<string, unknown>;
}

export interface GatherReportDataOptions {
  workspaceBase: string;
  runbookPath: string;
  triggerResultsPath: string;
}

export interface RenderReportUseCase {
  /** Same discovery rule as `matrix_report.ts` (copied, not imported --
   * house convention): `workspaceBase` itself if it has its own
   * `benchmark.json`, then every CHILD directory that has its own
   * `benchmark.json`, sorted by child name. */
  discoverComboDirs(workspaceBase: string): string[];
  /** Cheap existence check used by the primary adapter's "no combos found"
   * guard, mirroring `matrix_report`'s own `missingBenchmark` tolerance
   * without paying for a full `gatherReportData` walk. */
  hasBenchmark(comboDir: string): boolean;
  gatherReportData(options: GatherReportDataOptions): ReportData;
  writeReport(outPath: string, html: string): void;
}

const EXCLUDED_OUTPUT_NAMES = new Set(["transcript.md", "user_notes.md", "metrics.json"]);

/** Extensions listed by name (+ size, when available) rather than inlined —
 * design doc: "binary/image files listed by name + size only (no base64
 * embedding)". Everything else defaults to text-inlineable, matching what
 * `outputs/` actually holds in practice (markdown/JSON/plain-text
 * artifacts). */
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".svg",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".bin",
  ".exe",
  ".dll",
  ".so",
  ".mp3",
  ".mp4",
  ".wav",
  ".mov",
  ".avi",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
]);

/** Build a `RenderReportUseCase` bound to the given ports. */
export function createRenderReportUseCase(deps: RenderReportUseCaseDeps): RenderReportUseCase {
  function isDirectory(path: string): boolean {
    try {
      return deps.fs.statSync(path).isDirectory();
    } catch {
      return false;
    }
  }

  function isFile(path: string): boolean {
    try {
      return deps.fs.statSync(path).isFile();
    } catch {
      return false;
    }
  }

  /** Byte size of `path`, when the concrete `FileSystemPort` adapter's
   * `statSync` result happens to carry one. `StatsLike` itself only
   * promises `isFile`/`isDirectory` (see that port's own doc comment) —
   * extending the port for a single "size for a binary-file listing" need
   * was out of scope for this command (not in the brief's file list), so
   * this reads `.size` defensively off whatever the adapter actually
   * returns: the real `node:fs.Stats` object has it, so production reports
   * show a real size; a fake/test adapter that doesn't populate it degrades
   * to `null` ("size unknown") rather than throwing. */
  function fileSizeOf(path: string): number | null {
    try {
      const stats = deps.fs.statSync(path) as unknown as { size?: unknown };
      return typeof stats.size === "number" ? stats.size : null;
    } catch {
      return null;
    }
  }

  // -- copied locally from matrix_report.ts (house convention: copy,
  // don't import across commands) --------------------------------------

  function discoverComboDirs(workspaceBase: string): string[] {
    const dirs: string[] = [];
    if (isFile(join(workspaceBase, "benchmark.json"))) {
      dirs.push(workspaceBase);
    }
    if (isDirectory(workspaceBase)) {
      const children = deps.fs
        .readdirSync(workspaceBase)
        .filter((name) => isDirectory(join(workspaceBase, name)) && isFile(join(workspaceBase, name, "benchmark.json")))
        .sort();
      for (const name of children) dirs.push(join(workspaceBase, name));
    }
    return dirs;
  }

  function hasBenchmark(comboDir: string): boolean {
    return isFile(join(comboDir, "benchmark.json"));
  }

  /** Parsed JSON value, or null when the file is absent/unparseable —
   * callers treat both the same way (a missing dependency, not an error).
   * Only `JSON.parse`'s failure is swallowed; a genuine read failure
   * (EACCES, EISDIR, ...) propagates, matching `matrix_report.ts`'s
   * `loadJson`. */
  function loadJson(path: string): unknown {
    if (!isFile(path)) return null;
    const text = deps.fs.readFileSync(path, "utf-8");
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  }

  function numOrNull(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function strOrNull(value: unknown): string | null {
    return typeof value === "string" ? value : null;
  }

  function safeReadText(path: string): string {
    try {
      return deps.fs.readFileSync(path, "utf-8");
    } catch {
      return "(failed to read file)";
    }
  }

  // -- runbook eval extraction -------------------------------------------

  interface RunbookEvalMeta {
    id: number | string;
    name: string;
    type: string;
    prompt: string;
    expectedOutput: string;
    expectations: string[];
  }

  function extractRunbookEvals(runbook: Record<string, unknown>): RunbookEvalMeta[] {
    const raw = Array.isArray(runbook["evals"]) ? runbook["evals"] : [];
    return raw.map((rawEntry) => {
      const e = asRecord(rawEntry) ?? {};
      const expectationsRaw = Array.isArray(e["expectations"]) ? e["expectations"] : [];
      const id = typeof e["id"] === "number" || typeof e["id"] === "string" ? e["id"] : "";
      return {
        id,
        name: strOrNull(e["eval_name"]) ?? "",
        type: strOrNull(e["type"]) ?? "",
        prompt: strOrNull(e["prompt"]) ?? "",
        expectedOutput: strOrNull(e["expected_output"]) ?? "",
        expectations: expectationsRaw.filter((x): x is string => typeof x === "string"),
      };
    });
  }

  // -- benchmark.json runs[] lookup ---------------------------------------

  function filterRunEntries(runs: unknown[], evalId: number | string, configuration: string): Record<string, unknown>[] {
    return runs
      .map((r) => asRecord(r))
      .filter((r): r is Record<string, unknown> => r !== null && r["configuration"] === configuration && String(r["eval_id"]) === String(evalId))
      .sort((a, b) => Number(a["run_number"] ?? 0) - Number(b["run_number"] ?? 0));
  }

  function expectationPassed(entries: unknown[], text: string, fallbackIndex: number): boolean | null {
    // Match by exact text first -- the grader contract asks it to list
    // expectations verbatim but doesn't guarantee array order matches the
    // runbook's own order; falling back to position keeps this tolerant of
    // a grader that reordered anyway.
    for (const raw of entries) {
      const e = asRecord(raw);
      if (e && e["text"] === text && typeof e["passed"] === "boolean") return e["passed"];
    }
    const fallback = asRecord(entries[fallbackIndex]);
    return fallback && typeof fallback["passed"] === "boolean" ? fallback["passed"] : null;
  }

  // -- per-run output text (outputs/ minus metadata files, transcript
  // fallback) -------------------------------------------------------------

  function loadOutputText(runDir: string): { text: string; sourceLabel: string } {
    const outputsDir = join(runDir, "outputs");
    const candidateNames: string[] = [];
    if (isDirectory(outputsDir)) {
      let entries: DirentLike[] = [];
      try {
        entries = deps.fs.readdirSync(outputsDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (entry.isFile() && !EXCLUDED_OUTPUT_NAMES.has(entry.name)) candidateNames.push(entry.name);
      }
      candidateNames.sort();
    }

    if (candidateNames.length > 0) {
      const parts = candidateNames.map((name) => {
        const relPath = join(outputsDir, name);
        const ext = extname(name).toLowerCase();
        if (BINARY_EXTENSIONS.has(ext)) {
          const size = fileSizeOf(relPath);
          return `[${name}] (binary${size !== null ? `, ${size} bytes` : ""} — not inlined)`;
        }
        const content = safeReadText(relPath);
        return candidateNames.length > 1 ? `--- ${name} ---\n${content}` : content;
      });
      return { text: parts.join("\n\n"), sourceLabel: candidateNames.map((n) => `outputs/${n}`).join(", ") };
    }

    const runDirTranscript = join(runDir, "transcript.md");
    if (isFile(runDirTranscript)) {
      return { text: safeReadText(runDirTranscript), sourceLabel: "transcript.md" };
    }
    const outputsTranscript = join(outputsDir, "transcript.md");
    if (isFile(outputsTranscript)) {
      return { text: safeReadText(outputsTranscript), sourceLabel: "outputs/transcript.md" };
    }
    return { text: "", sourceLabel: "no output recorded" };
  }

  // -- per-run grading.json's optional expected_output_comparison ---------

  function extractComparisonPoints(grading: Record<string, unknown> | null): ComparisonPoint[] | null {
    if (!grading) return null;
    const comparison = asRecord(grading["expected_output_comparison"]);
    if (!comparison) return null;
    const points = Array.isArray(comparison["points"]) ? comparison["points"] : null;
    if (!points) return null;
    const result: ComparisonPoint[] = [];
    for (const raw of points) {
      const p = asRecord(raw);
      if (!p) continue;
      const status = p["status"];
      if (status === "matched" || status === "partial" || status === "missing") {
        result.push({ status, note: strOrNull(p["note"]) ?? "" });
      }
    }
    return result;
  }

  // -- one run's full loaded detail ---------------------------------------

  interface LoadedRunSide {
    side: RunSideDetail;
    passRate: number | null;
    expectations: unknown[];
  }

  function loadRunSide(comboDir: string, evalName: string, configuration: string, entry: Record<string, unknown>): LoadedRunSide {
    const runNumber = Number(entry["run_number"] ?? 0);
    const runDir = join(comboDir, evalName, configuration, `run-${runNumber}`);
    const result = asRecord(entry["result"]) ?? {};

    const timing = asRecord(loadJson(join(runDir, "timing.json")));
    const tokensBlock = timing ? asRecord(timing["tokens"]) : null;
    const timeSeconds = timing ? numOrNull(timing["total_duration_seconds"]) : null;
    // "Tokens in" is the full input side the API processed — bare `input`
    // excludes prompt-cache traffic (cache_creation/cache_read), which on a
    // CLI run with caching is ~99% of it (the smoke fixture reads 18 raw vs
    // ~50K with cache), so bare input renders as a nonsense "in 18".
    const rawInput = tokensBlock ? numOrNull(tokensBlock["input"]) : null;
    const tokensIn =
      rawInput === null
        ? null
        : rawInput +
          (tokensBlock ? (numOrNull(tokensBlock["cache_creation"]) ?? 0) : 0) +
          (tokensBlock ? (numOrNull(tokensBlock["cache_read"]) ?? 0) : 0);
    const tokensOut = tokensBlock ? numOrNull(tokensBlock["output"]) : null;
    const costUsd = timing ? numOrNull(timing["total_cost_usd"]) : null;

    const grading = asRecord(loadJson(join(runDir, "grading.json")));
    const comparisonPoints = extractComparisonPoints(grading);

    const { text, sourceLabel } = loadOutputText(runDir);

    return {
      side: { runNumber, sourceLabel, text, timeSeconds, tokensIn, tokensOut, costUsd, comparisonPoints },
      passRate: numOrNull(result["pass_rate"]),
      expectations: Array.isArray(entry["expectations"]) ? entry["expectations"] : [],
    };
  }

  // -- one eval's full detail, for one combo -------------------------------

  interface RawTimingValue {
    timeSeconds: number | null;
    tokensIn: number | null;
    tokensOut: number | null;
    costUsd: number | null;
  }

  const EMPTY_METRICS: EvalConfigMetrics = {
    passRate: { mean: null, sd: null, n: 0 },
    time: { mean: null, sd: null, n: 0 },
    tokensIn: { mean: null, sd: null, n: 0 },
    tokensOut: { mean: null, sd: null, n: 0 },
    cost: { mean: null, sd: null, n: 0 },
  };

  function emptyEvalDetail(index: number, ev: RunbookEvalMeta): EvalDetail {
    return {
      index,
      name: ev.name,
      type: ev.type,
      prompt: ev.prompt,
      expectedOutput: ev.expectedOutput,
      deltaPp: null,
      warn: false,
      primaryMetrics: { ...EMPTY_METRICS },
      baselineMetrics: { ...EMPTY_METRICS },
      expectationRows: ev.expectations.map((text) => ({ text, primaryRuns: [], baselineRuns: [] })),
      runPairs: [],
    };
  }

  function buildEvalDetail(
    comboDir: string,
    ev: RunbookEvalMeta,
    index: number,
    benchmarkRuns: unknown[],
    primaryName: string,
    baselineName: string,
  ): { detail: EvalDetail; rawValues: RawTimingValue[] } {
    const primaryEntries = filterRunEntries(benchmarkRuns, ev.id, primaryName);
    const baselineEntries = filterRunEntries(benchmarkRuns, ev.id, baselineName);

    const primaryLoaded = primaryEntries.map((entry) => loadRunSide(comboDir, ev.name, primaryName, entry));
    const baselineLoaded = baselineEntries.map((entry) => loadRunSide(comboDir, ev.name, baselineName, entry));

    const rawValues: RawTimingValue[] = [...primaryLoaded, ...baselineLoaded].map((r) => ({
      timeSeconds: r.side.timeSeconds,
      tokensIn: r.side.tokensIn,
      tokensOut: r.side.tokensOut,
      costUsd: r.side.costUsd,
    }));

    function metricsOf(loaded: LoadedRunSide[]): EvalConfigMetrics {
      return {
        passRate: meanSd(loaded.map((r) => r.passRate).filter((v): v is number => v !== null)),
        time: meanSd(loaded.map((r) => r.side.timeSeconds).filter((v): v is number => v !== null)),
        tokensIn: meanSd(loaded.map((r) => r.side.tokensIn).filter((v): v is number => v !== null)),
        tokensOut: meanSd(loaded.map((r) => r.side.tokensOut).filter((v): v is number => v !== null)),
        cost: meanSd(loaded.map((r) => r.side.costUsd).filter((v): v is number => v !== null)),
      };
    }

    const primaryMetrics = metricsOf(primaryLoaded);
    const baselineMetrics = metricsOf(baselineLoaded);

    const deltaPp =
      primaryMetrics.passRate.mean !== null && baselineMetrics.passRate.mean !== null
        ? Math.round((primaryMetrics.passRate.mean - baselineMetrics.passRate.mean) * 100)
        : null;

    const expectationRows: ExpectationRow[] = ev.expectations.map((text, i) => ({
      text,
      primaryRuns: primaryLoaded.map((r) => expectationPassed(r.expectations, text, i)),
      baselineRuns: baselineLoaded.map((r) => expectationPassed(r.expectations, text, i)),
    }));

    const pairCount = Math.max(primaryLoaded.length, baselineLoaded.length);
    const runPairs: RunPairPanel[] = [];
    for (let i = 0; i < pairCount; i++) {
      runPairs.push({
        runNumber: i + 1,
        primary: primaryLoaded[i]?.side ?? null,
        baseline: baselineLoaded[i]?.side ?? null,
      });
    }

    return {
      detail: {
        index,
        name: ev.name,
        type: ev.type,
        prompt: ev.prompt,
        expectedOutput: ev.expectedOutput,
        deltaPp,
        warn: deltaPp !== null && deltaPp <= 0,
        primaryMetrics,
        baselineMetrics,
        expectationRows,
        runPairs,
      },
      rawValues,
    };
  }

  // -- review.json -> GateDisplay[]/SuggestionDisplay[] --------------------

  function buildGates(review: Record<string, unknown>): GateDisplay[] {
    const raw = Array.isArray(review["gates"]) ? review["gates"] : [];
    return raw.map((r) => {
      const g = asRecord(r) ?? {};
      return {
        name: strOrNull(g["name"]) ?? "",
        observed: g["observed"] !== undefined && g["observed"] !== null ? String(g["observed"]) : "—",
        passed: g["passed"] === true,
      };
    });
  }

  function buildSuggestions(review: Record<string, unknown>): SuggestionDisplay[] {
    const raw = Array.isArray(review["suggestions"]) ? review["suggestions"] : [];
    return raw.map((r) => {
      const s = asRecord(r) ?? {};
      return {
        priority: strOrNull(s["priority"]) ?? "",
        scope: strOrNull(s["scope"]) ?? "",
        suggestion: strOrNull(s["suggestion"]) ?? "",
        evidence: strOrNull(s["evidence"]) ?? "",
        expectedImpact: strOrNull(s["expected_impact"]) ?? "",
        validation: strOrNull(s["validation"]) ?? "",
      };
    });
  }

  // -- combo-wide aggregate (Layer 1 table row + Layer 2 totals-line) ------

  function computeComboAgg(rawValues: RawTimingValue[]): ComboAgg | null {
    if (rawValues.length === 0) return null;
    const times = rawValues.map((v) => v.timeSeconds).filter((v): v is number => v !== null);
    const tokensIn = rawValues.map((v) => v.tokensIn).filter((v): v is number => v !== null);
    const tokensOut = rawValues.map((v) => v.tokensOut).filter((v): v is number => v !== null);
    const costs = rawValues.map((v) => v.costUsd).filter((v): v is number => v !== null);
    return {
      meanTimeSeconds: meanSd(times).mean,
      meanTokensIn: meanSd(tokensIn).mean,
      meanTokensOut: meanSd(tokensOut).mean,
      meanCostUsd: meanSd(costs).mean,
      runCount: rawValues.length,
    };
  }

  function formatPassDisplay(summary: Record<string, unknown>): string {
    const passRateBlock = asRecord(summary["pass_rate"]);
    const mean = passRateBlock ? numOrNull(passRateBlock["mean"]) : null;
    const passes = strOrNull(summary["passes"]);
    if (mean === null && passes === null) return "—";
    const pct = mean !== null ? `${Math.round(mean * 100)}%` : "—";
    return passes ? `${pct} (${passes})` : pct;
  }

  /** `benchmark.json`'s `run_summary.delta.pass_rate` is a formatted string
   * like "+0.28" (a FRACTION, matching `aggregate_benchmark.ts`'s
   * `formatSigned` — never a percentage) — parse it back to a number and
   * scale to percentage points for display. */
  function parseDeltaPp(value: unknown): number | null {
    if (typeof value !== "string") return null;
    const parsed = Number(value.replace(/^\+/, ""));
    return Number.isFinite(parsed) ? Math.round(parsed * 100) : null;
  }

  // -- one combo's full detail ----------------------------------------------

  interface BuiltCombo {
    detail: ComboDetail;
    timestamp: string | null;
    skillName: string | null;
  }

  function buildComboDetail(comboDir: string, runbookEvals: RunbookEvalMeta[]): BuiltCombo {
    const id = basename(comboDir);
    const benchmark = asRecord(loadJson(join(comboDir, "benchmark.json")));
    const review = asRecord(loadJson(join(comboDir, "review.json")));

    const verdictRaw = review ? review["verdict"] : null;
    const verdict: ComboDetail["verdict"] =
      verdictRaw === "pass" || verdictRaw === "fail" || verdictRaw === "inconclusive" ? verdictRaw : null;
    const reviewerBlock = review ? asRecord(review["reviewer"]) : null;
    const reviewerError = reviewerBlock && typeof reviewerBlock["error"] === "string" ? reviewerBlock["error"] : null;
    const gates = review ? buildGates(review) : [];
    const assessment = review ? strOrNull(review["assessment"]) : null;
    const suggestions = review ? buildSuggestions(review) : [];

    if (benchmark === null) {
      return {
        detail: {
          id,
          label: id,
          cli: null,
          model: null,
          effort: null,
          missingBenchmark: true,
          verdict,
          verdictNote: null,
          gates,
          assessment,
          suggestions,
          reviewerError,
          agg: null,
          withLabel: "with_skill",
          baseLabel: "without_skill",
          withPassDisplay: "benchmark missing",
          basePassDisplay: "benchmark missing",
          deltaPassPp: null,
          evals: runbookEvals.map((ev, i) => emptyEvalDetail(i, ev)),
        },
        timestamp: null,
        skillName: review ? strOrNull(review["skill_name"]) : null,
      };
    }

    const metadata = asRecord(benchmark["metadata"]) ?? {};
    const runSummary = asRecord(benchmark["run_summary"]) ?? {};
    const delta = asRecord(runSummary["delta"]) ?? {};
    const primaryName = strOrNull(delta["primary"]) ?? "with_skill";
    const baselineName = strOrNull(delta["baseline"]) ?? "without_skill";
    const cli = strOrNull(metadata["cli"]);
    const model = strOrNull(metadata["executor_model"]);
    const effort = strOrNull(metadata["executor_effort"]);
    const label = [cli, model, effort].filter((v): v is string => !!v).join(" · ") || id;

    const runsArr = Array.isArray(benchmark["runs"]) ? (benchmark["runs"] as unknown[]) : [];
    const built = runbookEvals.map((ev, i) => buildEvalDetail(comboDir, ev, i, runsArr, primaryName, baselineName));
    const evalDetails = built.map((b) => b.detail);
    const allRawValues = built.flatMap((b) => b.rawValues);

    const agg = computeComboAgg(allRawValues);

    const primarySummary = asRecord(runSummary[primaryName]) ?? {};
    const baselineSummary = asRecord(runSummary[baselineName]) ?? {};
    const withPassDisplay = formatPassDisplay(primarySummary);
    const basePassDisplay = formatPassDisplay(baselineSummary);
    const deltaPassPp = parseDeltaPp(delta["pass_rate"]);

    let verdictNote: string | null = null;
    if (verdict === "fail" && gates.length > 0) {
      const failedNames = gates.filter((g) => !g.passed).map((g) => g.name);
      if (failedNames.length > 0) verdictNote = `failed gate(s): ${failedNames.join(", ")}`;
    }

    return {
      detail: {
        id,
        label,
        cli,
        model,
        effort,
        missingBenchmark: false,
        verdict,
        verdictNote,
        gates,
        assessment,
        suggestions,
        reviewerError,
        agg,
        withLabel: primaryName,
        baseLabel: baselineName,
        withPassDisplay,
        basePassDisplay,
        deltaPassPp,
        evals: evalDetails,
      },
      timestamp: strOrNull(metadata["timestamp"]),
      skillName: strOrNull(metadata["skill_name"]) ?? (review ? strOrNull(review["skill_name"]) : null),
    };
  }

  // -- trigger_results.json -------------------------------------------------

  function gatherTrigger(path: string): TriggerSectionData {
    if (!isFile(path)) {
      return { present: false, invocationLabel: null, rows: [], totalCorrect: 0, totalRuns: 0 };
    }
    const parsed = asRecord(loadJson(path));
    if (!parsed) {
      return { present: false, invocationLabel: null, rows: [], totalCorrect: 0, totalRuns: 0 };
    }

    const invocation = asRecord(parsed["invocation"]);
    let invocationLabel: string | null = null;
    if (invocation) {
      const cli = strOrNull(invocation["cli"]) ?? "?";
      const model = strOrNull(invocation["model"]) ?? "default model";
      const effort = strOrNull(invocation["effort"]) ?? "default effort";
      invocationLabel = `${cli} · ${model} · ${effort}`;
    } else {
      const cli = strOrNull(parsed["cli"]);
      if (cli) {
        const effort = strOrNull(parsed["effort"]) ?? "default effort";
        invocationLabel = `${cli} · model not recorded · ${effort}`;
      }
    }

    const resultsRaw = Array.isArray(parsed["results"]) ? parsed["results"] : [];
    const rows: TriggerRowDisplay[] = [];
    let totalCorrect = 0;
    let totalRuns = 0;
    for (const raw of resultsRaw) {
      const r = asRecord(raw);
      if (!r) continue;
      const query = strOrNull(r["query"]) ?? "";
      const shouldTrigger = r["should_trigger"] === true;
      const triggers = numOrNull(r["triggers"]) ?? 0;
      const runs = numOrNull(r["runs"]) ?? 0;
      const errors = numOrNull(r["errors"]) ?? 0;
      // Same "correct" convention `generate_report.ts`'s `aggregateRuns`
      // already establishes: for a should-trigger query, correctness IS the
      // trigger count; for a should-NOT-trigger query, correctness is
      // staying silent (runs minus triggers).
      const correct = shouldTrigger ? triggers : runs - triggers;
      totalCorrect += correct;
      totalRuns += runs;
      const glyphs = "✅".repeat(Math.max(0, correct)) + "❌".repeat(Math.max(0, runs - correct));
      const countLabel = shouldTrigger ? `triggered ${triggers}/${runs}` : `silent ${runs - triggers}/${runs}`;
      const status: TriggerRowDisplay["status"] = runs === 0 ? "wrong" : correct === runs ? "expected" : correct === 0 ? "wrong" : "flaky";
      rows.push({
        query,
        shouldTrigger,
        glyphs,
        countLabel,
        status,
        errorNote: errors > 0 ? `${errors} error(s) during measurement` : null,
      });
    }
    return { present: true, invocationLabel, rows, totalCorrect, totalRuns };
  }

  // -- top-level gather -------------------------------------------------------

  function gatherReportData(options: GatherReportDataOptions): ReportData {
    const runbook = deps.loadRunbook(options.runbookPath);
    const runbookEvals = extractRunbookEvals(runbook);
    const comboDirs = discoverComboDirs(options.workspaceBase);

    let dateLabel: string | null = null;
    let skillName: string | null = null;
    const combos: ComboDetail[] = comboDirs.map((dir) => {
      const built = buildComboDetail(dir, runbookEvals);
      if (dateLabel === null && built.timestamp) dateLabel = built.timestamp;
      if (skillName === null && built.skillName) skillName = built.skillName;
      return built.detail;
    });

    if (skillName === null) {
      const targetSkill = strOrNull(runbook["target_skill"]);
      skillName = targetSkill ? basename(targetSkill) : strOrNull(runbook["runbook"]);
    }

    const evalNames = runbookEvals.map((e) => e.name);
    const highlights = computeHighlights(combos);
    const perEvalGrid = computePerEvalGrid(evalNames, combos);
    const { verdict, label: verdictLabel } = computeRunbookVerdict(combos);
    const trigger = gatherTrigger(options.triggerResultsPath);

    return {
      runbookId: strOrNull(runbook["runbook"]) ?? "",
      skillName: skillName ?? "",
      lang: strOrNull(runbook["lang"]),
      runbookPath: options.runbookPath,
      workspaceBaseLabel: basename(options.workspaceBase),
      dateLabel,
      verdict,
      verdictLabel,
      combos,
      perEvalGrid,
      highlights,
      trigger,
    };
  }

  function writeReport(outPath: string, html: string): void {
    deps.fs.mkdirSync(dirname(outPath), { recursive: true });
    deps.fs.writeFileSync(outPath, html, "utf-8");
  }

  return { discoverComboDirs, hasBenchmark, gatherReportData, writeReport };
}
