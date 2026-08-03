/** Domain: pure types and pure rendering logic for `render-report`. New
 * command (no Python original to port) implementing
 * `docs/superpowers/specs/2026-08-02-runbook-report-design.md` — a
 * self-contained `report.html` whose structure mirrors the runbook itself:
 * Layer 1 is a cross-combo matrix summary (landing view); Layer 2 is one
 * per-combo detail section, all fully pre-rendered server-side and selected
 * via a dropdown/row-link (the inline `<script>` only toggles visibility and
 * drives the paired-run carousel — no client-side templating from embedded
 * JSON, per the design doc's "Template requirements").
 *
 * Nothing here touches `node:fs`/`Bun.*`/`process.*` — every value
 * `renderReportHtml` interpolates is already-gathered, plain data; the
 * filesystem walk and JSON reads live in
 * `core/application/use-cases/render_report.ts`. `node:path` IS used, but
 * only for two small pure path-arithmetic helpers (`defaultReportOutPath`/
 * `defaultTriggerResultsPath`) the primary adapter needs but cannot compute
 * itself (`adapters/primary/**` may not import `node:path` directly —
 * dependency-rule table), same rationale as `matrix_report.ts`'s own
 * `defaultOutPath`.
 *
 * Escaping is non-negotiable (design doc "Template requirements"): a
 * quote-safe `escapeHtml` (`& < > " '`) is run over EVERY interpolated
 * value, attribute contexts included — the known `viewer.html` XSS pattern
 * (an `escapeHtml` that misses `"`/`'`, plus unescaped `html +=`
 * concatenation) must not be reproduced here. No inline event handler ever
 * has a dynamic value spliced into its JS source (e.g. `onclick="foo('${x}')"`)
 * — even a fully quote-escaped value breaks out of a single-quoted JS string
 * once the browser's HTML-attribute decoder runs before the JS parser sees
 * it. Every dynamic value instead travels through a `data-*` attribute (safe:
 * plain HTML-attribute escaping, read back via `.dataset`/`.getAttribute`,
 * never re-parsed as code); `onclick`/`onchange` attribute VALUES are always
 * a fixed string this file authors once (`"reportGoto(this)"`,
 * `"reportRunStep(this,-1)"`, ...), never built by interpolation. */

import { join } from "node:path";

// ---------------------------------------------------------------------------
// default flag values (pure path arithmetic)

/** `--out`'s default value: "<workspace-base>/report.html" -- the
 * iteration dir itself, now that per-iteration artifacts live INSIDE it
 * rather than beside it. */
export function defaultReportOutPath(workspaceBase: string): string {
  return join(workspaceBase, "report.html");
}

/** `--trigger-results`'s default value:
 * "<workspace-base>/trigger_results.json" -- used only if the file
 * exists; the primary adapter checks existence, this is pure path
 * arithmetic only. */
export function defaultTriggerResultsPath(workspaceBase: string): string {
  return join(workspaceBase, "trigger_results.json");
}

// ---------------------------------------------------------------------------
// escaping

/** Python `html.escape(s, quote=True)`-equivalent: same five replacements,
 * `&` first so it never double-escapes entities the later replacements
 * introduce. Safe in both text-node and (double-quoted) attribute-value
 * contexts — the two contexts this whole file ever interpolates into. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

/** Em dash for a genuinely absent value (matches `matrix_report.ts`'s
 * `cell()` convention: only `null`/`undefined` fall back — an empty string
 * is a real, if blank, value and renders as nothing). */
function t(value: string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return escapeHtml(value);
}

// ---------------------------------------------------------------------------
// small pure formatting helpers (module-private; renderReportHtml and the
// exported pure builders are the only public surface)

/** CSS-selector-safe id fragment: every character outside `[A-Za-z0-9_-]`
 * collapses to `-` -- defensive, even though a combo id is now always
 * either a bare slug (e.g. `claude-sonnet-5-low`, a child directory name)
 * or a workspace-base basename (e.g. `iteration-1`), neither of which
 * contains punctuation in practice. Guards against a leading digit too (an
 * ident may not start with one unescaped), though no real combo id does. */
function slugForDom(id: string): string {
  const slug = id.replace(/[^A-Za-z0-9_-]/g, "-");
  return /^[A-Za-z]/.test(slug) ? slug : `c-${slug}`;
}

