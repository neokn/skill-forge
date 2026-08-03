/** Composition root for `freeze_inputs.ts`. Wires the real `node:fs`/process
 * adapters (`nodeFileSystem`, `systemEnvironment`) into
 * `createFreezeInputsUseCase`, exposing the wired instance two ways:
 *   - `hashFile(path)` — a standalone bound function with the exact
 *     single-argument signature the flat `freeze_inputs.ts` shim (and every
 *     existing consumer/test) already imports (Appendix A's export-surface
 *     contract for this module).
 *   - `freezeInputsMainDeps` — the wired `FreezeInputsUseCase` itself,
 *     injected into `createMain(deps)` below (plain constructor-style
 *     injection: the primary adapter takes its dependencies as an explicit
 *     parameter, never by importing this composition module or reading a
 *     mutable slot). */

import { systemEnvironment } from "../adapters/secondary/env/system-environment";
import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { createFreezeInputsUseCase, type FreezeInputsUseCase } from "../core/application/use-cases/freeze_inputs";

const useCase = createFreezeInputsUseCase({ fs: nodeFileSystem, env: systemEnvironment });

/** The wired `FreezeInputsUseCase` — pass this into `createMain(deps)`. */
export const freezeInputsMainDeps: FreezeInputsUseCase = useCase;

export function hashFile(path: string): Promise<string> {
  return useCase.hashFile(path);
}

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/freeze_inputs";
export const main = createMain(freezeInputsMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
