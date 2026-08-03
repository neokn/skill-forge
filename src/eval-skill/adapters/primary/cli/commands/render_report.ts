/** Primary adapter: `render_report`'s CLI entry point. New command (no
 * Python original to port) — argv parsing, `-h`/`--help`, and the
 * stdout/stderr + exit-code contract, following the house hand-rolled-parser
 * style `matrix_report.ts`'s adapter already established.
 *
 * Usage:
 *   bun run render_report.ts --workspace-base DIR --runbook PATH
 *                             [--out PATH] [--trigger-results PATH]
 *
 * --out defaults to "<DIR>/report.html" (`defaultReportOutPath`, a pure
 * domain helper — this adapter may not import `node:path` directly).
 * --trigger-results defaults to "<DIR>/trigger_results.json" and is used
 * only when that file actually exists — an absent trigger file is not an
 * error, it is the design doc's "Tier 1 results not recorded" fallback.
 *
 * Exit codes: 0 = report written; 1 = the workspace-base dir doesn't exist
 * or no combo directory (itself or a child) has a benchmark.json (nothing
 * to report), or any failure while gathering/rendering (bad runbook,
 * unreadable JSON, ...); 2 = a CLI usage error.
 *
 * The only side effects this command needs — discovering combo dirs,
 * checking for a benchmark.json, gathering the full `ReportData`, and
 * writing the rendered report — live in
 * `core/application/use-cases/render_report.ts`. This adapter may only
 * import `core/**`/`shared/**` (never `composition/render_report.ts`), so it
 * never constructs the real adapter itself: `createMain(deps)` takes the
 * wired `RenderReportUseCase` as an explicit parameter — plain dependency
 * injection, no service-locator/mutable-slot indirection.
 * `composition/render_report.ts` builds the real instance and calls
 * `createMain(...)` once, at wiring time, exporting the result as
 * `main`. `renderReportHtml` itself (pure domain) is called from here,
 * directly, exactly the way `matrix_report.ts`'s adapter calls
 * `generateMarkdown` itself rather than hiding it inside the use-case. */

import { defaultReportOutPath, defaultTriggerResultsPath, renderReportHtml } from "../../../../core/domain/render_report";
import type { RenderReportUseCase } from "../../../../core/application/use-cases/render_report";

const PROG = "render_report.ts";
const USAGE_LINE = `usage: ${PROG} [-h] --workspace-base WORKSPACE_BASE --runbook RUNBOOK [--out OUT] [--trigger-results TRIGGER_RESULTS]`;
const HELP_TEXT = `${USAGE_LINE}

Runbook report: one self-contained report.html per runbook iteration,
cross-referencing every matrix combo's benchmark.json/review.json against
the runbook that defined the run.

options:
  -h, --help            show this help message and exit
  --workspace-base WORKSPACE_BASE
                        base iteration dir, e.g. result/<id>/iteration-1 --
                        counts as a combo itself if it has a benchmark.json,
                        plus every child directory with one (e.g. iteration-
                        1/claude-sonnet-5-low)
  --runbook RUNBOOK     path to the runbook YAML that defined this run
  --out OUT             HTML output path (default: <workspace-
                        base>/report.html)
  --trigger-results TRIGGER_RESULTS
                        Tier 1 trigger results JSON (default: <workspace-
                        base>/trigger_results.json if present; absent is
                        not an error)
`;

/** Builds `main(argv)`, closing over the already-wired `RenderReportUseCase`
 * (real fs I/O, bound to the real adapters by
 * `composition/render_report.ts`). Plain dependency injection: `deps` is an
 * ordinary function parameter, not a service-locator or a slot this module
 * writes into. The composition module calls `createMain(deps)` exactly
 * once, at wiring time, and exports the returned function as `main`. */
export function createMain(deps: RenderReportUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    let workspaceBase: string | undefined;
    let runbook: string | undefined;
    let out: string | undefined;
    let triggerResults: string | undefined;

    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--help" || arg === "-h") {
        console.log(HELP_TEXT);
        return 0;
      }
      if (arg === "--workspace-base") {
        workspaceBase = argv[++i];
        continue;
      }
      if (arg.startsWith("--workspace-base=")) {
        workspaceBase = arg.slice("--workspace-base=".length);
        continue;
      }
      if (arg === "--runbook") {
        runbook = argv[++i];
        continue;
      }
      if (arg.startsWith("--runbook=")) {
        runbook = arg.slice("--runbook=".length);
        continue;
      }
      if (arg === "--out") {
        out = argv[++i];
        continue;
      }
      if (arg.startsWith("--out=")) {
        out = arg.slice("--out=".length);
        continue;
      }
      if (arg === "--trigger-results") {
        triggerResults = argv[++i];
        continue;
      }
      if (arg.startsWith("--trigger-results=")) {
        triggerResults = arg.slice("--trigger-results=".length);
        continue;
      }
      console.error(USAGE_LINE);
      console.error(`${PROG}: error: unrecognized arguments: ${arg}`);
      return 2;
    }

    if (workspaceBase === undefined) {
      console.error(USAGE_LINE);
      console.error(`${PROG}: error: the following arguments are required: --workspace-base`);
      return 2;
    }
    if (runbook === undefined) {
      console.error(USAGE_LINE);
      console.error(`${PROG}: error: the following arguments are required: --runbook`);
      return 2;
    }

    const comboDirs = deps.discoverComboDirs(workspaceBase);
    if (comboDirs.length === 0 || comboDirs.every((dir) => !deps.hasBenchmark(dir))) {
      console.error(
        `ERROR: no benchmark.json found in ${workspaceBase} or any child directory — nothing to report`,
      );
      return 1;
    }

    const outPath = out ?? defaultReportOutPath(workspaceBase);
    const triggerResultsPath = triggerResults ?? defaultTriggerResultsPath(workspaceBase);

    try {
      const data = deps.gatherReportData({ workspaceBase, runbookPath: runbook, triggerResultsPath });
      const html = renderReportHtml(data);
      deps.writeReport(outPath, html);
    } catch (e) {
      console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }

    console.log(outPath);
    return 0;
  };
}
