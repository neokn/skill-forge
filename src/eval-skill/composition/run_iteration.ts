/** Composition root for `run_iteration.ts` -- the cross-module `deps`
 * singleton acceptance point of this refactor. Wires the real adapters
 * (`NodeFileSystem`, T2's `loadRunbook` via `composition/utils.ts`) into
 * `core/application/use-cases/run_iteration.ts` and re-exports the flat
 * module's exact public surface (Appendix A: `DEFAULT_WORKERS`,
 * `KNOWN_CONFIGURATIONS`, `UsageError`, `Combo`, `buildCombos`,
 * `buildAggregateCommand`, `ResolveConfigurationsOptions`,
 * `resolveConfigurations`, `mintSandboxBase`, `RunQueueItem`, `buildQueue`,
 * `RunResult`, `progressLine`, `Pool`, `deps`, `RunBatchOptions`,
 * `RunBatchSummary`, `runBatch`, `comboWorkspace`, `RunCombosOptions`,
 * `runCombos`, `main` -- `main` assembled in the CLI-entry section below).
 *
 * **`deps` singleton contract**: `deps` below is THE one mutable object
 * instance. `createPool` keeps the pre-migration flat script's own name and
 * default binding; `fs` and `runBehavioralDeps` are ADDED properties the
 * layered use-case needs. (`copyTree` is gone with the as-run record it
 * served -- the sandbox base is minted through `run_behavioral`'s own
 * binding, which keeps the current platform's binary instead of dropping
 * every one of them.) This module IS the import path tests use, so
 * `ri.deps.createPool = fake` is visible to every call below.
 *
 * **Cross-module `deps` wiring (the acceptance core of this task)**: the
 * flat script imported `* as runBehavioral from "./run_behavioral"` and
 * called `runBehavioral.deps.executeRun(...)`/
 * `runBehavioral.deps.writeEvalMetadata(...)` -- late-bound, through
 * `run_behavioral.ts`'s OWN mutable `deps` object, so a test's
 * `runBehavioral.deps.executeRun = fake` override is observed at call time
 * (TS's static `import * as` bindings are read-only from outside the
 * defining module). This module imports `deps` straight from
 * `composition/run_behavioral.ts` -- the exact SAME object reference
 * `tests/run_behavioral.test.ts` imports and patches (never a copy).
 * `deps.runBehavioralDeps` below is set to
 * that reference directly, so `tests/run_iteration.test.ts`'s
 * `runBehavioral.deps.executeRun = fake` (imported from the
 * `run_behavioral.ts` shim path) mutates a property on the very object
 * `deps.runBehavioralDeps` points at -- `core/application/use-cases/
 * run_iteration.ts`'s late-bound `deps.runBehavioralDeps.executeRun(...)`
 * read observes it, exactly like the pre-migration flat script's own
 * `runBehavioral.deps.executeRun(...)` call did.
 *
 * `createPool` is pure (no fs/process/Bun touch) and lives in
 * `core/domain/run_iteration.ts`; this file just spreads that same function
 * reference into the singleton as its default `createPool` binding. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { createPool } from "../core/domain/run_iteration";
import {
  resolveConfigurations as coreResolveConfigurations,
  runBatch as coreRunBatch,
  runCombos as coreRunCombos,
  type RunIterationDeps,
  type RunIterationUseCase,
} from "../core/application/use-cases/run_iteration";
import type {
  Combo,
  ResolveConfigurationsOptions,
  RunBatchOptions,
  RunBatchSummary,
  RunCombosOptions,
} from "../core/domain/run_iteration";
import { deps as runBehavioralDeps, mintSandboxBase as runBehavioralMintSandboxBase } from "./run_behavioral";
import { loadRunbook } from "./utils";

export * from "../core/domain/run_iteration";
export { UsageError } from "../shared/errors";

// ---------------------------------------------------------------------------
// bound API -- exact original (zero-deps-parameter) signatures, closing
// over the singleton below. Declared as `function` (hoisted) so `deps`'s
// own object literal can reference them before their textual definition --
// each one reads the module-level `deps` binding at CALL time, never a
// snapshot, so a test mutating an individual `deps.<name>` property before
// calling any of these still takes effect.

export function resolveConfigurations(
  configurations: string[],
  options: ResolveConfigurationsOptions,
): Record<string, string | null> {
  return coreResolveConfigurations(deps, configurations, options);
}

/** Delegates to `composition/run_behavioral.ts`'s already-wired binding
 * rather than re-binding the core function here: minting needs the host
 * platform/arch (to keep the current platform's binary and drop the rest),
 * and that `EnvironmentPort` lives on the run_behavioral deps singleton
 * this module already holds a reference to. */
export function mintSandboxBase(
  workspace: string,
  cli: string,
  configurationSkillDirs: Record<string, string | null>,
): void {
  return runBehavioralMintSandboxBase(workspace, cli, configurationSkillDirs);
}

export function runBatch(runbook: Record<string, unknown>, options: RunBatchOptions): Promise<RunBatchSummary> {
  return coreRunBatch(deps, runbook, options);
}

export function runCombos(
  runbook: Record<string, unknown>,
  combos: Combo[],
  options: RunCombosOptions,
): Promise<Record<string, unknown>[]> {
  return coreRunCombos(deps, runbook, combos, options);
}

// ---------------------------------------------------------------------------
// THE deps singleton

/** The ONE mutable deps instance -- see this module's doc comment.
 * `runBehavioralDeps` is a REFERENCE, not a copy: it is
 * `composition/run_behavioral.ts`'s own `deps` object, imported directly. */
export const deps: RunIterationDeps = {
  fs: nodeFileSystem,
  createPool,
  runBehavioralDeps,
};

// ---------------------------------------------------------------------------
// the wired RunIterationUseCase -- passed into createMain(deps) by the root
// shim. None of these five members need the extra "self-seam" hop
// `composition/run_behavioral.ts`'s own `executeRun`/`runBehavioralMainDeps.
// executeRun` pair requires: `resolveConfigurations`/`snapshotSkills`/
// `runBatch`/`runCombos` are NOT themselves `deps` properties on THIS
// module's singleton (only `copyTree`/`createPool`/`runBehavioralDeps` are),
// so the plain bound exports above already read the current `deps` object
// at call time with no risk of bypassing a patched property.

export const runIterationMainDeps: RunIterationUseCase = {
  loadRunbook,
  ensureWorkspace: (workspace) => deps.fs.mkdirSync(workspace, { recursive: true }),
  resolveConfigurations,
  mintSandboxBase,
  runBatch,
  runCombos,
};

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/run_iteration";
export const main = createMain(runIterationMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
