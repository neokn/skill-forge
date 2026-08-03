/** Composition root for `render_report.ts`. Wires the real `node:fs`
 * adapter (`NodeFileSystem`) and the real `loadRunbook` (T2's runbook
 * service, reached via `composition/utils.ts` — the same reuse
 * `composition/grade_result.ts` already established for its own
 * `loadRunbook` dependency) into `createRenderReportUseCase`, exposing the
 * wired instance two ways:
 *   - `discoverComboDirs(workspaceBase)`/`hasBenchmark(comboDir)`/
 *     `gatherReportData(options)` -- standalone bound functions with the
 *     exact signatures the flat `render_report.ts` shim (and its tests)
 *     import, mirroring `composition/matrix_report.ts`'s own
 *     `discoverComboDirs`/`buildRow` exposure.
 *   - `renderReportMainDeps` -- the wired `RenderReportUseCase` itself,
 *     injected into `createMain(deps)` below (plain constructor-
 *     style injection: the primary adapter takes its dependencies as an
 *     explicit parameter, never by importing this composition module or
 *     reading a mutable slot).
 * The rest of the module's public surface (`ReportData` and every other
 * domain type, `renderReportHtml`, `computeHighlights`, `computePerEvalGrid`,
 * `computeRunbookVerdict`, `meanSd`, `escapeHtml`, the two default-path
 * helpers) is pure and needs no wiring -- re-exported straight from
 * `core/domain/render_report`. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import {
  createRenderReportUseCase,
  type GatherReportDataOptions,
  type RenderReportUseCase,
} from "../core/application/use-cases/render_report";
import type { ReportData } from "../core/domain/render_report";
import { loadRunbook } from "./utils";

export * from "../core/domain/render_report";

const useCase = createRenderReportUseCase({ fs: nodeFileSystem, loadRunbook });

/** The wired `RenderReportUseCase` -- pass this into `createMain(deps)`. */
export const renderReportMainDeps: RenderReportUseCase = useCase;

export function discoverComboDirs(workspaceBase: string): string[] {
  return useCase.discoverComboDirs(workspaceBase);
}

export function hasBenchmark(comboDir: string): boolean {
  return useCase.hasBenchmark(comboDir);
}

export function gatherReportData(options: GatherReportDataOptions): ReportData {
  return useCase.gatherReportData(options);
}

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/render_report";
export const main = createMain(renderReportMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
