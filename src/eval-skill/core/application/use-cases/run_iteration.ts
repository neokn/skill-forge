/** Use-case: `run_iteration`'s fs-touching orchestration --
 * configuration -> skill_dir resolution (`resolveConfigurations`), the
 * skills-as-run snapshot (`snapshotSkills`), per-run execution wired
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
 * **This module's OWN `deps` (`copyTree`, `createPool`)**: mirrors this
 * port's established convention (`run_behavioral.ts`) for the two side
 * effects that have no plain-file-I/O or frozen-contract escape hatch --
 * `copyTree` (pytest's `shutil.copytree`, used by `snapshotSkills`) and
 * `createPool` (pytest's `concurrent.futures.ThreadPoolExecutor`, this
 * port's bounded-concurrency equivalent -- see `createPool`'s own doc
 * comment in `core/domain/run_iteration.ts`). Both are read late-bound off
 * the `deps` parameter, same as every other seam in this port. */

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
  /** `shutil.copytree`-equivalent (recursive copy, dereferencing symlinks,
   * skipping `__pycache__`/`*.pyc`) -- not routed through `FileSystemPort`
   * because it needs a per-entry filter predicate the port's `cpSync`
   * doesn't expose; `composition/run_iteration.ts` binds the real
   * (`node:fs`-backed) implementation. */
  copyTree: (src: string, dest: string) => void;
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
// skills-as-run/ -- the as-run skill record. input-hashes.sha256 can PROVE a
// mounted skill drifted mid-iteration but cannot reconstruct the version
// that actually ran (the sandbox copy dies with the sandbox, and copyBack
// deliberately skips the mount tree). This snapshot is the content
// complement: written mechanically into every workspace before its first
// run, so the record exists whether or not the choreography remembered it.
// Port of `snapshot_skills`.

/** Every packaged per-platform binary under `skillDir`, at any
 * depth, as absolute paths sorted for deterministic sidecar order. A
 * snapshot is provenance, not runtime, so ALL of them are excluded from
 * the copy -- unlike `run_behavioral.ts`'s sandbox mount, which keeps the
 * current host's own binary so a mounted skill stays runnable there. */
