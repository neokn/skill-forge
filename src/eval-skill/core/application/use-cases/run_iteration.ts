/** Use-case: `run_iteration`'s fs-touching orchestration --
 * configuration -> skill_dir resolution (`resolveConfigurations`), per-run
 * execution wired
 * through `run_behavioral`'s own `deps` singleton (`runBatch`), and the
 * per-combo scheduling loop (`runCombos`). Ported from the flat
 * `run_iteration.ts` (behavior-pinned; do not "improve"), rewired so this
 * module never touches `node:fs` directly -- `composition/run_iteration.ts`
 * binds the real `deps` singleton.
 *
 * **Cross-module `deps` singleton contract (the acceptance core of this
 * task)**: the flat script called `runBehavioral.deps.executeRun(...)` /
 * `runBehavioral.deps.writeEvalMetadata(...)` -- late-bound, through
 * `run_behavioral.ts`'s OWN mutable `deps` object, specifically so a test's
 * `runBehavioral.deps.executeRun = fake` override (TS's static `import *
 * as` bindings are read-only from outside the defining module) is observed
 * at call time. This use-case preserves that: `RunIterationDeps.
 * runBehavioralDeps` is not a fresh object -- `composition/run_iteration.ts`
 * sets it to the EXACT SAME reference `composition/run_behavioral.ts`'s own
 * `deps` singleton is (the one `tests/run_behavioral.test.ts` imports and
 * patches). Every call below
 * reads `deps.runBehavioralDeps.executeRun(...)` /
 * `deps.runBehavioralDeps.writeEvalMetadata(...)` as a fresh property
 * lookup at call time (never destructured into a local), so
 * `tests/run_iteration.test.ts`'s `runBehavioral.deps.executeRun = fake`
 * (patching the SHARED object's property) is visible here even though this
 * use-case only ever imported a reference to that object, never the module
 * namespace itself.
 *
 * **This module's OWN `deps` (`createPool`)**: mirrors this port's
 * established convention (`run_behavioral.ts`) for the one side effect that
 * has no plain-file-I/O or frozen-contract escape hatch -- pytest's
 * `concurrent.futures.ThreadPoolExecutor`, this port's bounded-concurrency
 * equivalent (see `createPool`'s own doc comment in
 * `core/domain/run_iteration.ts`). Read late-bound off the `deps`
 * parameter, same as every other seam in this port. */

import { basename, dirname, join } from "node:path";
import { UsageError } from "../../../shared/errors";
import { pyRepr } from "../../../shared/py";
import {
  KNOWN_CONFIGURATIONS,
  buildQueue,
  buildRunEntry,
  comboWorkspace,
  progressLine,
  buildAggregateCommand,
  type Combo,
  type Pool,
  type ResolveConfigurationsOptions,
  type RunBatchOptions,
  type RunBatchSummary,
  type RunCombosOptions,
  type RunQueueItem,
  type RunResult,
} from "../../domain/run_iteration";
import { toPosixRelative, type EvalSpec } from "../../domain/run_behavioral";
import type { FileSystemPort } from "../ports/file-system";
import type { RunBehavioralDeps } from "./run_behavioral";

// ---------------------------------------------------------------------------
// Task 2/5's packaged per-platform binary naming convention
// (`bin/<name>-<platform>[-<arch>][.exe]`) -- shared between this module's
// snapshot filter (excludes EVERY platform binary; a snapshot is
// provenance, not runtime) and `run_behavioral.ts`'s sandbox-population
// filter (excludes every platform binary EXCEPT the current host's own --
// a mounted skill must still be runnable). Basename-only: the "is this
// actually under a `bin/` directory" check is applied separately by each
// caller (see `isPlatformBinaryPath` below).

/** Matches a packaged skill's per-platform binary's BASENAME --
 * e.g. `eval-skill-darwin-arm64` or `eval-skill-windows-x64.exe` -- with no
 * opinion on location; callers additionally require the immediate parent
 * directory to be named `bin` (this pattern alone doesn't imply that). */
export const PLATFORM_BINARY_RE = /^.+-(darwin|linux|windows)-[a-z0-9_]+(\.exe)?$/;