function fmtInt(n: number | null): string {
  if (n === null) return "—";
  const rounded = Math.round(n);
  const sign = rounded < 0 ? "-" : "";
  const digits = Math.abs(rounded).toString();
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function fmtSeconds(n: number | null): string {
  return n === null ? "—" : `${n.toFixed(1)}s`;
}

function fmtCost(n: number | null): string {
  return n === null ? "—" : `$${n.toFixed(4)}`;
}

/** Explicit sign, always — `+0pp` reads as "measured, and it's zero"
 * (the ceiling-effect case this whole report is built to surface), distinct
 * from `—` ("not measured at all"). */
function fmtSignedPp(n: number | null): string {
  return n === null ? "—" : `${n >= 0 ? "+" : ""}${n}pp`;
}

/** "mean ± sd (n=N)" using `numFmt` for both the mean and the sd figure (one
 * `unit` suffix, appended once — matches the design mock's "19.3 ± 1.8 s"
 * style, not a unit-per-number "19.3s ± 1.8s"). `n===1` omits "± sd" (sd is
 * always exactly 0 for a single sample; showing "± 0.0" would read as false
 * precision) but still states `n=1` so a reader knows this is a single
 * observation, not a stable statistic. */
function fmtMeanSd(stats: MeanSd, numFmt: (n: number) => string, unit: string): string {
  if (stats.n === 0 || stats.mean === null) return "—";
  if (stats.n === 1) return `${numFmt(stats.mean)}${unit} (n=1)`;
  return `${numFmt(stats.mean)} ± ${numFmt(stats.sd ?? 0)}${unit} (n=${stats.n})`;
}

/** `str.title()` over each letter-run, e.g. "with skill" -> "With Skill".
 * Local copy of `aggregate_benchmark.ts`'s `titleCase` (house convention:
 * copy small pure helpers locally rather than import across commands). */
function titleCase(text: string): string {
  return text.replace(/[A-Za-z]+/g, (word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase());
}

/** "with_skill" -> "With Skill". Configuration names are the runbook's own
 * vocabulary (`with_skill`/`without_skill`, or `new_skill`/`old_skill` for
 * improvement-mode runs) — this never hardcodes either pair. */
function prettyConfigName(name: string): string {
  return titleCase(name.replaceAll("_", " "));
}

// ---------------------------------------------------------------------------
// mean/sd — "per-run and per-config token stats (mean ± sd) computed from
// raw timing values" (design doc's domain-layer bullet)

export interface MeanSd {
  mean: number | null;
  sd: number | null;
  n: number;
}

/** Sample stddev (n-1 denominator, 0 for n===1), matching
 * `aggregate_benchmark.ts`'s `calculateStats` — a local copy (house
 * convention), since this report computes its own mean/sd directly from raw
 * per-run `timing.json`/`benchmark.json` values rather than reading
 * `benchmark.json`'s own `run_summary` (which aggregates across ALL evals in
 * a configuration, not per-eval — see this file's use-case counterpart for
 * why per-eval granularity needs its own computation). */
export function meanSd(values: number[]): MeanSd {
  const n = values.length;
  if (n === 0) return { mean: null, sd: null, n: 0 };
  const mean = values.reduce((acc, x) => acc + x, 0) / n;
  let sd = 0;
  if (n > 1) {
    const variance = values.reduce((acc, x) => acc + (x - mean) ** 2, 0) / (n - 1);
    sd = Math.sqrt(variance);
  }
  return { mean, sd, n };
}

// ---------------------------------------------------------------------------
// ReportData — the full shape `renderReportHtml` consumes. Built by
// `core/application/use-cases/render_report.ts`'s `gatherReportData`.

export interface HighlightEntry {
  comboId: string;
  comboLabel: string;
  valueLabel: string;
}

export interface Highlights {
  lift: HighlightEntry | null;
  time: HighlightEntry | null;
  tokens: HighlightEntry | null;
  cost: HighlightEntry | null;
  /** Set when a time/tokens/cost/lift winner itself measured zero or
   * negative lift — "fastest because nothing was observably different from
   * baseline" is a warning, not an accolade (design doc decision 4: "bad
   * news must be prominent"). `null` when nothing needs flagging. */
  caution: string | null;
}

export interface PerEvalGridCell {
  comboId: string;
  deltaPp: number | null;
  warn: boolean;
  available: boolean;
}

export interface PerEvalGridRow {
  evalIndex: number;
  evalName: string;
  cells: PerEvalGridCell[];
}

export interface TriggerRowDisplay {
  query: string;
  shouldTrigger: boolean;
  /** A count-shaped glyph string (✅ × correct, ❌ × incorrect) — NOT a
   * literal per-run-in-order sequence: `trigger_results.json`'s
   * `results[]` entries only carry aggregate `triggers`/`runs` counts (see
   * `run_eval.ts`'s `TriggerEvalResult`), never a per-run boolean array, so
   * there is no run ORDER to reproduce. The glyph count is still an honest
   * summary of how many of the `runs` observations were "correct"
   * (triggered when it should, silent when it shouldn't). */
  glyphs: string;
  /** e.g. "triggered 2/3" (should_trigger: true) or "silent 3/3"
   * (should_trigger: false) — the raw, human-phrased count. */
  countLabel: string;
  status: "expected" | "flaky" | "wrong";
  errorNote: string | null;
}

export interface TriggerSectionData {
  /** `false` when no `trigger_results.json` was found — the whole section
   * renders a "Tier 1 results not recorded" note instead of a table. */
  present: boolean;
  /** e.g. "claude · claude-haiku-4-5-20251001 · low", from the trigger
   * file's `invocation` block (or a degraded fallback using its top-level
   * `cli`/`effort` when `invocation` itself is absent). `null` only when
   * `present` is also `false`. */
  invocationLabel: string | null;
  rows: TriggerRowDisplay[];
  totalCorrect: number;
  totalRuns: number;
}

export interface GateDisplay {
  name: string;
  observed: string;
  passed: boolean;
}

export interface SuggestionDisplay {
  priority: string;
  scope: string;
  suggestion: string;
  evidence: string;
  expectedImpact: string;
  validation: string;
}

export interface ComparisonPoint {
  status: "matched" | "partial" | "missing";
  note: string;
}

export interface RunSideDetail {
  runNumber: number;
  /** Where the shown text came from — a real `outputs/` filename (e.g.
   * "outputs/benchmark_analysis.md") or the literal "transcript.md" /
   * "outputs/transcript.md" when falling back (design doc: "label the
   * source, e.g. filename vs 'transcript'"). */
  sourceLabel: string;
  text: string;
  timeSeconds: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  /** `null` = `grading.json` had no `expected_output_comparison` (or no
   * `grading.json` at all) — renders "not compared". An empty array is a
   * DIFFERENT, meaningful state (the field was present but had nothing to
   * report) and renders its own distinct note. */
  comparisonPoints: ComparisonPoint[] | null;
}

export interface RunPairPanel {
  runNumber: number;
  primary: RunSideDetail | null;
  baseline: RunSideDetail | null;
}

export interface EvalConfigMetrics {
  /** Fraction 0..1 per run (each run's own `result.pass_rate`). */
  passRate: MeanSd;
  time: MeanSd;
  tokensIn: MeanSd;
  tokensOut: MeanSd;
  cost: MeanSd;
}

export interface ExpectationRow {
  text: string;
  /** One entry per discovered run, in run-number order; `null` = that run
   * had no matching expectation entry (grader dropped it / harness
   * failure), rendered as a neutral placeholder rather than a false ❌. */
  primaryRuns: (boolean | null)[];
  baselineRuns: (boolean | null)[];
}

export interface EvalDetail {
  index: number;
  name: string;
  type: string;
  prompt: string;
  expectedOutput: string;
  deltaPp: number | null;
  warn: boolean;
  primaryMetrics: EvalConfigMetrics;
  baselineMetrics: EvalConfigMetrics;
  expectationRows: ExpectationRow[];
  runPairs: RunPairPanel[];
}

export interface ComboAgg {
  meanTimeSeconds: number | null;
  meanTokensIn: number | null;
  meanTokensOut: number | null;
  meanCostUsd: number | null;
  runCount: number;
}

export interface ComboDetail {
  /** Combo directory basename, e.g. "claude-haiku-4-5-20251001-low" (a
   * child directory of the workspace base) -- or the workspace base's own
   * basename, e.g. "iteration-1", when the base dir itself is the combo
   * (a no-matrix run). */
  id: string;
  /** "cli · model · effort" (whichever of the three are known). */
  label: string;
  cli: string | null;
  model: string | null;
  effort: string | null;
  missingBenchmark: boolean;
  verdict: "pass" | "fail" | "inconclusive" | null;
  verdictNote: string | null;
  gates: GateDisplay[];
  assessment: string | null;
  suggestions: SuggestionDisplay[];
  reviewerError: string | null;
  agg: ComboAgg | null;
  /** Resolved primary/baseline configuration NAMES for this combo (e.g.
   * "with_skill"/"without_skill", or "new_skill"/"old_skill") — read from
   * `benchmark.json`'s `run_summary.delta`, same resolution
   * `matrix_report.ts` already uses, never hardcoded. */
  withLabel: string;
  baseLabel: string;
  withPassDisplay: string;
  basePassDisplay: string;
  deltaPassPp: number | null;
  /** One entry per RUNBOOK eval, same order as `evals[]` — always present
   * (even when data is missing/partial) so index-aligned cross-combo
   * comparisons (`computePerEvalGrid`) never have to guess which combo's
   * `evals[]` array is authoritative. */
  evals: EvalDetail[];
}

export interface ReportData {
  runbookId: string;
  skillName: string;
  runbookPath: string;
  workspaceBaseLabel: string;
  /** The runbook's optional `lang` (schemas.md § runbook), stamped as the
   * document's `<html lang>` attribute; absent/null falls back to "en".
   * Optional so pre-existing ReportData constructions stay valid. */
  lang?: string | null;
  /** From the first combo's `benchmark.json` `metadata.timestamp` that has
   * one; `null` when no combo has a usable benchmark. */
  dateLabel: string | null;
  verdict: "pass" | "fail" | "inconclusive";
  verdictLabel: string;
  combos: ComboDetail[];
  perEvalGrid: PerEvalGridRow[];
  highlights: Highlights;
  trigger: TriggerSectionData;
}

// ---------------------------------------------------------------------------
// pure builders

/** Summary highlights: best lift / lowest mean time / fewest tokens in+out /
 * lowest cost, across every combo that has usable data for that metric.
 * Ties are broken deterministically by "first encountered wins" (strict
 * `>`/`<` comparison, never `>=`/`<=`) — combos are iterated in their
 * existing discovery order (base dir first, then children sorted by name,
 * per `matrix_report.ts`'s `discoverComboDirs`), matching the same
 * first-max-wins convention `generate_report.ts`'s `pyMax` documents for
 * Python's own `max(items, key=...)`. A combo missing the relevant data
 * (`missingBenchmark`, or an `agg`/`deltaPassPp` that's `null`) is skipped
 * for that metric, not treated as a zero. */
export function computeHighlights(combos: ComboDetail[]): Highlights {
  function pick(
    metric: (c: ComboDetail) => number | null,
    better: (candidate: number, currentBest: number) => boolean,
    label: (c: ComboDetail) => string,
  ): HighlightEntry | null {
    let bestCombo: ComboDetail | null = null;
    let bestValue = 0;
    for (const c of combos) {
      const v = metric(c);
      if (v === null) continue;
      if (bestCombo === null || better(v, bestValue)) {
        bestCombo = c;
        bestValue = v;
      }
    }
    return bestCombo ? { comboId: bestCombo.id, comboLabel: bestCombo.label, valueLabel: label(bestCombo) } : null;
  }

  const lift = pick(
    (c) => c.deltaPassPp,
    (cand, cur) => cand > cur,
    (c) => fmtSignedPp(c.deltaPassPp),
  );
  const time = pick(
    (c) => c.agg?.meanTimeSeconds ?? null,
    (cand, cur) => cand < cur,
    (c) => fmtSeconds(c.agg!.meanTimeSeconds),
  );
  const tokens = pick(
    (c) => (c.agg?.meanTokensIn ?? null) !== null && (c.agg?.meanTokensOut ?? null) !== null
      ? c.agg!.meanTokensIn! + c.agg!.meanTokensOut!
      : null,
    (cand, cur) => cand < cur,
    (c) => `${fmtInt(c.agg!.meanTokensIn)} in / ${fmtInt(c.agg!.meanTokensOut)} out`,
  );
  const cost = pick(
    (c) => c.agg?.meanCostUsd ?? null,
    (cand, cur) => cand < cur,
    (c) => fmtCost(c.agg!.meanCostUsd),
  );

  const flaggedLabels = new Set<string>();
  for (const entry of [lift, time, tokens, cost]) {
    if (!entry) continue;
    const combo = combos.find((c) => c.id === entry.comboId);
    if (combo && (combo.deltaPassPp === null || combo.deltaPassPp <= 0)) {
      flaggedLabels.add(entry.comboLabel);
    }
  }
  const caution =
    flaggedLabels.size > 0
      ? `${[...flaggedLabels].join(", ")} leads on raw efficiency but shows zero or negative measured lift — the savings may reflect a ceiling effect (no observable difference from baseline), not genuine efficiency.`
      : null;

  return { lift, time, tokens, cost, caution };
}

/** Per-eval × combo lift grid: one row per runbook eval (in `evals[]`
 * order), one cell per combo. `evalNames` is the runbook's own eval-name
 * list (not inferred from any one combo's `evals[]`, so an all-missing-
 * benchmark workspace still renders a full row set). A cell is `available:
 * false` when that combo has no usable delta for that eval (missing
 * benchmark, or the eval wasn't run there); `warn: true` on zero or
 * negative lift — the ceiling-effect signal the design doc calls out as
 * "bad news must be prominent". */
export function computePerEvalGrid(evalNames: string[], combos: ComboDetail[]): PerEvalGridRow[] {
  return evalNames.map((name, i) => ({
    evalIndex: i,
    evalName: name,
    cells: combos.map((c) => {
      const ev = c.evals[i];
      if (!ev || ev.deltaPp === null) {
        return { comboId: c.id, deltaPp: null, warn: false, available: false };
      }
      return { comboId: c.id, deltaPp: ev.deltaPp, warn: ev.deltaPp <= 0, available: true };
    }),
  }));
}

/** Runbook verdict = pass only if EVERY combo's `review.json` verdict is
 * pass; a missing review (no `review.json` at all) or any combo's own
 * "inconclusive" verdict makes the WHOLE runbook verdict inconclusive
 * (design doc's Layer-1 requirement, verbatim). Zero combos is also
 * inconclusive — there is nothing to have passed. */
export function computeRunbookVerdict(combos: ComboDetail[]): { verdict: "pass" | "fail" | "inconclusive"; label: string } {
  if (combos.length === 0) {
    return { verdict: "inconclusive", label: "inconclusive — no matrix combos found" };
  }
  const unusable = combos.filter((c) => c.verdict === null || c.verdict === "inconclusive").length;
  if (unusable > 0) {
    return {
      verdict: "inconclusive",
      label: `inconclusive — ${unusable}/${combos.length} combo(s) lack a usable review.json verdict`,
    };
  }
  const passCount = combos.filter((c) => c.verdict === "pass").length;
  const allPass = passCount === combos.length;
  return {
    verdict: allPass ? "pass" : "fail",
    label: allPass ? `pass — ${passCount}/${combos.length} combos` : `fail — ${passCount}/${combos.length} combos pass`,
  };
}

// ---------------------------------------------------------------------------
// HTML fragment renderers (private — renderReportHtml is the only exported
// entry point that produces markup)

function renderVerdictStatus(verdict: "pass" | "fail" | "inconclusive" | null): string {
  if (verdict === "pass") return "✅ pass";
  if (verdict === "fail") return "❌ fail";
  if (verdict === "inconclusive") return "❔ inconclusive";
  return "— no review.json";
}

function renderHighlightTile(emoji: string, label: string, entry: HighlightEntry | null, detailPrefix: string): string {
  if (!entry) {
    return `<div class="tile"><div class="label">${emoji} ${escapeHtml(label)}</div><div class="value">—</div><div class="detail">no data available</div></div>`;
  }
  const domId = slugForDom(entry.comboId);
  const prefix = detailPrefix ? `${escapeHtml(detailPrefix)} ` : "";
  return `<div class="tile">
        <div class="label">${emoji} ${escapeHtml(label)}</div>
        <div class="value">${escapeHtml(entry.valueLabel)}</div>
        <div class="detail">${prefix}<button type="button" class="combo-link" data-goto="${escapeHtml(domId)}" onclick="reportGoto(this)">${escapeHtml(entry.comboLabel)}</button></div>
      </div>`;
}

function renderHighlightTiles(h: Highlights): string {
  const tiles = [
    renderHighlightTile("🏆", "Best lift", h.lift, ""),
    renderHighlightTile("⚡", "Lowest mean time", h.time, "per run ·"),
    renderHighlightTile("🪙", "Fewest tokens", h.tokens, "in+out per run (in incl. cache) ·"),
    renderHighlightTile("💲", "Lowest cost", h.cost, "per run ·"),
  ].join("\n      ");
  const caution = h.caution ? `\n    <div class="summary-note">⚠️ ${escapeHtml(h.caution)}</div>` : "";
  return `<div class="highlight-row">
      ${tiles}
    </div>${caution}`;
}

function renderComboTable(data: ReportData): string {
  const rows = data.combos
    .map((c) => {
      const marks = [
        data.highlights.lift?.comboId === c.id ? "🏆" : "",
        data.highlights.time?.comboId === c.id ? "⚡" : "",
        data.highlights.tokens?.comboId === c.id ? "🪙" : "",
        data.highlights.cost?.comboId === c.id ? "💲" : "",
      ].join("");
      const domId = slugForDom(c.id);
      const deltaClass = c.deltaPassPp === null ? "" : c.deltaPassPp > 0 ? "delta-good" : "delta-warn";
      const timeCell = c.agg ? fmtSeconds(c.agg.meanTimeSeconds) : "—";
      const tokCell = c.agg ? `${fmtInt(c.agg.meanTokensIn)} / ${fmtInt(c.agg.meanTokensOut)}` : "—";
      const costCell = c.agg ? fmtCost(c.agg.meanCostUsd) : "—";
      let html = `<tr class="combo-row" data-goto="${escapeHtml(domId)}" onclick="reportGoto(this)">
          <td><span class="mono">${escapeHtml(c.label)}</span> <span class="best-mark">${marks}</span></td>
          <td class="status-cell">${renderVerdictStatus(c.verdict)}</td>
          <td class="num">${escapeHtml(c.withPassDisplay)}</td>
          <td class="num">${escapeHtml(c.basePassDisplay)}</td>
          <td class="num ${deltaClass}">${fmtSignedPp(c.deltaPassPp)}</td>
          <td class="num">${timeCell}</td>
          <td class="num">${tokCell}</td>
          <td class="num">${costCell}</td>
          <td><button type="button" class="goto-btn" data-goto="${escapeHtml(domId)}" onclick="event.stopPropagation(); reportGoto(this)">Report →</button></td>
        </tr>`;
      if (c.missingBenchmark) {
        html += `\n        <tr><td colspan="9" class="row-note">↳ benchmark.json missing for this combo</td></tr>`;
      } else if (c.verdictNote) {
        html += `\n        <tr><td colspan="9" class="row-note">↳ ${escapeHtml(c.verdictNote)}</td></tr>`;
      }
      return html;
    })
    .join("\n      ");

  return `<section>
    <div class="sec-head"><h2>Per-combo results</h2><span class="src-ref">matrix[] · benchmark.json + review.json</span></div>
    <div class="card" style="overflow-x:auto">
      <table class="matrix-table">
        <thead><tr><th>Combo (cli · model · effort)</th><th>Verdict</th><th class="num">Primary pass</th><th class="num">Baseline pass</th><th class="num">Lift</th><th class="num">Time/run</th><th class="num">Tok in/out</th><th class="num">Cost/run</th><th></th></tr></thead>
        <tbody>
      ${rows}
        </tbody>
      </table>
    </div>
  </section>`;
}

function renderPerEvalGrid(data: ReportData): string {
  if (data.combos.length === 0 || data.perEvalGrid.length === 0) return "";
  const headerCells = data.combos.map((c) => `<th class="num">${escapeHtml(c.label)}</th>`).join("");
  const rows = data.perEvalGrid
    .map((row) => {
      const cells = row.cells
        .map((cell) => {
          if (!cell.available) return `<td class="num">—</td>`;
          const cls = cell.warn ? "delta-warn" : "delta-good";
          const glyph = cell.warn ? "⚠️" : "✅";
          return `<td class="num ${cls}">${fmtSignedPp(cell.deltaPp)} ${glyph}</td>`;
        })
        .join("");
      return `<tr><td><span class="mono">evals[${row.evalIndex}]</span> ${escapeHtml(row.evalName)}</td>${cells}</tr>`;
    })
    .join("\n        ");

  return `<section>
    <div class="sec-head"><h2>Per-eval lift × combo</h2><span class="src-ref">evals[] × matrix[]</span></div>
    <div class="card" style="overflow-x:auto">
      <table>
        <thead><tr><th>Eval</th>${headerCells}</tr></thead>
        <tbody>
        ${rows}
        </tbody>
      </table>
    </div>
    <div class="summary-note">A ⚠️ marks zero or negative lift for that eval on that combo — both configurations landed at the same pass rate (a ceiling effect), so the eval isn't discriminating skill from baseline there.</div>
  </section>`;
}

function renderTriggerSection(trigger: TriggerSectionData): string {
  if (!trigger.present) {
    return `<section>
    <div class="sec-head"><h2>Trigger evals</h2><span class="src-ref">trigger_evals[]</span></div>
    <div class="summary-note muted">Tier 1 results not recorded — no trigger_results.json found for this run.</div>
  </section>`;
  }
  const invocation = trigger.invocationLabel ? `Measured with ${escapeHtml(trigger.invocationLabel)}. ` : "";
  const rows = trigger.rows
    .map((r) => {
      const statusText = r.status === "expected" ? "✅ as expected" : r.status === "flaky" ? "⚠️ flaky" : "❌ wrong";
      const errNote = r.errorNote ? ` · ${escapeHtml(r.errorNote)}` : "";
      return `<tr>
          <td>${escapeHtml(r.query)}</td>
          <td class="status-cell">${r.shouldTrigger ? "Yes" : "No"}</td>
          <td><span class="exp-runs">${r.glyphs}</span><span class="exp-agg">${escapeHtml(r.countLabel)}${errNote}</span></td>
          <td class="status-cell">${statusText}</td>
        </tr>`;
    })
    .join("\n        ");

  return `<section>
    <div class="sec-head"><h2>Trigger evals</h2><span class="src-ref">trigger_evals[]</span></div>
    <div class="trigger-summary">${invocation}${trigger.totalCorrect}/${trigger.totalRuns} runs matched expectation.</div>
    <div class="card" style="overflow-x:auto">
      <table>
        <thead><tr><th style="width:52%">Query</th><th>Should trigger</th><th>Observed</th><th>Status</th></tr></thead>
        <tbody>
        ${rows}
        </tbody>
      </table>
    </div>
  </section>`;
}

function renderSummaryView(data: ReportData): string {
  return `<div id="view-summary" data-view="summary">
    <section>
      <div class="sec-head"><h2>Matrix summary</h2><span class="src-ref">matrix[] · matrix-report</span></div>
      ${renderHighlightTiles(data.highlights)}
    </section>
    ${renderComboTable(data)}
    ${renderPerEvalGrid(data)}
    ${renderTriggerSection(data.trigger)}
  </div>`;
}

function renderComboBar(combo: ComboDetail): string {
  const chipCls = combo.verdict === "pass" ? "chip-pass" : combo.verdict === "fail" ? "chip-fail" : "chip-neutral";
  const gatesHtml =
    combo.gates.length > 0
      ? combo.gates
          .map((g) => `<span class="mono">${escapeHtml(g.name)}</span> ${escapeHtml(g.observed)} ${g.passed ? "✅" : "❌"}`)
          .join("<br>")
      : `<span class="muted">no review.json recorded</span>`;
  const totals = combo.agg
    ? `This combo: <b>${combo.agg.runCount}</b> behavioral run(s) · mean per run <b>${fmtSeconds(combo.agg.meanTimeSeconds)}</b> · tokens <b>${fmtInt(combo.agg.meanTokensIn)} in / ${fmtInt(combo.agg.meanTokensOut)} out</b> · <b>${fmtCost(combo.agg.meanCostUsd)}</b>`
    : `No run data recorded for this combo.`;

  return `<section>
    <div class="sec-head"><h2>Combo report</h2><span class="src-ref">matrix entry → ${escapeHtml(combo.id)}</span></div>
    <div class="card">
      <div class="combo-bar">
        <span class="combo-name">${escapeHtml(combo.label)}</span>
        <span class="chip ${chipCls}">${renderVerdictStatus(combo.verdict)}</span>
        ${combo.reviewerError ? `<span class="chip chip-warn">reviewer error</span>` : ""}
      </div>
      <div class="setup-grid">
        <div class="setup-cell"><div class="setup-label">Configurations</div>
          <div class="setup-value"><b style="color:var(--accent)">${escapeHtml(prettyConfigName(combo.withLabel))}</b> vs <b style="color:var(--text-muted)">${escapeHtml(prettyConfigName(combo.baseLabel))}</b> (baseline) — same prompt/sandbox; skill value is the delta between them</div></div>
        <div class="setup-cell"><div class="setup-label">Gates <span class="src-ref">review.json</span></div>
          <div class="setup-value">${gatesHtml}</div></div>
      </div>
      <div class="totals-line">${totals}</div>
    </div>
  </section>`;
}

function renderMetricsTable(ev: EvalDetail, combo: ComboDetail): string {
  const primaryLabel = `${prettyConfigName(combo.withLabel)} (n=${ev.primaryMetrics.passRate.n})`;
  const baselineLabel = `${prettyConfigName(combo.baseLabel)} (n=${ev.baselineMetrics.passRate.n})`;
  function row(label: string, p: MeanSd, b: MeanSd, numFmt: (n: number) => string, unit: string): string {
    return `<tr><td>${label}</td><td class="num">${fmtMeanSd(p, numFmt, unit)}</td><td class="num">${fmtMeanSd(b, numFmt, unit)}</td></tr>`;
  }
  return `<div class="block" style="overflow-x:auto">
      <div class="block-label">Results — mean ± sd over runs</div>
      <table>
        <thead><tr><th>Metric</th><th class="num">${escapeHtml(primaryLabel)}</th><th class="num">${escapeHtml(baselineLabel)}</th></tr></thead>
        <tbody>
          ${row("Pass rate", ev.primaryMetrics.passRate, ev.baselineMetrics.passRate, (n) => String(Math.round(n * 100)), "%")}
          ${row("Time", ev.primaryMetrics.time, ev.baselineMetrics.time, (n) => n.toFixed(1), " s")}
          ${row("Tokens in (incl. cache)", ev.primaryMetrics.tokensIn, ev.baselineMetrics.tokensIn, (n) => fmtInt(n), "")}
          ${row("Tokens out", ev.primaryMetrics.tokensOut, ev.baselineMetrics.tokensOut, (n) => fmtInt(n), "")}
          ${row("Cost", ev.primaryMetrics.cost, ev.baselineMetrics.cost, (n) => `$${n.toFixed(4)}`, "")}
        </tbody>
      </table>
      ${ev.warn ? `<p class="warn-note">⚠️ Both configurations landed at the same pass rate here — this eval isn't discriminating skill from baseline on this combo.</p>` : ""}
    </div>`;
}

function renderComparison(points: ComparisonPoint[] | null): string {
  if (points === null) {
    return `<div class="semdiff"><div class="sd-label">vs expected output</div><div class="muted" style="font-size:0.8rem">not compared</div></div>`;
  }
  if (points.length === 0) {
    return `<div class="semdiff"><div class="sd-label">vs expected output</div><div class="muted" style="font-size:0.8rem">no comparison points recorded</div></div>`;
  }
  const items = points
    .map((p) => {
      const cls = p.status === "matched" ? "sd-match" : p.status === "partial" ? "sd-partial" : "sd-miss";
      return `<li><span class="sd-dot ${cls}"></span>${escapeHtml(p.note)}</li>`;
    })
    .join("");
  return `<div class="semdiff"><div class="sd-label">vs expected output</div><ul>${items}</ul></div>`;
}

function renderRunPanel(side: RunSideDetail | null): string {
  if (!side) {
    return `<div class="run-panel"><pre class="muted">no run recorded</pre></div>`;
  }
  const metaParts = [
    side.timeSeconds !== null ? `${side.timeSeconds.toFixed(1)}s` : "time n/a",
    `in ${fmtInt(side.tokensIn)}`,
    `out ${fmtInt(side.tokensOut)}`,
    side.costUsd !== null ? fmtCost(side.costUsd) : "cost n/a",
  ];
  return `<div class="run-panel">
            <pre>${escapeHtml(side.text || "(empty output)")}</pre>
            <div class="run-meta">${metaParts.map((m) => `<span>${escapeHtml(m)}</span>`).join("")}</div>
            ${renderComparison(side.comparisonPoints)}
          </div>`;
}

function renderOutputColumn(runKey: string, side: "primary" | "baseline", combo: ComboDetail, panels: RunPairPanel[]): string {
  const headLabel =
    side === "primary"
      ? `<span style="color:var(--accent)">● ${escapeHtml(prettyConfigName(combo.withLabel))}</span>`
      : `<span style="color:var(--text-muted)">● ${escapeHtml(prettyConfigName(combo.baseLabel))} (baseline)</span>`;
  const firstPanel = panels[0];
  const firstSide = firstPanel ? (side === "primary" ? firstPanel.primary : firstPanel.baseline) : null;
  const tag = firstSide ? firstSide.sourceLabel : "—";
  const panelsHtml = panels.map((p) => renderRunPanel(side === "primary" ? p.primary : p.baseline)).join("\n          ");
  return `<div class="out-col">
        <div class="out-col-head">${headLabel}<span class="run-tag">${escapeHtml(tag)}</span></div>
        <div class="run-viewport"><div class="run-track" data-run-key="${escapeHtml(runKey)}">
          ${panelsHtml}
        </div></div>
      </div>`;
}

function renderOutputsBlock(combo: ComboDetail, ev: EvalDetail): string {
  if (ev.runPairs.length === 0) {
    return `<div class="block"><div class="block-label" style="margin:0">Outputs</div><p class="muted">No runs recorded for this eval on this combo.</p></div>`;
  }
  const runKey = `${slugForDom(combo.id)}--${ev.index}`;
  const dots = ev.runPairs
    .map((_, i) => `<button type="button" class="run-dot${i === 0 ? " active" : ""}" onclick="reportRunGoto(this,${i})"></button>`)
    .join("");
  return `<div class="block">
      <div class="outputs-toolbar">
        <div class="block-label" style="margin:0">Outputs — paired runs</div>
        <div class="run-nav" data-run-key="${escapeHtml(runKey)}">
          <button type="button" data-run-prev onclick="reportRunStep(this,-1)" disabled>◀</button>
          <span class="run-label">Run 1 of ${ev.runPairs.length}</span>
          <button type="button" data-run-next onclick="reportRunStep(this,1)"${ev.runPairs.length <= 1 ? " disabled" : ""}>▶</button>
          <div class="run-dots">${dots}</div>
        </div>
      </div>
      <div class="outputs-grid">
        ${renderOutputColumn(runKey, "primary", combo, ev.runPairs)}
        ${renderOutputColumn(runKey, "baseline", combo, ev.runPairs)}
      </div>
    </div>`;
}

function runsGlyphs(runs: (boolean | null)[]): string {
  return runs.map((v) => (v === null ? "·" : v ? "✅" : "❌")).join("");
}

function runsAgg(runs: (boolean | null)[]): string {
  const known = runs.filter((v): v is boolean => v !== null);
  const passed = known.filter(Boolean).length;
  return `${passed}/${known.length}`;
}

function renderExpectationsTable(ev: EvalDetail): string {
  if (ev.expectationRows.length === 0) {
    return `<div class="block"><p class="muted">No expectations recorded for this eval.</p></div>`;
  }
  const rows = ev.expectationRows
    .map(
      (row) => `<tr>
          <td>${escapeHtml(row.text)}</td>
          <td><span class="exp-runs">${runsGlyphs(row.primaryRuns)}</span><span class="exp-agg">${runsAgg(row.primaryRuns)}</span></td>
          <td><span class="exp-runs">${runsGlyphs(row.baselineRuns)}</span><span class="exp-agg">${runsAgg(row.baselineRuns)}</span></td>
        </tr>`,
    )
    .join("\n        ");
  return `<div class="block" style="overflow-x:auto">
      <div class="block-label">Expectations — per run <span class="src-ref">evals[${ev.index}].expectations</span></div>
      <table class="exp-table">
        <thead><tr><th>Expectation</th><th>Primary</th><th>Baseline</th></tr></thead>
        <tbody>
        ${rows}
        </tbody>
      </table>
    </div>`;
}

function renderEvalCard(combo: ComboDetail, ev: EvalDetail): string {
  const liftChip =
    ev.deltaPp === null
      ? `<span class="chip chip-neutral">lift n/a</span>`
      : ev.warn
        ? `<span class="chip chip-warn">⚠️ zero lift</span>`
        : `<span class="chip chip-pass">lift ${fmtSignedPp(ev.deltaPp)}</span>`;
  return `<div class="eval-card">
      <div class="eval-head">
        <span class="eval-id">evals[${ev.index}]</span>
        <span class="eval-name">${escapeHtml(ev.name)}</span>
        <span class="chip chip-neutral">${escapeHtml(ev.type)}</span>
        ${liftChip}
      </div>
      <div class="block">
        <div class="block-label">Prompt <span class="src-ref">evals[${ev.index}].prompt</span></div>
        <div class="prompt-text">${escapeHtml(ev.prompt)}</div>
      </div>
      <div class="block">
        <div class="block-label">Expected output <span class="src-ref">evals[${ev.index}].expected_output</span></div>
        <div class="expected-text">${escapeHtml(ev.expectedOutput)}</div>
      </div>
      ${renderMetricsTable(ev, combo)}
      ${renderOutputsBlock(combo, ev)}
      ${renderExpectationsTable(ev)}
    </div>`;
}

function severityClass(priority: string): string {
  const p = priority.toLowerCase();
  if (p === "high") return "severity-high";
  if (p === "medium") return "severity-medium";
  return "severity-low";
}

function renderSuggestionCard(s: SuggestionDisplay): string {
  return `<div class="suggestion-card">
        <div class="suggestion-head">
          <span class="chip ${severityClass(s.priority)}">${t(s.priority || null)}</span>
          <span class="suggestion-scope">scope: ${t(s.scope || null)}</span>
        </div>
        <div class="suggestion-text">${escapeHtml(s.suggestion)}</div>
        <div class="suggestion-fields">
          <div><b>Evidence</b>${escapeHtml(s.evidence)}</div>
          <div><b>Expected impact</b>${escapeHtml(s.expectedImpact)}</div>
          <div><b>Validation</b>${escapeHtml(s.validation)}</div>
        </div>
      </div>`;
}

function renderReviewCard(combo: ComboDetail): string {
  if (combo.assessment === null && combo.suggestions.length === 0 && combo.gates.length === 0) {
    return `<section>
    <div class="sec-head"><h2>Review</h2><span class="src-ref">review.json</span></div>
    <div class="card" style="padding:1rem 1.25rem"><p class="muted">No review.json recorded for this combo.</p></div>
  </section>`;
  }
  const chipCls = combo.verdict === "pass" ? "chip-pass" : combo.verdict === "fail" ? "chip-fail" : "chip-neutral";
  const suggestions =
    combo.suggestions.length > 0 ? combo.suggestions.map(renderSuggestionCard).join("\n      ") : `<p class="muted">No suggestions recorded.</p>`;
  const errorNote = combo.reviewerError ? `<p class="reviewer-error">Reviewer error: ${escapeHtml(combo.reviewerError)}</p>` : "";
  return `<section>
    <div class="sec-head"><h2>Review</h2><span class="src-ref">review.json</span></div>
    <div class="card" style="padding:1.1rem 1.25rem">
      <div style="display:flex; align-items:center; gap:0.75rem; margin-bottom:0.75rem">
        <span class="chip ${chipCls}">${renderVerdictStatus(combo.verdict)}</span>
      </div>
      <div class="assessment-text">${escapeHtml(combo.assessment ?? "")}</div>
      ${errorNote}
      <div style="margin-top:1rem">
      ${suggestions}
      </div>
    </div>
  </section>`;
}

function renderComboDetailView(combo: ComboDetail): string {
  const domId = slugForDom(combo.id);
  const evalsSection = combo.missingBenchmark
    ? `<section>
    <div class="sec-head"><h2>Behavioral evals</h2><span class="src-ref">evals[]</span></div>
    <div class="card" style="padding:1rem 1.25rem"><p class="muted">benchmark.json missing for this combo — no run detail available.</p></div>
  </section>`
    : `<section>
    <div class="sec-head"><h2>Behavioral evals</h2><span class="src-ref">evals[]</span></div>
    ${combo.evals.map((ev) => renderEvalCard(combo, ev)).join("\n    ")}
  </section>`;

  return `<div id="detail-${escapeHtml(domId)}" class="detail-view" data-view="${escapeHtml(domId)}" style="display:none">
  ${renderComboBar(combo)}
  ${evalsSection}
  ${renderReviewCard(combo)}
  </div>`;
}

function renderHeader(data: ReportData): string {
  const combosLabel = `${data.combos.length} matrix combo${data.combos.length === 1 ? "" : "s"}`;
  const sub = [t(data.runbookId), t(data.workspaceBaseLabel), data.dateLabel ? t(data.dateLabel) : "date not recorded", t(data.runbookPath), combosLabel].join(
    " · ",
  );
  const options = [`<option value="summary">Summary — cross-combo comparison</option>`]
    .concat(data.combos.map((c) => `<option value="${escapeHtml(slugForDom(c.id))}">${escapeHtml(c.label)}</option>`))
    .join("");
  const verdictClass =
    data.verdict === "pass" ? "verdict-pass" : data.verdict === "fail" ? "verdict-fail" : "verdict-inconclusive";
  const verdictGlyph = data.verdict === "pass" ? "✅" : data.verdict === "fail" ? "❌" : "❔";

  return `<div class="report-header">
    <div class="inner">
      <div>
        <h1>Runbook Report: ${escapeHtml(data.skillName || data.runbookId || "(unnamed skill)")}</h1>
        <div class="sub">${sub}</div>
      </div>
      <div class="header-right">
        <select class="view-select" id="view-select" onchange="reportShowView(this.value)">${options}</select>
        <div class="verdict-chip ${verdictClass}">${verdictGlyph} ${escapeHtml(data.verdictLabel)}</div>
      </div>
    </div>
  </div>`;
}

// ---------------------------------------------------------------------------
// static <style>/<script> blocks — plain text, no interpolation. The
// embedded <script> deliberately uses single-quoted string concatenation
// (never a backtick template literal) so nothing here collides with the
// OUTER template literal `renderReportHtml` builds this whole document from.

const STYLE_BLOCK = `
  :root {
    --bg: #faf9f5;
    --surface: #ffffff;
    --border: #e8e6dc;
    --text: #141413;
    --text-secondary: #5e5d59;
    --text-muted: #8a887f;
    --accent: #d97757;
    --green: #5f7a44;
    --green-bg: #eef2e8;
    --amber: #a06b1f;
    --amber-bg: #faf3e3;
    --red: #b0403a;
    --red-bg: #fceaea;
    --header-bg: #141413;
    --header-text: #faf9f5;
    --mono: 'SF Mono', SFMono-Regular, Consolas, Menlo, monospace;
    --sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
    --serif: Georgia, 'Times New Roman', serif;
    --radius: 6px;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html { background: var(--bg); }
  body { font-family: var(--serif); background: var(--bg); color: var(--text); line-height: 1.55; }
  .page { max-width: 1120px; margin: 0 auto; padding: 0 1.5rem 4rem; }

  .report-header { background: var(--header-bg); color: var(--header-text); padding: 1.3rem 2rem; }
  .report-header .inner { max-width: 1120px; margin: 0 auto; display: flex; justify-content: space-between; align-items: center; gap: 1rem; flex-wrap: wrap; }
  .report-header h1 { font-family: var(--sans); font-size: 1.25rem; font-weight: 600; }
  .report-header .sub { font-size: 0.82rem; opacity: 0.75; margin-top: 0.3rem; font-family: var(--sans); }
  .header-right { display: flex; align-items: center; gap: 0.9rem; flex-wrap: wrap; }
  .view-select {
    font-family: var(--sans); font-size: 0.85rem; padding: 0.45rem 0.8rem;
    border-radius: var(--radius); border: 1px solid rgba(250,249,245,0.35);
    background: #26251f; color: var(--header-text); cursor: pointer; max-width: 320px;
  }
  .verdict-chip { font-family: var(--sans); font-weight: 600; font-size: 0.92rem; padding: 0.4rem 1rem; border-radius: 9999px; white-space: nowrap; }
  .verdict-pass { background: var(--green-bg); color: var(--green); }
  .verdict-fail { background: var(--red-bg); color: var(--red); }
  .verdict-inconclusive { background: #ecebe4; color: var(--text-secondary); }

  section { margin-top: 2rem; }
  .sec-head { display: flex; align-items: baseline; gap: 0.75rem; margin-bottom: 0.75rem; flex-wrap: wrap; }
  .sec-head h2 { font-family: var(--sans); font-size: 1.05rem; font-weight: 600; }
  .src-ref { font-family: var(--mono); font-size: 0.72rem; color: var(--text-muted); background: var(--surface); border: 1px solid var(--border); border-radius: 4px; padding: 0.1rem 0.45rem; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }

  table { border-collapse: collapse; width: 100%; font-size: 0.85rem; background: var(--surface); }
  th { font-family: var(--sans); font-size: 0.72rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; text-align: left; color: var(--text-muted); background: var(--bg); border-bottom: 1px solid var(--border); padding: 0.55rem 0.9rem; }
  td { padding: 0.55rem 0.9rem; border-bottom: 1px solid var(--border); vertical-align: top; }
  tr:last-child td { border-bottom: none; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .status-cell { font-family: var(--sans); font-size: 0.82rem; white-space: nowrap; }
  .delta-good { color: var(--green); font-weight: 600; }
  .delta-warn { color: var(--amber); font-weight: 600; }
  .delta-bad { color: var(--red); font-weight: 600; }
  .row-note { color: var(--text-secondary); font-size: 0.8rem; font-family: var(--sans); border-top: none; padding-top: 0; }
  .mono { font-family: var(--mono); font-size: 0.85em; }
  .muted { color: var(--text-muted); font-style: italic; }

  .highlight-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 1rem; }
  .tile { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 1rem 1.25rem; }
  .tile .label { font-family: var(--sans); font-size: 0.74rem; color: var(--text-muted); margin-bottom: 0.35rem; }
  .tile .value { font-family: var(--sans); font-weight: 600; font-size: 1.35rem; }
  .tile .detail { font-family: var(--sans); font-size: 0.76rem; margin-top: 0.25rem; color: var(--text-secondary); }
  button.combo-link { background: none; border: none; padding: 0; font: inherit; color: var(--accent); cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
  .matrix-table tr.combo-row { cursor: pointer; }
  .matrix-table tr.combo-row:hover td { background: var(--bg); }
  .goto-btn { font-family: var(--sans); font-size: 0.75rem; color: var(--accent); border: 1px solid var(--border); background: var(--surface); border-radius: 4px; padding: 0.2rem 0.6rem; cursor: pointer; white-space: nowrap; }
  .goto-btn:hover { border-color: var(--accent); }
  .best-mark { font-size: 0.8rem; }
  .summary-note { font-size: 0.82rem; color: var(--text-secondary); font-family: var(--sans); margin-top: 0.6rem; }

  .combo-bar { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; padding: 0.9rem 1.25rem; }
  .combo-bar .combo-name { font-family: var(--mono); font-size: 0.9rem; font-weight: 600; }
  .chip { font-family: var(--sans); font-size: 0.72rem; font-weight: 600; padding: 0.18rem 0.6rem; border-radius: 9999px; }
  .chip-pass { background: var(--green-bg); color: var(--green); }
  .chip-fail { background: var(--red-bg); color: var(--red); }
  .chip-warn { background: var(--amber-bg); color: var(--amber); }
  .chip-neutral { background: #ecebe4; color: var(--text-secondary); }
  .severity-high { background: var(--red-bg); color: var(--red); }
  .severity-medium { background: var(--amber-bg); color: var(--amber); }
  .severity-low { background: #ecebe4; color: var(--text-secondary); }

  .setup-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); }
  .setup-cell { padding: 0.9rem 1.25rem; border-top: 1px solid var(--border); }
  .setup-cell:not(:first-child) { border-left: 1px solid var(--border); }
  .setup-label { font-family: var(--sans); font-size: 0.7rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 0.25rem; }
  .setup-value { font-size: 0.9rem; }
  .totals-line { border-top: 1px solid var(--border); padding: 0.7rem 1.25rem; font-family: var(--sans); font-size: 0.82rem; color: var(--text-secondary); }
  .totals-line b { color: var(--text); font-weight: 600; }

  .eval-card { margin-top: 1.25rem; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); overflow: hidden; }
  .eval-card:first-child { margin-top: 0; }
  .eval-head { padding: 0.8rem 1.25rem; background: var(--bg); border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
  .eval-head .eval-id { font-family: var(--mono); font-size: 0.78rem; color: var(--text-muted); }
  .eval-head .eval-name { font-family: var(--sans); font-weight: 600; font-size: 0.98rem; }
  .block { padding: 1rem 1.25rem; border-bottom: 1px solid var(--border); }
  .block:last-child { border-bottom: none; }
  .block-label { font-family: var(--sans); font-size: 0.7rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); margin-bottom: 0.4rem; display: flex; align-items: baseline; gap: 0.6rem; flex-wrap: wrap; }
  .prompt-text { font-size: 0.9rem; white-space: pre-wrap; }
  .expected-text { font-size: 0.9rem; white-space: pre-wrap; background: var(--bg); border: 1px dashed var(--border); border-radius: 4px; padding: 0.7rem 0.9rem; }
  .warn-note { font-size: 0.82rem; color: var(--amber); font-family: var(--sans); margin-top: 0.6rem; }

  .outputs-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: 0.75rem; flex-wrap: wrap; }
  .run-nav { display: flex; align-items: center; gap: 0.6rem; font-family: var(--sans); font-size: 0.82rem; }
  .run-nav button { font-family: var(--sans); border: 1px solid var(--border); background: var(--surface); border-radius: 4px; padding: 0.25rem 0.7rem; cursor: pointer; font-size: 0.85rem; }
  .run-nav button:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
  .run-nav button:disabled { opacity: 0.35; cursor: default; }
  .run-dots { display: flex; gap: 0.35rem; }
  button.run-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--border); cursor: pointer; border: none; padding: 0; }
  .run-dot.active { background: var(--accent); }
  .outputs-grid { display: grid; grid-template-columns: 1fr; gap: 1rem; }
  @media (min-width: 880px) { .outputs-grid { grid-template-columns: 1fr 1fr; } }
  .out-col { border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; background: var(--surface); }
  .out-col-head { padding: 0.5rem 0.85rem; font-family: var(--sans); font-size: 0.8rem; font-weight: 600; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; background: var(--bg); gap: 0.5rem; }
  .out-col-head .run-tag { font-family: var(--mono); font-size: 0.72rem; color: var(--text-muted); font-weight: 400; }
  .run-viewport { overflow: hidden; }
  .run-track { display: flex; transition: transform 0.28s ease; }
  .run-panel { flex: 0 0 100%; max-width: 100%; }
  .run-panel pre { font-family: var(--mono); font-size: 0.78rem; line-height: 1.5; white-space: pre-wrap; word-break: break-word; padding: 0.85rem; max-height: 320px; overflow-y: auto; }
  .run-meta { border-top: 1px solid var(--border); background: var(--bg); padding: 0.45rem 0.85rem; font-family: var(--sans); font-size: 0.74rem; color: var(--text-secondary); display: flex; gap: 1.1rem; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
  .semdiff { border-top: 1px solid var(--border); padding: 0.6rem 0.85rem; }
  .semdiff .sd-label { font-family: var(--sans); font-size: 0.68rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-muted); margin-bottom: 0.3rem; }
  .semdiff ul { list-style: none; }
  .semdiff li { font-size: 0.8rem; padding: 0.12rem 0; display: flex; gap: 0.5rem; align-items: baseline; }
  .sd-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; position: relative; top: 1px; }
  .sd-match { background: var(--green); }
  .sd-partial { background: var(--amber); }
  .sd-miss { background: var(--red); }

  .exp-table td:first-child { width: 52%; font-size: 0.85rem; }
  .exp-runs { font-size: 0.95rem; letter-spacing: 0.1em; white-space: nowrap; }
  .exp-agg { font-family: var(--sans); font-size: 0.75rem; color: var(--text-secondary); margin-left: 0.4rem; }

  .trigger-summary { font-family: var(--sans); font-size: 0.85rem; margin-bottom: 0.75rem; color: var(--text-secondary); }

  .suggestion-card { border: 1px solid var(--border); border-radius: var(--radius); padding: 0.85rem 1rem; margin-top: 0.75rem; }
  .suggestion-card:first-child { margin-top: 0; }
  .suggestion-head { display: flex; align-items: center; gap: 0.6rem; margin-bottom: 0.5rem; flex-wrap: wrap; }
  .suggestion-scope { font-family: var(--mono); font-size: 0.72rem; color: var(--text-muted); }
  .suggestion-text { font-size: 0.88rem; margin-bottom: 0.5rem; }
  .suggestion-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.6rem; font-size: 0.8rem; color: var(--text-secondary); }
  .suggestion-fields b { color: var(--text); font-weight: 600; display: block; font-family: var(--sans); font-size: 0.68rem; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 0.15rem; }
  .assessment-text { font-size: 0.9rem; white-space: pre-wrap; }
  .reviewer-error { color: var(--red); font-size: 0.82rem; font-family: var(--sans); margin-top: 0.5rem; }
