/** Domain: pure row-type and markdown-rendering logic for
 * `matrix_report.ts`. Ported originally from the relevant half of
 * `matrix_report.py`; the combo-discovery convention below has since
 * moved past that port (see the layout note below).
 *
 * Model x effort matrix report: one markdown row per combo iteration dir.
 * Task M4 (run_iteration.ts's matrix mode) gives each (cli, model, effort)
 * combo its own iteration workspace -- the base directory itself when the
 * combo's slug is empty (a no-matrix run) plus a "<base>/<slug>" CHILD
 * directory per matrix entry (clean-break layout: combo dirs now nest
 * INSIDE the iteration dir -- the old "<base>@<slug>" sibling convention
 * is gone). `core/application/use-cases/matrix_report.ts` discovers every
 * such child directory inside a given base directory and this module
 * renders a single table comparing them side by side, purely for human
 * scanning -- it never blends numbers ACROSS combos (a regression
 * comparison is only valid within the same combo), it just lists each
 * combo's own primary/baseline pass counts, deltas (from
 * aggregate_benchmark.ts's run_summary.delta), and gate verdict (from
 * grade_result.ts's review.json, when present) next to each other. */

import { join } from "node:path";

/** One row's worth of cell values for a combo dir. Fields are camelCase
 * (the TS idiom, matching `eval-cli/src/core/application/use-cases/matrix-report.ts`)
 * -- this row shape is a purely internal intermediate, not a produced
 * artifact, so it isn't schema-locked the way benchmark.json/review.json's
 * own keys are (those are read verbatim: `run_summary`, `executor_model`,
 * `pass_rate`, etc.). `null` means "unknown" and renders as an em dash
 * (Python `None`). */
export interface MatrixRow {
  combo: string;
  missingBenchmark: boolean;
  model: unknown;
  effort: unknown;
  primaryPasses: unknown;
  baselinePasses: unknown;
  deltaPassRate: unknown;
  deltaTimeSeconds: unknown;
  deltaTokens: unknown;
  deltaCostUsd: unknown;
  verdict: unknown;
}

/** `--out`'s default value: "<workspace-base>/matrix.md" -- the iteration
 * dir itself, now that per-iteration artifacts (matrix.md, report.html,
 * trigger_results.json) live INSIDE the iteration dir rather than beside
 * it. Pure path arithmetic -- lives here (not in the primary adapter)
 * because `adapters/primary/**` may not import `node:path` directly
 * (dependency-rule table), while `core/domain/**` may. */
export function defaultOutPath(workspaceBase: string): string {
  return join(workspaceBase, "matrix.md");
}

function cell(value: unknown): string {
  return value === null || value === undefined ? "—" : String(value);
}

/** Port of `generate_markdown`. */
export function generateMarkdown(rows: MatrixRow[]): string {
  const lines = [
    "| combo | model | effort | primary pass (raw) | baseline pass (raw) | " +
      "Δ pass | Δ time (s) | Δ tokens | Δ cost (USD) | verdict |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const row of rows) {
    const cells = [
      row.combo,
      cell(row.model),
      cell(row.effort),
      cell(row.primaryPasses),
      cell(row.baselinePasses),
      cell(row.deltaPassRate),
      cell(row.deltaTimeSeconds),
      cell(row.deltaTokens),
      cell(row.deltaCostUsd),
      cell(row.verdict),
    ];
    lines.push("| " + cells.join(" | ") + " |");
  }
  return lines.join("\n") + "\n";
}
