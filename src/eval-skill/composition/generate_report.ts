/** Composition root for `generate_report.ts`. Wires the real `node:fs`
 * adapter (`NodeFileSystem`) into `createGenerateReportUseCase`, exposing
 * the wired instance as `generateReportMainDeps` — injected into
 * `createMain(deps)` below (plain constructor-style injection: the primary
 * adapter takes its dependencies as an explicit parameter, never by
 * importing this composition module or reading a mutable slot).
 * The rest of the module's public surface (`ReportData`, `generateHtml`)
 * is pure and needs no wiring — re-exported straight from
 * `core/domain/generate_report`. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import {
  createGenerateReportUseCase,
  type GenerateReportUseCase,
} from "../core/application/use-cases/generate_report";

export * from "../core/domain/generate_report";

const useCase = createGenerateReportUseCase({ fs: nodeFileSystem });

/** The wired `GenerateReportUseCase` — injected into `createMain` below. */
export const generateReportMainDeps: GenerateReportUseCase = useCase;

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/generate_report";
export const main = createMain(generateReportMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