/** True when `absPath` is one of Task 2/5's packaged per-platform
 * binaries: `PLATFORM_BINARY_RE` against the basename AND an immediate
 * parent directory named `bin` -- a same-named file elsewhere (or a
 * `bin/`-sibling that merely LOOKS like the pattern) is never mistaken for
 * one. */
export function isPlatformBinaryPath(absPath: string): boolean {
  return PLATFORM_BINARY_RE.test(basename(absPath)) && basename(dirname(absPath)) === "bin";
}

// ---------------------------------------------------------------------------
// Injectable side-effect seam -- see this module's doc comment.

export interface RunIterationDeps {
  fs: FileSystemPort;
  /** This port's `concurrent.futures.ThreadPoolExecutor` stand-in -- pure,
   * default-bound straight from `core/domain/run_iteration.ts`'s
   * `createPool`. */
  createPool: (maxWorkers: number) => Pool;
  /** The SAME mutable object `composition/run_behavioral.ts` exports as its
   * own `deps` singleton -- never a copy. Only the two members this module
   * calls are required here. */
  runBehavioralDeps: Pick<RunBehavioralDeps, "executeRun" | "writeEvalMetadata">;
}

// ---------------------------------------------------------------------------
// small fs-backed private helpers (mirrors `run_behavioral.ts`'s own
// `isFile`/`isDir` shape exactly).

