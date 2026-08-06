/** Composition root for `run_behavioral.ts` -- the strictest `deps` singleton
 * contract in this refactor. Wires the real adapters (`node:fs`/`node:os`
 * for the sandbox lifecycle, `NodeFileSystem` for every other fs touch,
 * `SystemEnvironment` for `process.cwd()`, the real executor drivers via
 * `composition/executors/`, T2's `loadRunbook` via `composition/utils.ts`)
 * into `core/application/use-cases/run_behavioral.ts` and re-exports the
 * flat module's exact public surface (Appendix A: `PROMPT_SUFFIX`,
 * `DEFAULT_TIMEOUT`, `EvalSpec`, `Metrics`, `OkResult`,
 * `HarnessFailureResult`, `ExecuteRunResult`, `FixtureMissingError`,
 * `FixturePathEscapeError`, `pyJsonDumps`, `writeEvalMetadata`,
 * `mountDirName`, `copyFixtures`, `mountSkill`, `populateSandbox`,
 * `buildPrompt`, `deriveMetrics`, `buildTiming`, `eventsToJsonl`,
 * `WriteHarnessFailureOptions`, `writeHarnessFailure`,
 * `rescueClobberedRootArtifacts`, `copyBack`, `cleanupSandbox`,
 * `quarantinePartialRunDir`, `ExecuteRunOptions`, `executeRun`, `deps`).
 *
 * **`deps` singleton contract**: `deps` below is THE one mutable object
 * instance -- same property names (`getExecutor`, `mkdtemp`, `rmtree`,
 * `sleep`, `writeEvalMetadata`, `copyBack`, `deriveMetrics`, `executeRun`)
 * and same default bindings as the pre-migration flat script's own `export
 * const deps` (plus four ADDED properties, `fs`/`env`/`collectEvents`/
 * `currentEnvironment`, for the file/cwd/subprocess/parent-env access
 * `core/application/use-cases/run_behavioral.ts` needs; the contract only
 * requires existing properties survive unchanged,
 * not that no new ones are added). This module IS the import path tests
 * use, so `rb.deps.getExecutor = fake` /
 * `rb.deps.executeRun = fake` (as `tests/run_behavioral.test.ts` and
 * `tests/run_iteration.test.ts` do directly) is visible to every call
 * below.
 *
 * **Indirection-level call-site map (before -> after; see
 * `core/application/use-cases/run_behavioral.ts`'s doc comment for the
 * "why" behind each row)**:
 *
 * | call site (inside `executeRun`)          | flat script          | this port                                    |
 * |-------------------------------------------|----------------------|-----------------------------------------------|
 * | write eval_metadata.json                   | `deps.writeEvalMetadata(...)` | `deps.writeEvalMetadata(...)` (same property, read on the `deps` PARAMETER `executeRun` receives -- always this singleton) |
 * | create sandbox                             | `deps.mkdtemp(...)` | `deps.mkdtemp(...)` |
 * | pick executor driver                       | `deps.getExecutor(...)` | `deps.getExecutor(...)` |
 * | derive metrics.json                        | `deps.deriveMetrics(...)` | `deps.deriveMetrics(...)` |
 * | copy sandbox back                          | `deps.copyBack(...)` | `deps.copyBack(...)` |
 * | quarantine (4 call sites)                   | bare `writeHarnessFailure(...)` | bare `writeHarnessFailure(deps, ...)` (direct call, NOT a `deps.` property -- that property never existed) |
 * | populate sandbox                           | bare `populateSandbox(...)` | bare `populateSandbox(deps, ...)` (direct) |
 * | build prompt                                | bare `buildPrompt(...)` | bare `buildPrompt(...)` (direct, pure, no deps needed) |
 * | spawn + collect events                      | bare `collectEvents(...)` (top-level import) | `deps.collectEvents(...)` (ADDED property -- core cannot import the subprocess machinery directly; never patched by any test either way, so this addition carries no frozen-behavior risk) |
 * | rescue clobbered root artifacts            | bare `rescueClobberedRootArtifacts(...)` | bare `rescueClobberedRootArtifacts(deps, sandbox)` (direct) |
 * | render events.jsonl                         | bare `eventsToJsonl(...)` | bare `eventsToJsonl(...)` (direct, pure) |
 * | quarantine partial run dir                  | bare `quarantinePartialRunDir(...)` | bare `quarantinePartialRunDir(deps, ...)` (direct) |
 * | sandbox cleanup (finally)                   | bare `cleanupSandbox(...)` | bare `cleanupSandbox(deps, ...)` (direct) |
 * | `main()`'s own call into `executeRun`       | `deps.executeRun(...)` | `runBehavioralMainDeps.executeRun` = `(options) => deps.executeRun(options)` -- see below for why this ONE seam needs an extra hop |
 * | `run_iteration.ts`'s cross-module calls      | `runBehavioral.deps.executeRun(...)` / `runBehavioral.deps.writeEvalMetadata(...)` | unchanged -- reads the SAME re-exported `deps` object directly, no wiring needed here |
 *
 * **Why `executeRun` alone needs an extra hop**: every other seam
 * (`getExecutor`, `mkdtemp`, `rmtree`, `sleep`, `writeEvalMetadata`,
 * `copyBack`, `deriveMetrics`) is read INSIDE `coreExecuteRun`'s own body as
 * `deps.<name>(...)` -- a fresh property lookup on whatever `deps` object
 * was passed in, so patching `deps.<name>` is automatically observed by
 * every caller of `executeRun`/`coreExecuteRun` alike. `executeRun` itself
 * is different: it is not read from inside its OWN body (no self-
 * recursion), so the plain bound `executeRun` export below (used directly
 * by most tests -- `run_iteration.ts` itself never calls this plain export,
 * only `runBehavioral.deps.executeRun`) always runs the REAL
 * `coreExecuteRun(deps, options)` regardless of what `deps.executeRun`
 * currently holds. `main()` must instead observe a LIVE `deps.executeRun`
 * property read -- exactly like the flat script's own `main()` body did --
 * so `runBehavioralMainDeps.executeRun` is a SEPARATE small wrapper
 * `(options) => deps.executeRun(options)`, not the plain `executeRun`
 * export, even though both start out calling the exact same underlying
 * logic.
 *
 * **Why the singleton's default bindings live HERE, not in core**:
 * `NodeFileSystem`/`SystemEnvironment` and the real spawn/executor
 * machinery underlying `collectEvents`, plus the sandbox-lifecycle
 * `mkdtemp`/`rmtree`/`sleep` trio (kept as the pre-existing high-level
 * seams, `node:fs`/`node:os` technology unchanged), are platform tech
 * `core/**` is forbidden from touching (machine-enforced -- see
 * `tests/architecture/dependency-rule.test.ts`'s Bun/process/node:* guard).
 *
 * **`getExecutor`'s default binding** is `composition/executors/index.ts`'s
 * canonical `getExecutor`: the returned driver-module namespaces
 * (`./executors/claude_cli.ts`, `./executors/codex_cli.ts`) expose the four
 * members `executeRun` reads (`behavioralCommand`/`processEnv`/
 * `renderTranscript`/`extractUsage`) and are the SAME modules
 * `tests/executors_*.test.ts` import and patch. `collectEvents` is bound
 * from `composition/executors/base.ts` -- the same wired function reference
 * the executor tests exercise. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { systemEnvironment } from "../adapters/secondary/env/system-environment";
import { cryptoIds } from "../adapters/secondary/ids/crypto-ids";
import { nodeProcessSignals } from "../adapters/secondary/process/node-signal-handler";
import { bunProcessRunner } from "../adapters/secondary/process/bun-process-runner";
import { collectEvents } from "./executors/base";
import { getExecutor } from "./executors/index";
import {
  cleanupSandbox as coreCleanupSandbox,
  copyBack as coreCopyBack,
  copyFixtures as coreCopyFixtures,
  deriveMetrics as coreDeriveMetrics,
  executeRun as coreExecuteRun,
  mintSandboxBase as coreMintSandboxBase,
  mountSkill as coreMountSkill,
  populateSandbox as corePopulateSandbox,
  quarantinePartialRunDir as coreQuarantinePartialRunDir,
  rescueClobberedRootArtifacts as coreRescueClobberedRootArtifacts,
  writeEvalMetadata as coreWriteEvalMetadata,
  writeHarnessFailure as coreWriteHarnessFailure,
  type RunBehavioralDeps,
  type RunBehavioralUseCase,
} from "../core/application/use-cases/run_behavioral";
import type {
  EvalSpec,
  ExecuteRunOptions,
  ExecuteRunResult,
  HarnessFailureResult,
  Metrics,
  WriteHarnessFailureOptions,
} from "../core/domain/run_behavioral";
import { loadRunbook } from "./utils";

export * from "../core/domain/run_behavioral";

// ---------------------------------------------------------------------------
// sandbox-lifecycle platform tech -- moved verbatim from the pre-migration
// flat script (kept as the existing high-level `mkdtemp`/`rmtree`/`sleep`
// seams per this task's brief, not routed through FileSystemPort). The
// `"skf-"` prefix itself is use-case-owned (passed by `executeRun` as
// `deps.mkdtemp(SANDBOX_PREFIX)`'s argument) -- not repeated here.

function realMkdtemp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function realRmtree(path: string): void {
  // force: an already-removed path is a no-op -- a signal handler or
  // concurrent cleanup may delete the sandbox first, and the finally-path
  // rmtreeWithRetry must not spin its whole backoff budget over ENOENT.
  rmSync(path, { recursive: true, force: true });
}

function realSleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(seconds, 0) * 1000));
}

// ---------------------------------------------------------------------------
// bound API -- exact original (zero-deps-parameter) signatures, closing
// over the singleton below. Declared as `function` (hoisted) so `deps`'s
// own object literal can reference them before their textual definition --
// each one reads the module-level `deps` binding at CALL time, never a
// snapshot, so a test mutating an individual `deps.<name>` property before
// calling any of these still takes effect.

export function writeEvalMetadata(workspace: string, evalSpec: EvalSpec): string {
  return coreWriteEvalMetadata(deps, workspace, evalSpec);
}

export function copyFixtures(files: string[], repoRoot: string, sandbox: string): void {
  return coreCopyFixtures(deps, files, repoRoot, sandbox);
}

export function mountSkill(sandbox: string, cli: string, skillDir: string | null): void {
  return coreMountSkill(deps, sandbox, cli, skillDir);
}

export function populateSandbox(
  sandbox: string,
  cli: string,
  evalSpec: EvalSpec,
  baseDir: string | null,
  skillDir: string | null,
  repoRoot: string,
): void {
  return corePopulateSandbox(deps, sandbox, cli, evalSpec, baseDir, skillDir, repoRoot);
}

export function mintSandboxBase(workspace: string, cli: string, configurationSkillDirs: Record<string, string | null>): void {
  return coreMintSandboxBase(deps, workspace, cli, configurationSkillDirs);
}

export function deriveMetrics(cli: string, events: unknown[], transcript: string, outputsDir: string): Metrics {
  return coreDeriveMetrics(deps, cli, events, transcript, outputsDir);
}

export function writeHarnessFailure(
  workspace: string,
  evalName: string,
  configuration: string,
  runNumber: number,
  reason: string,
  options?: WriteHarnessFailureOptions,
): HarnessFailureResult {
  return coreWriteHarnessFailure(deps, workspace, evalName, configuration, runNumber, reason, options);
}

export function rescueClobberedRootArtifacts(sandbox: string): void {
  return coreRescueClobberedRootArtifacts(deps, sandbox);
}

export function copyBack(sandbox: string, runDir: string, cli: string, fixtureFiles: string[] | null | undefined): void {
  return coreCopyBack(deps, sandbox, runDir, cli, fixtureFiles);
}

export function cleanupSandbox(sandbox: string, keepSandbox: boolean): Promise<void> {
  return coreCleanupSandbox(deps, sandbox, keepSandbox);
}

export function quarantinePartialRunDir(runDir: string, failureDir: string): Promise<void> {
  return coreQuarantinePartialRunDir(deps, runDir, failureDir);
}

export function executeRun(options: ExecuteRunOptions): Promise<ExecuteRunResult> {
  return coreExecuteRun(deps, options);
}

// ---------------------------------------------------------------------------
// THE deps singleton

/** The ONE mutable deps instance -- see this module's doc comment. */
export const deps: RunBehavioralDeps = {
  fs: nodeFileSystem,
  env: systemEnvironment,
  ids: cryptoIds,
  signals: nodeProcessSignals,
  currentEnvironment: () => bunProcessRunner.currentEnvironment(),
  getExecutor,
  collectEvents,
  mkdtemp: realMkdtemp,
  rmtree: realRmtree,
  sleep: realSleep,
  writeEvalMetadata,
  copyBack,
  deriveMetrics,
  executeRun,
};

// ---------------------------------------------------------------------------
// the wired RunBehavioralUseCase -- injected into createMain(deps) in the
// CLI-entry section below. `executeRun` here is deliberately NOT the plain bound
// `executeRun` above -- see this module's doc comment's indirection-map
// table for why `main()` needs a live `deps.executeRun` property read
// instead.

export const runBehavioralMainDeps: RunBehavioralUseCase = {
  loadRunbook,
  readTextFile: (path) => nodeFileSystem.readFileSync(path, "utf-8"),
  executeRun: (options) => deps.executeRun(options),
};

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/run_behavioral";
export const main = createMain(runBehavioralMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
