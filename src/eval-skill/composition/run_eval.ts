/** Composition root for `run_eval.ts`. Wires the real adapters
 * (`NodeFileSystem`, `SystemEnvironment`, the real executor drivers via
 * `composition/executors/`, T2's `loadRunbook`/`parseSkillMd` via
 * `composition/utils.ts`) into `core/application/use-cases/run_eval.ts` and
 * re-exports the flat module's exact public surface (Appendix A:
 * `TriggerEvalItem`, `TriggerEvalResult`, `EvalSummary`, `RunEvalResult`,
 * `EvalOutput`, `UsageError`, `validateEvalSet`, `findProjectRoot`,
 * `RunEvalOptions`, `runEval`, `deps`, `formatEvalOutputJson`, `main`
 * -- `main` assembled in the CLI-entry section below).
 *
 * **`deps` singleton contract**: `deps` below is THE one mutable object
 * instance -- same FOUR property names (`getExecutor`, `findProjectRoot`,
 * `parseSkillMd`, `runEval`) and same default bindings as the
 * pre-migration flat script's own `export const deps`.
 * This module IS the import path tests use, so
 * `rev.deps.getExecutor = fake` / `rev.deps.findProjectRoot = fake` /
 * `rev.deps.parseSkillMd = fake` / `rev.deps.runEval = fake` (as
 * `tests/run_eval.test.ts` does directly, patching all four in its
 * `afterEach`) is visible to every call below.
 *
 * **TWO self-seams (`findProjectRoot`, `runEval`)**: unlike `getExecutor`
 * (read from INSIDE `coreRunEval`'s own call graph via the `deps` PARAMETER
 * it receives -- see `core/application/use-cases/run_eval.ts`'s doc
 * comment), the pre-migration flat script's own `findProjectRoot`/`runEval`
 * function BODIES never read `deps` at all (no self-recursion) -- only
 * `main()` reads `deps.findProjectRoot(cli)` / `deps.runEval({...})` as
 * property lookups. So `deps.findProjectRoot`'s and `deps.runEval`'s
 * DEFAULT bindings are THIS module's own bound functions (below), each of
 * which calls into the layered core with the real adapters -- a "self-seam"
 * because the property's default value is composition's own same-name
 * function, not a bare import of something else. `runEvalMainDeps` (the
 * `RunEvalUseCase` passed to `createMain`) in turn wraps each of these THREE
 * singleton properties (`parseSkillMd`, `findProjectRoot`, `runEval`) as a
 * LIVE closure -- `(args) => deps.<name>(args)` -- reading the CURRENT
 * `deps.<name>` at call time, exactly like the pre-migration flat script's
 * own `main()` body did; using the plain bound function reference directly
 * instead would freeze `main()` onto today's binding and stop observing a
 * test's later `deps.<name> = fake` overwrite (the same asymmetry
 * `composition/run_behavioral.ts`'s doc comment documents for its own
 * `executeRun`/`runBehavioralMainDeps.executeRun` pair).
 *
 * **Why the singleton's default bindings live HERE, not in core**:
 * `NodeFileSystem`/`SystemEnvironment` and the real executor drivers are
 * platform tech `core/**` is forbidden from touching (machine-enforced --
 * see `tests/architecture/dependency-rule.test.ts`'s Bun/process/node:*
 * guard).
 *
 * **`getExecutor`'s default binding** is `composition/executors/index.ts`'s
 * canonical `getExecutor` (driver-module namespaces structurally satisfy
 * the one-member `runTriggerQuery` slice `coreRunEval` reads -- see
 * `TriggerDriver`), and the returned namespaces are the SAME modules
 * `tests/executors_*.test.ts` import and patch. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { systemEnvironment } from "../adapters/secondary/env/system-environment";
import { getExecutor } from "./executors/index";
import {
  findProjectRoot as coreFindProjectRoot,
  loadEvalSetFile as coreLoadEvalSetFile,
  resolveSkillPathFromTarget as coreResolveSkillPathFromTarget,
  runEval as coreRunEval,
  skillMdExists as coreSkillMdExists,
  writeEvalOutputFile as coreWriteEvalOutputFile,
  type RunEvalUseCase,
} from "../core/application/use-cases/run_eval";
import type { RunEvalOptions, RunEvalResult, TriggerDriver } from "../core/domain/run_eval";
import { loadRunbook, parseSkillMd } from "./utils";

export * from "../core/domain/run_eval";
export { UsageError } from "../shared/errors";

// ---------------------------------------------------------------------------
// bound API -- exact original (zero-deps-parameter) signatures, closing
// over the singleton below. Declared as `function` (hoisted) so `deps`'s
// own object literal can reference them before their textual definition --
// each one reads the module-level `deps` binding at CALL time (`runEval`
// passes it straight into `coreRunEval`, which reads `deps.getExecutor`
// live off that same parameter), never a snapshot, so a test mutating an
// individual `deps.<name>` property before calling any of these still
// takes effect.

export function findProjectRoot(cli: string, start?: string): string {
  return coreFindProjectRoot({ fs: nodeFileSystem, env: systemEnvironment }, cli, start);
}

export function runEval(options: RunEvalOptions): Promise<RunEvalResult> {
  return coreRunEval(deps, options);
}

// ---------------------------------------------------------------------------
// THE deps singleton

/** The ONE mutable deps instance -- see this module's doc comment. */
export const deps: {
  getExecutor: (name: string) => TriggerDriver;
  findProjectRoot: typeof findProjectRoot;
  parseSkillMd: typeof parseSkillMd;
  runEval: typeof runEval;
} = {
  getExecutor,
  findProjectRoot,
  parseSkillMd,
  runEval,
};

// ---------------------------------------------------------------------------
// the wired RunEvalUseCase -- passed into createMain(deps) by the root
// shim. `parseSkillMd`/`findProjectRoot`/`runEval` here are deliberately
// NOT the plain bound exports above -- see this module's doc comment for
// why `main()` needs a LIVE `deps.<name>` property read instead.
// `loadRunbook` is reused from `composition/utils.ts` (T2's service,
// already bound to the real fs/yaml adapters) rather than rewired again
// here -- same binding, no second copy -- and (matching the pre-migration
// flat script) is NOT part of the `deps` singleton at all.
// `writeOutputFile` (`--out PATH`, additive) follows that same non-singleton
// shape -- bound straight to the real `nodeFileSystem` adapter, no
// self-seam/live-read needed since nothing else in this module calls it
// internally (no self-recursion to preserve, unlike `parseSkillMd`/
// `findProjectRoot`/`runEval` above).

export const runEvalMainDeps: RunEvalUseCase = {
  loadRunbook,
  skillMdExists: (skillPath) => coreSkillMdExists(nodeFileSystem, skillPath),
  readEvalSetFile: (path) => coreLoadEvalSetFile(nodeFileSystem, path),
  parseSkillMd: (skillPath) => deps.parseSkillMd(skillPath),
  findProjectRoot: (cli, start) => deps.findProjectRoot(cli, start),
  runEval: (options) => deps.runEval(options),
  resolveSkillPathFromTarget: (targetSkill) => coreResolveSkillPathFromTarget(systemEnvironment, targetSkill),
  writeOutputFile: (path, content) => coreWriteEvalOutputFile(nodeFileSystem, path, content),
};

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/run_eval";
export const main = createMain(runEvalMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