function isFile(fs: Pick<FileSystemPort, "statSync">, path: string): boolean {
  try {
    return fs.statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(fs: Pick<FileSystemPort, "statSync">, path: string): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function rmtreeIgnoreErrors(fs: Pick<FileSystemPort, "rmSync">, path: string): void {
  try {
    fs.rmSync(path, { recursive: true, force: true });
  } catch {
    // mirrors shutil.rmtree(path, ignore_errors=True) -- swallow everything.
  }
}

// ---------------------------------------------------------------------------
// configuration -> skill_dir mapping, mechanical and strict, validated
// eagerly (before any run is scheduled) so a bad mapping fails the whole
// batch up front rather than partway through. Port of `resolve_configurations`.

/** configuration name -> skill_dir (or null) mount mapping, checked against
 * EVERY name in `configurations` up front -- an unknown name or an
 * unresolvable with_skill/new_skill/old_skill directory throws `UsageError`
 * before the caller ever builds a queue or touches `executeRun()`. */
export function resolveConfigurations(
  deps: Pick<RunIterationDeps, "fs">,
  configurations: string[],
  options: ResolveConfigurationsOptions,
): Record<string, string | null> {
  const { repoRoot, targetSkill, oldSkillDir } = options;

  const unknown = configurations.filter(
    (c) => !(KNOWN_CONFIGURATIONS as readonly string[]).includes(c),
  );
  if (unknown.length > 0) {
    throw new UsageError(
      `unknown configuration(s) ${pyRepr(unknown)}; known configurations: ${KNOWN_CONFIGURATIONS.join(", ")}`,
    );
  }

  const mapping: Record<string, string | null> = {};

  if (configurations.includes("with_skill") || configurations.includes("new_skill")) {
    if (!targetSkill) {
      throw new UsageError("runbook has no target_skill (required for with_skill/new_skill configurations)");
    }
    const targetSkillDir = join(repoRoot, targetSkill);
    if (!isFile(deps.fs, join(targetSkillDir, "SKILL.md"))) {
      throw new UsageError(`target_skill directory ${targetSkillDir} does not exist or has no SKILL.md`);
    }
    for (const name of ["with_skill", "new_skill"]) {
      if (configurations.includes(name)) mapping[name] = targetSkillDir;
    }
  }

  if (configurations.includes("without_skill")) {
    mapping["without_skill"] = null;
  }

  if (configurations.includes("old_skill")) {
    if (!oldSkillDir) {
      throw new UsageError("configuration 'old_skill' requires --old-skill-dir");
    }
    if (!isDir(deps.fs, oldSkillDir)) {
      throw new UsageError(`--old-skill-dir ${oldSkillDir} does not exist`);
    }
    mapping["old_skill"] = oldSkillDir;
  }

  return mapping;
}

// ---------------------------------------------------------------------------
// sequential eval_metadata.json pre-write, once per eval, before the pool
// starts (avoids the concurrent-first-write race). Port of
// `_write_all_eval_metadata`.

function writeAllEvalMetadata(
  deps: Pick<RunIterationDeps, "runBehavioralDeps">,
  workspace: string,
  runbook: Record<string, unknown>,
): void {
  const evals = (runbook["evals"] as EvalSpec[] | null | undefined) ?? [];
  for (const evalSpec of evals) {
    deps.runBehavioralDeps.writeEvalMetadata(workspace, evalSpec);
  }
}

// ---------------------------------------------------------------------------
// per-run execution (with the belt-and-braces worker-exception guard)

interface ExecuteContext {
  cli: string;
  workspace: string;
  configurationSkillDirs: Record<string, string | null>;
  model: string | null;
  effort: string | null;
  timeout: number;
  repoRoot: string;
  stream: boolean;
}

/** Port of `_execute_one`. Everything -- including the
 * `configurationSkillDirs` lookup -- stays inside the try: a lookup bug is
 * just as much an "unexpected worker exception" as anything
 * `deps.runBehavioralDeps.executeRun()` itself could raise, and must be
 * caught by the same belt-and-braces net rather than bypassing it because
 * it happens to run one line earlier. `executeRun()`'s own contract says it
 * always returns a result rather than throwing; this is defense-in-depth so
 * a single run's bug can never crash the whole batch. */
async function executeOne(
  deps: Pick<RunIterationDeps, "runBehavioralDeps">,
  item: RunQueueItem,
  ctx: ExecuteContext,
): Promise<RunResult> {
  try {
    const { evalSpec, configuration, runNumber } = item;
    // Mirrors Python's `configuration_skill_dirs[configuration]` dict
    // subscript, which raises KeyError on a missing entry -- plain object
    // property access in JS silently returns `undefined` instead, so the
    // membership check is made explicit here to replicate that failure
    // mode (caught by the belt-and-braces catch below, same as Python's
    // KeyError would be).
    if (!Object.prototype.hasOwnProperty.call(ctx.configurationSkillDirs, configuration)) {
      throw new Error(`no skill_dir mapping for configuration '${configuration}'`);
    }
    const skillDir = ctx.configurationSkillDirs[configuration] ?? null;
    const result = await deps.runBehavioralDeps.executeRun({
      cli: ctx.cli,
      evalSpec,
      configuration,
      workspace: ctx.workspace,
      runNumber,
      skillDir,
      model: ctx.model,
      effort: ctx.effort,
      timeout: ctx.timeout,
      repoRoot: ctx.repoRoot,
      stream: ctx.stream,
    });
    return result;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    return {
      status: "harness_failure",
      reason: `unexpected worker exception: ${error.constructor?.name ?? "Error"}: ${error.message}`,
    };
  }
}

async function timedExecuteOne(
  deps: Pick<RunIterationDeps, "runBehavioralDeps">,
  item: RunQueueItem,
  ctx: ExecuteContext,
): Promise<[RunResult, number]> {
  const start = performance.now();
  const result = await executeOne(deps, item, ctx);
  return [result, (performance.now() - start) / 1000];
}

// ---------------------------------------------------------------------------
// batch execution: expand, pre-write metadata, execute with bounded
// concurrency, and return `{totals, runs}` with runs in QUEUE order (not
// completion order). Port of `run_batch`.

export async function runBatch(
  deps: Pick<RunIterationDeps, "runBehavioralDeps" | "createPool">,
  runbook: Record<string, unknown>,
  options: RunBatchOptions,
): Promise<RunBatchSummary> {
  const { cli, workspace, configurationSkillDirs, model, effort, timeout, repoRoot, workers, stream = false } = options;
  const queue = buildQueue(runbook);

  writeAllEvalMetadata(deps, workspace, runbook);

  const pool = deps.createPool(workers);
  const ctx: ExecuteContext = { cli, workspace, configurationSkillDirs, model, effort, timeout, repoRoot, stream };

  const pending = queue.map((item) => ({ item, promise: pool.run(() => timedExecuteOne(deps, item, ctx)) }));

  // Progress prints in COMPLETION order (each promise's own `.then` fires
  // exactly when THAT run settles, independent of every other run) --
  // mirrors `concurrent.futures.as_completed()`'s stderr behavior.
  for (const { item, promise } of pending) {
    void promise.then(([result, elapsed]) => {
      console.error(progressLine(item, result, elapsed));
    });
  }

  const settled = await Promise.all(pending.map((p) => p.promise));

  const totals: Record<string, number> = { ok: 0, harness_failure: 0 };
  const runs: Record<string, unknown>[] = [];
  for (let i = 0; i < queue.length; i += 1) {
    const [result] = settled[i]!;
    totals[result.status] = (totals[result.status] ?? 0) + 1;
    runs.push(buildRunEntry(queue[i]!, result));
  }

  return { totals, runs };
}

// ---------------------------------------------------------------------------
// per-combo workspaces and scheduling. Combos run SEQUENTIALLY, in matrix
// order, each one wrapping the existing `runBatch()` machinery into its own
// workspace -- this loop never re-implements `runBatch()`'s own
// queueing/concurrency/pairing, it just calls it once per combo (pairing
// stays within-combo and within-batch by construction; eval metadata
// pre-write happens per combo workspace as a side effect of `runBatch()`'s
// own `writeAllEvalMetadata` call).

/** Run every combo in `combos`, IN ORDER, each through `runBatch()` into its
 * own workspace. A combo with harness failures does not stop later combos
 * from running. Returns one result per combo -- model/effort/slug/
 * workspace/totals/runs -- in the same order as `combos`. Port of
 * `run_combos`. */
export async function runCombos(
  deps: Pick<RunIterationDeps, "fs" | "runBehavioralDeps" | "createPool">,
  runbook: Record<string, unknown>,
  combos: Combo[],
  options: RunCombosOptions,
): Promise<Record<string, unknown>[]> {
  const { cli, workspaceBase, configurationSkillDirs, timeout, repoRoot, workers, selfCommand, stream = false } = options;
  const results: Record<string, unknown>[] = [];
  for (const combo of combos) {
    const workspace = comboWorkspace(workspaceBase, combo.slug);
    deps.fs.mkdirSync(workspace, { recursive: true });
    const summary = await runBatch(deps, runbook, {
      cli,
      workspace,
      configurationSkillDirs,
      model: combo.model,
      effort: combo.effort,
      timeout,
      repoRoot,
      workers,
      stream,
    });
    results.push({
      model: combo.model,
      effort: combo.effort,
      slug: combo.slug,
      workspace,
      totals: summary.totals,
      runs: summary.runs,
      aggregate_command: buildAggregateCommand(selfCommand, cli, workspace, combo.model, combo.effort),
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// main()'s use-case surface: the operations the primary adapter needs
// beyond pure argv parsing. Same shape as every other per-command primary
// adapter (see `RunBehavioralUseCase`/`RunEvalUseCase`).

export interface RunIterationUseCase {
  /** T2's `loadRunbook` service, wired to the real fs/yaml adapters by
   * `composition/utils.ts` -- reused, not re-bound here. */
  loadRunbook(path: string): Record<string, unknown>;
  /** `mkdirSync(workspace, {recursive: true})` -- the one raw fs touch
   * `main()` itself made in the flat script, ahead of the base mint
   * (both the single-workspace and per-combo-workspace branches). Primary
   * adapters never touch fs directly (dependency-rule table), so this is
   * exposed as its own tiny use-case member rather than inlined. */
  ensureWorkspace(workspace: string): void;
  resolveConfigurations(configurations: string[], options: ResolveConfigurationsOptions): Record<string, string | null>;
  /** Mint one runnable sandbox base per configuration into `workspace`
   * before the first run -- see `run_behavioral.ts`'s `mintSandboxBase`.
   * Replaces the as-run record this used to write: the base IS the as-run
   * content, and unlike the record it is directly runnable. */
  mintSandboxBase(workspace: string, cli: string, configurationSkillDirs: Record<string, string | null>): void;
  runBatch(runbook: Record<string, unknown>, options: RunBatchOptions): Promise<RunBatchSummary>;
  runCombos(runbook: Record<string, unknown>, combos: Combo[], options: RunCombosOptions): Promise<Record<string, unknown>[]>;
}
