/** Composition root for `matrix_report.ts`. Wires the real `node:fs`
 * adapter (`NodeFileSystem`) into `createMatrixReportUseCase`, exposing the
 * wired instance two ways:
 *   - `discoverComboDirs(workspaceBase)`/`buildRow(comboDir)` -- standalone
 *     bound functions with the exact single-argument signatures the flat
 *     `matrix_report.ts` shim (and `tests/matrix_report.test.ts`) already
 *     import.
 *   - `matrixReportMainDeps` -- the wired `MatrixReportUseCase` itself,
 *     injected into `createMain(deps)` below (plain constructor-
 *     style injection: the primary adapter takes its dependencies as an
 *     explicit parameter, never by importing this composition module or
 *     reading a mutable slot).
 * The rest of the module's public surface (`MatrixRow`, `generateMarkdown`)
 * is pure and needs no wiring -- re-exported straight from
 * `core/domain/matrix_report`. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { createMatrixReportUseCase, type MatrixReportUseCase } from "../core/application/use-cases/matrix_report";
import type { MatrixRow } from "../core/domain/matrix_report";

export * from "../core/domain/matrix_report";

const useCase = createMatrixReportUseCase({ fs: nodeFileSystem });

/** The wired `MatrixReportUseCase` -- pass this into `createMain(deps)`. */
export const matrixReportMainDeps: MatrixReportUseCase = useCase;

export function discoverComboDirs(workspaceBase: string): string[] {
  return useCase.discoverComboDirs(workspaceBase);
}

export function buildRow(comboDir: string): MatrixRow {
  return useCase.buildRow(comboDir);
}

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/matrix_report";
export const main = createMain(matrixReportMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
