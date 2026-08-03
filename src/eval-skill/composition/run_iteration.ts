/** Composition root for `run_iteration.ts` -- the cross-module `deps`
 * singleton acceptance point of this refactor. Wires the real adapters
 * (`NodeFileSystem`, `node:fs`'s `cpSync` for the skills-as-run copy,
 * T2's `loadRunbook` via `composition/utils.ts`) into
 * `core/application/use-cases/run_iteration.ts` and re-exports the flat
 * module's exact public surface (Appendix A: `DEFAULT_WORKERS`,
 * `KNOWN_CONFIGURATIONS`, `UsageError`, `Combo`, `buildCombos`,
 * `buildAggregateCommand`, `ResolveConfigurationsOptions`,
 * `resolveConfigurations`, `snapshotSkills`, `RunQueueItem`, `buildQueue`,
 * `RunResult`, `progressLine`, `Pool`, `deps`, `RunBatchOptions`,
 * `RunBatchSummary`, `runBatch`, `comboWorkspace`, `RunCombosOptions`,
 * `runCombos`, `main` -- `main` assembled in the CLI-entry section below).
 *
 * **`deps` singleton contract**: `deps` below is THE one mutable object
 * instance -- same TWO property names (`copyTree`, `createPool`) and same
 * default bindings as the pre-migration flat script's own `export const
 * deps`, PLUS two ADDED properties (`fs`, `runBehavioralDeps`) the layered
 * use-case needs (the contract only requires existing properties survive
 * unchanged, not that no new ones are added).
 * This module IS the import path tests use, so
 * `ri.deps.copyTree = fake` / `ri.deps.createPool = fake` (as
 * `tests/run_iteration.test.ts` does directly, patching both in its
 * `afterEach`) is visible to every call below.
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
 * **Why `copyTree`'s real binding lives here, not in core**: it needs a
 * per-entry filter predicate (`__pycache__`/`*.pyc` skip) `FileSystemPort`'s
 * `cpSync` doesn't expose, and its underlying technology (`node:fs`) is
 * platform tech `core/**` is forbidden from touching (machine-enforced --
 * see `tests/architecture/dependency-rule.test.ts`'s Bun/process/node:*
 * guard). `createPool`, by contrast, is pure (no fs/process/Bun touch) and
 * lives in `core/domain/run_iteration.ts`; this file just spreads that
 * same function reference into the singleton as its default `createPool`
 * binding. */

import { cpSync } from "node:fs";
import { basename } from "node:path";
import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { createPool } from "../core/domain/run_iteration";
import {
  isPlatformBinaryPath,
  resolveConfigurations as coreResolveConfigurations,
  runBatch as coreRunBatch,
  runCombos as coreRunCombos,
  snapshotSkills as coreSnapshotSkills,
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
import { deps as runBehavioralDeps } from "./run_behavioral";
import { loadRunbook } from "./utils";

export * from "../core/domain/run_iteration";
export { UsageError } from "../shared/errors";

// ---------------------------------------------------------------------------
// real `copyTree` binding -- moved verbatim from the pre-migration flat
// script's own `realCopyTree` (behavior-pinned; do not "improve").

/** Recursive copy skipping `__pycache__` directories and `*.pyc` files
 * (mirrors `shutil.ignore_patterns("__pycache__", "*.pyc")`), dereferencing
 * symlinks (mirrors `shutil.copytree`'s own default `symlinks=False`, which
 * follows a link and copies its target's content rather than the link
 * itself -- `cpSync` defaults the OTHER way, so `dereference: true` is
 * required here to match). The real (default) implementation of the
 * `deps.copyTree` seam.
 *
 * Task 6 addition (no longer verbatim from the pre-migration flat script):
 * also excludes every packaged per-platform binary
 * (`isPlatformBinaryPath`) -- a skills-as-run snapshot is provenance, not
 * runtime, so ALL of them are excluded regardless of the host platform
 * (`core/application/use-cases/run_iteration.ts`'s `snapshotSkills()`
 * hashes each excluded file into a `binaries.sha256` sidecar instead). */
function realCopyTree(src: string, dest: string): void {
  cpSync(src, dest, {
    recursive: true,
    dereference: true,
    filter: (source) => {
      const name = basename(source);
      if (name === "__pycache__" || name.endsWith(".pyc")) return false;
      if (isPlatformBinaryPath(source)) return false;
      return true;
    },
  });
}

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

export function snapshotSkills(workspace: string, configurationSkillDirs: Record<string, string | null>): void {
  return coreSnapshotSkills(deps, workspace, configurationSkillDirs);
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
  copyTree: realCopyTree,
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
  snapshotSkills,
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