function findPlatformBinaries(fs: Pick<FileSystemPort, "statSync" | "readdirSync">, skillDir: string): string[] {
  if (!isDir(fs, skillDir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(skillDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const parentPath = (entry as unknown as { parentPath?: string; path?: string }).parentPath ?? (entry as unknown as { path?: string }).path ?? skillDir;
    const absPath = join(parentPath, entry.name);
    if (isPlatformBinaryPath(absPath)) out.push(absPath);
  }
  return out.sort();
}

/** Writes `<dest>/binaries.sha256` (`shasum -a 256` format: one
 * `"<64-hex-sha256>  <relpath>\n"` line per excluded binary, two spaces,
 * POSIX-relative to `skillDir`) -- but ONLY when `platformBinaries` is
 * non-empty; a skill with no per-platform binaries at all leaves no
 * sidecar. Uses the fs port's SYNC hasher (`sha256FileSync`), not the
 * streamed async `sha256File`: `snapshotSkills()`'s write-once/failed-copy
 * contract requires a synchronous throw all the way to ITS OWN caller (see
 * "failed copy leaves no partial snapshot" in the test suite), which an
 * `async` function could never satisfy -- a throw inside one always
 * becomes a rejected Promise, even before any `await`. */
function writeBinariesSidecar(
  fs: Pick<FileSystemPort, "sha256FileSync" | "writeFileSync">,
  skillDir: string,
  dest: string,
  platformBinaries: string[],
): void {
  if (platformBinaries.length === 0) return;
  const lines = platformBinaries.map((absPath) => `${fs.sha256FileSync(absPath)}  ${toPosixRelative(skillDir, absPath)}\n`);
  fs.writeFileSync(join(dest, "binaries.sha256"), lines.join(""), "utf-8");
}

/** Copy every mounted skill directory to
 * `<workspace>/skills-as-run/<configuration>/<skill-dir-name>/`. Keyed by
 * configuration, not just skill name, because old_skill and new_skill
 * usually share a basename. Write-once, same principle as
 * `writeEvalMetadata()`: an existing snapshot is never overwritten -- a
 * mid-iteration edit must not retroactively rewrite the as-run record.
 * Baseline configurations (skill_dir null) leave no trace.
 *
 * Every packaged per-platform binary (`copyTree()`'s own,
 * composition-bound filter excludes them from the copy -- see
 * `composition/run_iteration.ts`'s `realCopyTree`) is replaced by a
 * `binaries.sha256` sidecar recording each excluded file's hash -- the
 * as-run record's one deliberate exception to "the copy IS the record": a
 * binary's PROVENANCE matters here, not megabytes of platform-specific
 * machine code the snapshot has no use for. */
export function snapshotSkills(
  deps: Pick<RunIterationDeps, "fs" | "copyTree">,
  workspace: string,
  configurationSkillDirs: Record<string, string | null>,
): void {
  for (const configuration of Object.keys(configurationSkillDirs).sort()) {
    const skillDir = configurationSkillDirs[configuration];
    if (skillDir === null || skillDir === undefined) continue;

    const dest = join(workspace, "skills-as-run", configuration, basename(skillDir));
    if (deps.fs.existsSync(dest)) continue;
    deps.fs.mkdirSync(dirname(dest), { recursive: true });

    // Stage into a .tmp sibling, then rename into place: dest either exists
    // complete or not at all. An in-process failure cleans the staging dir
    // up; a hard kill (SIGKILL, power loss) can only ever leak the .tmp --
    // cleared and redone here on the next invocation -- so the write-once
    // check above can never pin a truncated record.
    const staging = `${dest}.tmp`;
    rmtreeIgnoreErrors(deps.fs, staging);
    try {
      deps.copyTree(skillDir, staging);
      writeBinariesSidecar(deps.fs, skillDir, staging, findPlatformBinaries(deps.fs, skillDir));
      deps.fs.renameSync(staging, dest);
    } catch (err) {
      rmtreeIgnoreErrors(deps.fs, staging);
      if (deps.fs.existsSync(dest)) continue; // lost a benign rename race to a concurrent invocation
      // Wrapped so main() keeps the documented 0/2 exit-code contract
      // instead of leaking a bare stack trace.
      const message = err instanceof Error ? err.message : String(err);
      throw new UsageError(`failed to snapshot skill for configuration '${configuration}' into ${dest}: ${message}`);
    }
  }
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
  const { cli, workspace, configurationSkillDirs, model, effort, timeout, repoRoot, workers } = options;
  const queue = buildQueue(runbook);

  writeAllEvalMetadata(deps, workspace, runbook);

  const pool = deps.createPool(workers);
  const ctx: ExecuteContext = { cli, workspace, configurationSkillDirs, model, effort, timeout, repoRoot };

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
  const { cli, workspaceBase, configurationSkillDirs, timeout, repoRoot, workers, selfCommand } = options;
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
   * `main()` itself made in the flat script, ahead of `snapshotSkills()`
   * (both the single-workspace and per-combo-workspace branches). Primary
   * adapters never touch fs directly (dependency-rule table), so this is
   * exposed as its own tiny use-case member rather than inlined. */
  ensureWorkspace(workspace: string): void;
  resolveConfigurations(configurations: string[], options: ResolveConfigurationsOptions): Record<string, string | null>;
  snapshotSkills(workspace: string, configurationSkillDirs: Record<string, string | null>): void;
  runBatch(runbook: Record<string, unknown>, options: RunBatchOptions): Promise<RunBatchSummary>;
  runCombos(runbook: Record<string, unknown>, combos: Combo[], options: RunCombosOptions): Promise<Record<string, unknown>[]>;
}