`;

const SCRIPT_BLOCK = `
function reportShowView(target) {
  var views = document.querySelectorAll('[data-view]');
  for (var i = 0; i < views.length; i++) {
    views[i].style.display = (views[i].getAttribute('data-view') === target) ? '' : 'none';
  }
  window.scrollTo(0, 0);
}
function reportGoto(el) {
  var target = el.getAttribute('data-goto');
  var select = document.getElementById('view-select');
  if (select) select.value = target;
  reportShowView(target);
}
var reportRunState = {};
function reportRunApply(key) {
  var tracks = document.querySelectorAll('.run-track[data-run-key="' + key + '"]');
  var count = 0;
  for (var i = 0; i < tracks.length; i++) {
    var panels = tracks[i].querySelectorAll('.run-panel');
    if (panels.length > count) count = panels.length;
  }
  var idx = reportRunState[key] || 0;
  if (idx < 0) idx = 0;
  if (count > 0 && idx > count - 1) idx = count - 1;
  reportRunState[key] = idx;
  for (var j = 0; j < tracks.length; j++) {
    tracks[j].style.transform = 'translateX(-' + (idx * 100) + '%)';
  }
  var navs = document.querySelectorAll('.run-nav[data-run-key="' + key + '"]');
  for (var k = 0; k < navs.length; k++) {
    var nav = navs[k];
    var label = nav.querySelector('.run-label');
    if (label) label.textContent = 'Run ' + (idx + 1) + ' of ' + count;
    var prevBtn = nav.querySelector('[data-run-prev]');
    var nextBtn = nav.querySelector('[data-run-next]');
    if (prevBtn) prevBtn.disabled = (idx === 0);
    if (nextBtn) nextBtn.disabled = (idx >= count - 1);
    var dots = nav.querySelectorAll('.run-dot');
    for (var d = 0; d < dots.length; d++) {
      if (d === idx) { dots[d].classList.add('active'); } else { dots[d].classList.remove('active'); }
    }
  }
}
function reportRunStep(el, delta) {
  var nav = el.closest('[data-run-key]');
  if (!nav) return;
  var key = nav.getAttribute('data-run-key');
  var idx = reportRunState[key] || 0;
  reportRunState[key] = idx + delta;
  reportRunApply(key);
}
function reportRunGoto(el, idx) {
  var nav = el.closest('[data-run-key]');
  if (!nav) return;
  var key = nav.getAttribute('data-run-key');
  reportRunState[key] = idx;
  reportRunApply(key);
}
(function () {
  var navs = document.querySelectorAll('.run-nav[data-run-key]');
  for (var i = 0; i < navs.length; i++) {
    reportRunApply(navs[i].getAttribute('data-run-key'));
  }
})();
`;

// ---------------------------------------------------------------------------
// renderReportHtml — the single exported entry point that produces markup

/** Render the full, self-contained `report.html` document for `data`. No
 * CDN, no webfont loads (system font stacks only) — works as a static file
 * in a headless environment. Every combo's detail section is rendered into
 * the document up front (`display:none` until selected); the embedded
 * `<script>` only toggles which `[data-view]` container is visible and
 * drives the paired-run carousel's `translateX`. */
export function renderReportHtml(data: ReportData): string {
  const title = `Runbook Report — ${data.skillName || data.runbookId || "eval-skill"}`;
  const detailViews = data.combos.map((c) => renderComboDetailView(c)).join("\n");

  return `<!doctype html>
<html lang="${escapeHtml(data.lang ?? "en")}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<style>${STYLE_BLOCK}</style>
</head>
<body>
${renderHeader(data)}
<div class="page">
${renderSummaryView(data)}
${detailViews}
</div>
<script>${SCRIPT_BLOCK}</script>
</body>
</html>
`;
}
