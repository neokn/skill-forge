/** Composition root for `run-runbook` (followups spec §9-3). Binds the
 * pipeline's step seams to the SIBLING commands' fully-wired `main`
 * functions -- one implementation per step, shared byte-for-byte with what
 * a human types from SKILL.md § Runbooks, so the orchestrator can never
 * drift from the documented pipeline. Top-level (non-lazy) imports are fine
 * here: running the pipeline needs every step's wiring anyway, and each
 * sibling's `import.meta.main` footer only fires when that file IS the
 * process entry point. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { loadRunbook } from "./utils";
import { main as freezeInputsMain } from "./freeze_inputs";
import { main as runIterationMain } from "./run_iteration";
import { main as gradeResultMain } from "./grade_result";
import { main as aggregateBenchmarkMain } from "./aggregate_benchmark";
import { main as matrixReportMain } from "./matrix_report";
import { main as renderReportMain } from "./render_report";
import type { RunRunbookDeps } from "../core/application/use-cases/run_runbook";
import { createMain } from "../adapters/primary/cli/commands/run_runbook";

export const deps: RunRunbookDeps = {
  fs: nodeFileSystem,
  loadRunbook,
  steps: {
    freezeInputs: (argv) => freezeInputsMain(argv),
    runIteration: (argv) => runIterationMain(argv),
    gradeResult: (argv) => gradeResultMain(argv),
    aggregateBenchmark: (argv) => aggregateBenchmarkMain(argv),
    matrixReport: (argv) => matrixReportMain(argv),
    renderReport: (argv) => renderReportMain(argv),
  },
};

export const main = createMain(deps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
