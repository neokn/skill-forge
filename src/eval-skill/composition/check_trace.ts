/** Composition root for `check_trace.ts`. Wires the real `node:fs` adapter
 * (`NodeFileSystem`) into `createCheckTraceUseCase`, exposing the wired
 * instance two ways:
 *   - `loadEvents(path)` — a standalone bound function with the exact
 *     single-argument signature the flat `check_trace.ts` shim (and every
 *     existing consumer/test) already imports.
 *   - `checkTraceMainDeps` — the wired `CheckTraceUseCase` itself, injected
 *     into `createMain(deps)` below (plain constructor-style
 *     injection: the primary adapter takes its dependencies as an explicit
 *     parameter, never by importing this composition module or reading a
 *     mutable slot).
 * The rest of the module's public surface (`CliName`, `TraceEvent`,
 * `TraceCheck`, `TraceAssertions`, `commandsClaude`, `commandsCodex`,
 * `EXTRACTORS`, `firstMatch`, `runChecks`) is pure and needs no wiring —
 * re-exported straight from `core/domain/check_trace`. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { createCheckTraceUseCase, type CheckTraceUseCase } from "../core/application/use-cases/check_trace";
import type { TraceEvent } from "../core/domain/check_trace";

export * from "../core/domain/check_trace";

const useCase = createCheckTraceUseCase({ fs: nodeFileSystem });

/** The wired `CheckTraceUseCase` — pass this into `createMain(deps)`. */
export const checkTraceMainDeps: CheckTraceUseCase = useCase;

export function loadEvents(path: string): TraceEvent[] {
  return useCase.loadEvents(path);
}

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/check_trace";
export const main = createMain(checkTraceMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
