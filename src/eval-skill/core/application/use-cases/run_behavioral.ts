/** Use-case: `run_behavioral`'s sandbox/fs orchestration -- writing
 * eval_metadata.json, populating a fresh sandbox (outputs/ + fixtures +
 * skill mount), deriving metrics.json (it reads outputsDir, so it lives
 * here rather than in domain), quarantining harness failures, copying the
 * sandbox back into the workspace, cleanup, and `executeRun` itself (the
 * public, importable entry point a later batch orchestrator calls per
 * (eval, configuration, run) combination). Ported from the flat
 * `run_behavioral.ts` (behavior-pinned; do not "improve"), rewired so this
 * module never touches `node:fs`/`node:child_process`/the wall clock
 * directly -- `composition/run_behavioral.ts` binds the real deps
 * singleton.
 *
 * **`deps` singleton contract (the strictest in this refactor)**:
 * `RunBehavioralDeps` mirrors the flat script's own `deps` object
 * (`getExecutor`, `mkdtemp`, `rmtree`, `sleep`, `writeEvalMetadata`,
 * `copyBack`, `deriveMetrics`, `executeRun`) exactly -- same property names,
 * same default bindings -- plus four ADDED properties (`fs`,
 * `collectEvents`, `env`, `currentEnvironment`) for the file/subprocess/cwd/
 * parent-env access this use-case needs (new properties, not renamed/removed
 * ones -- the contract only
 * requires existing properties survive unchanged). Every function below
 * takes `deps` (or a narrower
 * `Pick<RunBehavioralDeps, ...>`) as an explicit parameter and reads its
 * members at call time (`deps.fs.readFileSync(...)`, `deps.getExecutor(...)`,
 * never a destructured local) -- the composition layer builds the ONE
 * mutable singleton instance and threads the SAME object reference through
 * every call, so a test mutating `deps.executeRun`/`deps.writeEvalMetadata`/
 * `deps.copyBack`/`deps.deriveMetrics` (or the four external seams) after
 * import is visible to every subsequent call, including `executeRun`'s OWN
 * body and a cross-module caller (`run_iteration.ts`'s
 * `runBehavioral.deps.executeRun(...)`/`runBehavioral.deps.writeEvalMetadata(...)`).
 *
 * **Indirection levels are frozen behavior, not a style choice**: the flat
 * script called `deps.writeEvalMetadata(...)`, `deps.mkdtemp(...)`,
 * `deps.getExecutor(...)`, `deps.deriveMetrics(...)`, `deps.copyBack(...)`
 * (self/external seams) at exactly five call sites inside `executeRun`, and
 * called every OTHER helper (`writeHarnessFailure`, `populateSandbox`,
 * `buildPrompt`, `rescueClobberedRootArtifacts`, `eventsToJsonl`,
 * `quarantinePartialRunDir`, `cleanupSandbox`, `collectEvents`) DIRECTLY --
 * never through a `deps.<name>` property, because none of those names were
 * ever properties of the flat script's `deps` object. `executeRun` below
 * preserves that exact map: it reads the five seam properties off its
 * `deps` parameter, and calls every other helper as a plain function
 * (passing `deps` down only so THOSE helpers can reach `fs`/`rmtree`/
 * `sleep`/`collectEvents` -- never as a `deps.<helperName>` property
 * lookup). See `composition/run_behavioral.ts`'s doc comment for the full
 * before/after call-site table and why `executeRun`'s own composition-level
 * binding needs one extra layer of indirection beyond every other seam
 * here. */

import { basename, dirname, join, sep } from "node:path";
import type { EnvironmentPort } from "../ports/environment";
import type { FileSystemPort } from "../ports/file-system";
import type { IdsPort } from "../ports/ids";
import type { ProcessSignalsPort } from "../ports/process-signals";
import { FileNotFoundError, UsageError } from "../../../shared/errors";
import {
  BASELINE_CONFIGURATION,
  buildPrompt,
  buildTiming,
  deriveMetricsClaude,
  deriveMetricsCodex,
  eventsToJsonl,
  eventSummary,
  MOUNT_DIR_NAMES,
  mountDirName,
  toPosixRelative,
  validateFixturePath,
  DEFAULT_TIMEOUT,
  FixtureMissingError,
  FixturePathEscapeError,
  type BehavioralDriver,
  type EvalSpec,
  type ExecuteRunOptions,
  type ExecuteRunResult,
  type HarnessFailureResult,
  type Metrics,
  type WriteHarnessFailureOptions,
} from "../../domain/run_behavioral";
import { PLATFORM_BINARY_RE } from "./run_iteration";

// ---------------------------------------------------------------------------
// Injectable side-effect seam -- see this module's doc comment.

export interface RunBehavioralDeps {
  fs: FileSystemPort;
  /** ADDED (not in the flat script's own `deps`): `process.cwd()`'s
   * ambient-read replacement -- `core/**` may never touch `process.*`
   * directly (purity guard), so `executeRun`'s `repoRoot ?? process.cwd()`
   * default is rewired through this port instead. `platform`/`arch` (Task
   * 6 addition) are the same purity guard applied to `mountSkill()`'s
   * current-host-binary detection. */
  env: Pick<EnvironmentPort, "currentWorkingDirectory" | "platform" | "arch">;
  /** ADDED (followups spec §6): collision-avoidance suffix for the sandbox
   * skill mount's `<skill>-<8hex>` rename -- same port Tier 1's
   * `injectCandidateSkill` already uses for the same purpose. */
  ids: Pick<IdsPort, "shortHexId">;
  /** ADDED (followups spec §1): terminating-signal cleanup for the live
   * sandbox -- registered right after mkdtemp, released once the normal
   * finally-path cleanup has run. The adapter guarantees a single process
   * listener per signal and a non-zero exit after cleanup. */
  signals: Pick<ProcessSignalsPort, "onTerminate">;
  /** ADDED (Critical-1 fix-wave addition): the parent process's own
   * environment-variable snapshot -- `ProcessRunnerPort.currentEnvironment()`
   * (see that port's doc comment for why environment *variables* live there
   * rather than on `EnvironmentPort` above). `executeRun`'s child-env build
   * merges this in whenever `driver.processEnv()` returns `undefined`
   * (codex's driver: it must inherit the parent's environment unchanged --
   * `CODEX_HOME` auth -- so it deliberately never returns an object of its
   * own). Without this fallback, `{ ...undefined, SKILL_FORGE_ROOT }`
   * collapses to `{ SKILL_FORGE_ROOT }` alone, and `Bun.spawn`'s `env`
   * REPLACES the child's environment rather than extending it -- silently
   * dropping HOME/PATH/CODEX_HOME for every codex-executed run. */
  currentEnvironment: () => Record<string, string>;
  getExecutor: (name: string) => BehavioralDriver;
  collectEvents: (
    cmd: string[],
    cwd: string,
    timeout: number,
    options?: { env?: Record<string, string>; inputText?: string; onEvent?: (event: unknown) => void },
  ) => Promise<[events: unknown[], durationMs: number, exitCode: number | null]>;
  mkdtemp: (prefix: string) => string;
  rmtree: (path: string) => void;
  sleep: (seconds: number) => Promise<void>;
  writeEvalMetadata: (workspace: string, evalSpec: EvalSpec) => string;
  copyBack: (sandbox: string, runDir: string, cli: string, fixtureFiles: string[] | null | undefined) => void;
  deriveMetrics: (cli: string, events: unknown[], transcript: string, outputsDir: string) => Metrics;
  executeRun: (options: ExecuteRunOptions) => Promise<ExecuteRunResult>;
}

const SANDBOX_PREFIX = "skf-";

/** Workspace-relative directory holding one runnable sandbox base per
 * configuration. Also a reserved name in grading discovery's skip list --
 * a base can legitimately contain `run-*` paths of a mounted skill's own,
 * and none of them are gradeable runs of this workspace. */
export const SANDBOX_BASE_DIRNAME = "sandbox-base";
// Backoff delays for the sandbox-removal retry helper: 1 initial attempt
// plus one retry after each of these delays (4 tries total). Windows can
// hold a brief file-lock on a just-closed process's temp files, so a bare
// removal can transiently fail right after the child exits.
const SANDBOX_RETRY_DELAYS = [0.5, 1, 2];
// Harness-written artifacts that land at the sandbox root (outside
// outputs/); used both to write them and, in copyBack(), to recognize them
// as expected (not stray).
const ROOT_ARTIFACT_NAMES = ["events.jsonl", "transcript.md", "timing.json"];

// ---------------------------------------------------------------------------
// fs-backed local helpers (module-private; not part of the flat script's
// public surface either).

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

/** Every FILE (never a directory) under `root`, as absolute paths, sorted
 * for deterministic iteration order -- mirrors `sorted(root.rglob("*"))`
 * filtered to `is_file()`. Empty when `root` doesn't exist (or isn't a
 * directory), matching this module's other directory walks. */
function walkFiles(fs: Pick<FileSystemPort, "statSync" | "readdirSync">, root: string): string[] {
  if (!isDir(fs, root)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const parentPath = (entry as unknown as { parentPath?: string; path?: string }).parentPath ?? (entry as unknown as { path?: string }).path ?? root;
    out.push(join(parentPath, entry.name));
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// eval_metadata.json

/** Write `<workspace>/<eval_name>/eval_metadata.json` if absent; never
 * overwrites an existing one (later runs of the same eval must not let a
 * since-edited eval-suite entry retroactively change what an already-run
 * iteration was graded against). Renames id -> eval_id (schemas.md
 * eval_metadata.json contract; the downstream aggregator/viewer read
 * eval_id, never id). Returns the metadata file's path. */
export function writeEvalMetadata(deps: Pick<RunBehavioralDeps, "fs">, workspace: string, evalSpec: EvalSpec): string {
  const evalDir = join(workspace, evalSpec.eval_name);
  deps.fs.mkdirSync(evalDir, { recursive: true });
  const metadataPath = join(evalDir, "eval_metadata.json");
  if (deps.fs.existsSync(metadataPath)) {
    return metadataPath;
  }

  const metadata: Record<string, unknown> = {
    eval_id: evalSpec.id,
    eval_name: evalSpec.eval_name,
    type: evalSpec.type ?? null,
    prompt: evalSpec.prompt ?? null,
    expectations: evalSpec.expectations ?? null,
    files: evalSpec.files ?? null,
  };
  if ("priority" in evalSpec) {
    metadata.priority = evalSpec.priority;
  }

  deps.fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + "\n", "utf-8");
  return metadataPath;
}

// ---------------------------------------------------------------------------
// sandbox population

/** Task 2/5's build matrix's `<platform>-<arch>` binary-name suffix
 * (`PLATFORMS` in `package_skill.ts`) for each Node-reported
 * `process.platform`/`process.arch` value this port cares about. */
const PLATFORM_ID_BY_NODE_PLATFORM: Record<string, string> = { darwin: "darwin", linux: "linux", win32: "windows" };
const ARCH_ID_BY_NODE_ARCH: Record<string, string> = { arm64: "arm64", x64: "x64" };

/** The CURRENT host's `<platform>-<arch>` binary-name suffix (e.g.
 * `"darwin-arm64"`), or `null` when either the platform or the arch isn't
 * one the build matrix produces at all -- in which case every packaged
 * per-platform binary is excluded from the sandbox copy (there is no
 * matching binary to keep regardless). */
function currentPlatformBinaryId(platform: string, arch: string): string | null {
  const platformId = PLATFORM_ID_BY_NODE_PLATFORM[platform];
  const archId = ARCH_ID_BY_NODE_ARCH[arch];
  return platformId && archId ? `${platformId}-${archId}` : null;
}

/** True when `source` (a path `fs.cpSync`'s per-entry filter is walking)
 * must be EXCLUDED from the sandbox copy: it is a packaged per-platform
 * platform binary (`PLATFORM_BINARY_RE` against the basename, sitting
 * directly under a `bin/` directory) that does NOT name
 * `currentPlatformId` -- or `currentPlatformId` is `null` (host off the
 * build matrix entirely), in which case every such binary is excluded. The
 * CURRENT host's own binary is deliberately KEPT: a packaged skill mounted
 * into a sandbox must still be runnable there (unlike
 * `run_iteration.ts`'s `snapshotSkills()`, which excludes ALL of them --
 * a snapshot is provenance, not runtime). */
function isOffPlatformBinary(source: string, currentPlatformId: string | null): boolean {
  const name = basename(source);
  if (!PLATFORM_BINARY_RE.test(name)) return false;
  if (basename(dirname(source)) !== "bin") return false;
  if (currentPlatformId === null) return true;
  return !name.endsWith(`-${currentPlatformId}`) && !name.endsWith(`-${currentPlatformId}.exe`);
}

/** Copy each files[] entry from repo_root into the sandbox, preserving its
 * given relative path. Every entry is containment-validated FIRST, before
 * any entry is copied -- a violating entry means NOTHING from the whole
 * list is written, not just the violating one (the same treatment a
 * runbook file itself gets: never partially trust untrusted input). Throws
 * FixturePathEscapeError or FixtureMissingError (not caught here -- the
 * caller decides how to turn that into a harness failure) naming the exact
 * entry that didn't resolve. */
export function copyFixtures(deps: Pick<RunBehavioralDeps, "fs">, files: string[], repoRoot: string, sandbox: string): void {
  for (const relPath of files) {
    validateFixturePath(relPath, repoRoot, sandbox);
  }

  for (const relPath of files) {
    const src = join(repoRoot, relPath);
    if (!isFile(deps.fs, src)) {
      throw new FixtureMissingError(relPath);
    }
    const dest = join(sandbox, relPath);
    deps.fs.mkdirSync(dirname(dest), { recursive: true });
    deps.fs.copyFileSync(src, dest);
  }
}

/** Mount (copy, never symlink) one skill directory into the sandbox's
 * discovery root, or create that root empty for a baseline run. Both
 * configurations get the SAME mountDirName(cli) top-level directory --
 * presence of skills/<name> inside it is the only difference -- so
 * downstream copyBack's stray detection doesn't need to special-case
 * baseline vs. with-skill runs. */
export function mountSkill(deps: Pick<RunBehavioralDeps, "fs" | "env" | "ids">, sandbox: string, cli: string, skillDir: string | null): void {
  const root = join(sandbox, mountDirName(cli));
  if (skillDir === null) {
    deps.fs.mkdirSync(root, { recursive: true });
    return;
  }
  const skillsDir = join(root, "skills");
  deps.fs.mkdirSync(skillsDir, { recursive: true });
  const currentPlatformId = currentPlatformBinaryId(deps.env.platform(), deps.env.arch());
  // <skill>-<8hex> rename (followups spec §6, design §3/§5): the sandboxed
  // CLI also reads the USER's global skill roots, and safe-mode covers only
  // the baseline arm -- a global skill sharing the candidate's name could
  // silently shadow the mount. The suffix makes the mount collision-free
  // AND turns its appearance in a transcript into positive invocation
  // evidence. Frontmatter `name:` is rewritten to match because discovery
  // keys off frontmatter, not the directory basename.
  const mountedName = `${basename(skillDir)}-${deps.ids.shortHexId()}`;
  const mountPoint = join(skillsDir, mountedName);
  // dereference: true matches Python's shutil.copytree(symlinks=False)
  // default -- a symlink inside the skill dir is copied as the FILE it
  // points to, not as a link (Node's cpSync otherwise preserves symlinks,
  // which would let a sandboxed skill mount carry a link back out to
  // wherever it pointed on the host, breaking hermeticity). Same rationale
  // applies to every other cpSync call in this module (copyBack,
  // writeHarnessFailure, quarantinePartialRunDir). filter (Task 6
  // addition): excludes every packaged per-platform binary except the
  // CURRENT host's own -- see `isOffPlatformBinary`'s doc comment.
  deps.fs.cpSync(skillDir, mountPoint, {
    recursive: true,
    dereference: true,
    filter: (source) => !isOffPlatformBinary(source, currentPlatformId),
  });
  rewriteFrontmatterName(deps, join(mountPoint, "SKILL.md"), mountedName);
}

/** Rewrite the mounted copy's SKILL.md frontmatter `name:` to the suffixed
 * mount name. Tolerant by design: no SKILL.md, no leading frontmatter
 * block, or no `name:` line each mean "leave the copy byte-identical" --
 * the rename still holds at the directory level, and a skill the validator
 * would reject anyway is not this function's problem to fix. */
function rewriteFrontmatterName(deps: Pick<RunBehavioralDeps, "fs">, skillMdPath: string, mountedName: string): void {
  if (!isFile(deps.fs, skillMdPath)) return;
  const text = deps.fs.readFileSync(skillMdPath, "utf-8");
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (frontmatter === null) return;
  const body = frontmatter[1]!;
  const rewritten = body.replace(/^name:.*$/m, `name: ${mountedName}`);
  if (rewritten === body) return;
  deps.fs.writeFileSync(skillMdPath, text.replace(body, rewritten), "utf-8");
}

/** Absolute path of one configuration's sandbox-base inside `workspace`.
 * Keyed by configuration, not just skill name, for the same reason the
 * as-run record was: `old_skill` and `new_skill` are two DIFFERENT
 * directories that usually share a basename, so a single shared base could
 * only ever hold one of them. */
export function sandboxBaseDir(workspace: string, configuration: string): string {
  return join(workspace, SANDBOX_BASE_DIRNAME, configuration);
}

/** Mint one write-once, directly-runnable sandbox base per configuration:
 * `<workspace>/sandbox-base/<configuration>/<mountDir>/skills/<name>/`.
 *
 * Only the discovery root the RUNNING cli reads is minted. Carrying both
 * would double the copy for no benefit and, worse, feed `copyBack`'s stray
 * sweep a whole mounted skill (binary included) for the root the run never
 * touched.
 *
 * Unlike the as-run record this replaces, the copy KEEPS the current host's
 * own per-platform binary: this tree is the runtime, not provenance, and a
 * mounted skill whose § CLI resolution finds no binary is a skill that
 * cannot run its own CLI inside the sandbox. Every OTHER platform's binary
 * is still excluded -- they are dead weight there.
 *
 * A baseline configuration (`skillDir === null`) mints the discovery root
 * EMPTY. It is tempting to give it the same content as its paired
 * with-skill configuration and rely on `--safe-mode` to ignore it, but
 * safe-mode only stops the skill being LOADED -- an agent that explores its
 * cwd can still read `SKILL.md` outright, which would quietly contaminate
 * the very measurement the baseline exists to provide.
 *
 * Write-once and atomic, same contract as the record it replaces: an
 * existing base is never overwritten (a mid-iteration edit must not
 * retroactively rewrite what ran), and the copy is staged into a `.tmp`
 * sibling and renamed into place, so a base either exists complete or not
 * at all. */
export function mintSandboxBase(
  deps: Pick<RunBehavioralDeps, "fs" | "env" | "ids">,
  workspace: string,
  cli: string,
  configurationSkillDirs: Record<string, string | null>,
): void {
  const currentPlatformId = currentPlatformBinaryId(deps.env.platform(), deps.env.arch());

  for (const configuration of Object.keys(configurationSkillDirs).sort()) {
    const dest = sandboxBaseDir(workspace, configuration);
    if (deps.fs.existsSync(dest)) continue;

    const staging = `${dest}.tmp`;
    try {
      deps.fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      // a leftover .tmp from a hard-killed mint; recreated below regardless
    }

    try {
      const skillsDir = join(staging, mountDirName(cli), "skills");
      deps.fs.mkdirSync(skillsDir, { recursive: true });
      const skillDir = configurationSkillDirs[configuration];
      if (skillDir !== null && skillDir !== undefined) {
        // Same <skill>-<8hex> rename mountSkill applies (spec §6) -- minted
        // once per base, so every run of a configuration shares one suffix
        // and the base stays the literal as-run mount content.
        const mountedName = `${basename(skillDir)}-${deps.ids.shortHexId()}`;
        const mountPoint = join(skillsDir, mountedName);
        deps.fs.cpSync(skillDir, mountPoint, {
          recursive: true,
          dereference: true,
          copyOnWrite: true,
          filter: (source) => !isOffPlatformBinary(source, currentPlatformId),
        });
        rewriteFrontmatterName(deps, join(mountPoint, "SKILL.md"), mountedName);
      }
      deps.fs.mkdirSync(dirname(dest), { recursive: true });
      deps.fs.renameSync(staging, dest);
    } catch (err) {
      try {
        deps.fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        // best-effort
      }
      if (deps.fs.existsSync(dest)) continue; // lost a benign rename race
      const message = err instanceof Error ? err.message : String(err);
      throw new UsageError(`failed to mint sandbox base for configuration '${configuration}' into ${dest}: ${message}`);
    }
  }
}

/** base copy + outputs/ + fixtures, in that order. The base goes down FIRST
 * so a declared fixture is a difference layer on top of it, never
 * underneath. Deliberately never touches the runbook file, expected_output,
 * or expectations -- the blinding invariant (only the eval's
 * prompt/files/skill are visible to the executor process). */
export function populateSandbox(
  deps: Pick<RunBehavioralDeps, "fs" | "env" | "ids">,
  sandbox: string,
  cli: string,
  evalSpec: EvalSpec,
  baseDir: string | null,
  skillDir: string | null,
  repoRoot: string,
): void {
  if (baseDir !== null && deps.fs.existsSync(baseDir)) {
    // copyOnWrite: the base is copied once per run and a skill mount is
    // mostly a packaged binary. Reflinking keeps that near-free where the
    // filesystem supports it, and degrades to a real copy where it doesn't
    // -- either way the sandbox is independent, so a run that edits its own
    // mounted skill cannot reach back into the shared base.
    deps.fs.cpSync(baseDir, sandbox, { recursive: true, dereference: true, copyOnWrite: true });
  } else {
    // No minted base. `run-behavioral` is a documented standalone command
    // with its own `--skill-dir`, and it has no iteration workspace to mint
    // one into -- so it keeps mounting directly, exactly as before.
    mountSkill(deps, sandbox, cli, skillDir);
  }
  deps.fs.mkdirSync(join(sandbox, "outputs"), { recursive: true });
  copyFixtures(deps, evalSpec.files ?? [], repoRoot, sandbox);
}

// ---------------------------------------------------------------------------
// metrics.json derivation -- the outputsDir read (files_created) is why
// this assembly lives here rather than in domain; the two per-CLI event
// parsers themselves are pure and imported from domain.

/** Sorted POSIX-relative paths of files under outputsDir, excluding the
 * harness-written metrics.json itself (it isn't "created" content -- it's
 * the metrics record ABOUT the created content). */
function filesCreated(fs: Pick<FileSystemPort, "statSync" | "readdirSync">, outputsDir: string): string[] {
  if (!isDir(fs, outputsDir)) return [];
  const metricsPath = join(outputsDir, "metrics.json");
  const paths = walkFiles(fs, outputsDir)
    .filter((p) => p !== metricsPath)
    .map((p) => toPosixRelative(outputsDir, p));
  return paths.sort();
}

/** metrics.json contract (schemas.md sec metrics.json): tool_calls,
 * total_tool_calls, total_steps, files_created, errors_encountered,
 * output_chars, transcript_chars. Call BEFORE writing metrics.json into
 * outputsDir (so files_created can't see it). */
export function deriveMetrics(
  deps: Pick<RunBehavioralDeps, "fs">,
  cli: string,
  events: unknown[],
  transcript: string,
  outputsDir: string,
): Metrics {
  const parts = cli === "codex" ? deriveMetricsCodex(events) : deriveMetricsClaude(events);
  return {
    tool_calls: parts.toolCalls,
    total_tool_calls: parts.totalToolCalls,
    total_steps: parts.totalSteps,
    files_created: filesCreated(deps.fs, outputsDir),
    errors_encountered: parts.errorsEncountered,
    output_chars: parts.outputChars,
    transcript_chars: transcript.length,
  };
}

// ---------------------------------------------------------------------------
// harness failure

/** Quarantine whatever partial evidence exists under harness-failures/
 * instead of ever touching the normal run dir. Safe to call with only
 * `reason` (e.g. a pre-spawn failure with no cmd/sandbox yet). */
export function writeHarnessFailure(
  deps: Pick<RunBehavioralDeps, "fs">,
  workspace: string,
  evalName: string,
  configuration: string,
  runNumber: number,
  reason: string,
  options: WriteHarnessFailureOptions = {},
): HarnessFailureResult {
  const { cmd = null, exitCode = null, durationMs = null, events = null, sandbox = null } = options;

  const failureDir = join(workspace, "harness-failures", `${evalName}-${configuration}-run-${runNumber}`);
  deps.fs.mkdirSync(failureDir, { recursive: true });

  const note =
    [
      `reason: ${reason}`,
      `cmd: ${cmd !== null ? JSON.stringify(cmd) : "N/A"}`,
      `exit_code: ${exitCode !== null ? exitCode : "N/A"}`,
      `duration_ms: ${durationMs !== null ? durationMs : "N/A"}`,
    ].join("\n") + "\n";
  deps.fs.writeFileSync(join(failureDir, "note.txt"), note, "utf-8");

  if (events && events.length > 0) {
    deps.fs.writeFileSync(join(failureDir, "events.jsonl"), eventsToJsonl(events), "utf-8");
  }

  if (sandbox !== null) {
    const sandboxOutputs = join(sandbox, "outputs");
    if (isDir(deps.fs, sandboxOutputs)) {
      deps.fs.cpSync(sandboxOutputs, join(failureDir, "outputs"), { recursive: true, dereference: true });
    }
    // transcript.md/timing.json may already exist in the sandbox (e.g. an
    // unexpected failure mid copy-back, after the harness had already
    // written them there) -- quarantine them too rather than leaving them
    // stranded in the sandbox that's about to be deleted. (events.jsonl
    // isn't handled here: the `events` list above is always the complete,
    // authoritative source for it.)
    for (const name of ["transcript.md", "timing.json"]) {
      const src = join(sandbox, name);
      if (isFile(deps.fs, src)) {
        deps.fs.copyFileSync(src, join(failureDir, name));
      }
    }
  }

  return { status: "harness_failure", failure_dir: failureDir, reason };
}

// ---------------------------------------------------------------------------
// copy-back

/** If the executor already created a file at the sandbox root with the
 * same name as a harness-written root artifact (events.jsonl,
 * transcript.md, timing.json), move it aside BEFORE the harness writes its
 * own file there -- otherwise that write would silently clobber the
 * executor's content. The rescue destination is outputs/_workdir/ inside
 * the SANDBOX (not the eventual run dir): since outputs/ is copied back
 * wholesale, nesting the rescue there means it rides along automatically
 * without copyBack needing to know about it separately. */
export function rescueClobberedRootArtifacts(deps: Pick<RunBehavioralDeps, "fs">, sandbox: string): void {
  for (const name of ROOT_ARTIFACT_NAMES) {
    const src = join(sandbox, name);
    if (isFile(deps.fs, src)) {
      const workdir = join(sandbox, "outputs", "_workdir");
      deps.fs.mkdirSync(workdir, { recursive: true });
      deps.fs.renameSync(src, join(workdir, name));
    }
  }
}

/** Move the sandbox's harness-written artifacts into the run dir, then
 * sweep anything else the executor created outside outputs/ (a stray) into
 * outputs/_workdir/ preserving its FULL sandbox-relative path -- nothing
 * silently dropped, at any depth. The mount tree (.claude/ or .agents/),
 * each fixture's EXACT copied path, and the harness's own root artifacts
 * are recognized as expected and skipped -- but everything else, including
 * files that merely happen to share a fixture's top-level directory, is
 * swept (a fixture at runbooks/fixtures/x.txt does not blanket-exempt the
 * whole runbooks/ tree).
 *
 * Deviation: `fixtureFiles` entries are compared as their raw (POSIX-
 * separated) strings, not normalized the way Python's `Path(f).as_posix()`
 * would collapse a leading "./" -- untested by pytest (the eval-suite
 * contract's own fixture paths are always clean, e.g.
 * "runbooks/fixtures/x.txt") so not chased further; see the task report. */
export function copyBack(
  deps: Pick<RunBehavioralDeps, "fs">,
  sandbox: string,
  runDir: string,
  cli: string,
  fixtureFiles: string[] | null | undefined,
): void {
  deps.fs.mkdirSync(runDir, { recursive: true });
  deps.fs.cpSync(join(sandbox, "outputs"), join(runDir, "outputs"), { recursive: true, dereference: true });
  for (const name of ROOT_ARTIFACT_NAMES) {
    deps.fs.copyFileSync(join(sandbox, name), join(runDir, name));
  }

  const skipTopLevel = new Set<string>([...MOUNT_DIR_NAMES, "outputs"]);
  const exactFixturePaths = new Set((fixtureFiles ?? []).map((f) => f.split(sep).join("/")));
  const rootArtifactPaths = new Set(ROOT_ARTIFACT_NAMES);

  const workdirRoot = join(runDir, "outputs", "_workdir");
  for (const entry of walkFiles(deps.fs, sandbox)) {
    const rel = toPosixRelative(sandbox, entry);
    const topLevel = rel.split("/")[0]!;
    if (skipTopLevel.has(topLevel)) continue; // under the mount tree or outputs/ (already copied wholesale)
    if (exactFixturePaths.has(rel) || rootArtifactPaths.has(rel)) continue;
    const dest = join(workdirRoot, rel);
    deps.fs.mkdirSync(dirname(dest), { recursive: true });
    deps.fs.copyFileSync(entry, dest);
  }
}

// ---------------------------------------------------------------------------
// cleanup

/** Windows-safe removal: 1 initial attempt + a retry after each of
 * SANDBOX_RETRY_DELAYS (a just-exited child's temp files can stay
 * transiently locked). Returns the last error on total failure, null on
 * success. Never throws -- shared by cleanupSandbox() and the
 * partial-run_dir quarantine on an unexpected mid-copy-back failure. */
async function rmtreeWithRetry(deps: Pick<RunBehavioralDeps, "rmtree" | "sleep">, path: string): Promise<Error | null> {
  let lastError: Error | null = null;
  const attempts = SANDBOX_RETRY_DELAYS.length + 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      deps.rmtree(path);
      return null;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < SANDBOX_RETRY_DELAYS.length) {
        await deps.sleep(SANDBOX_RETRY_DELAYS[attempt]!);
      }
    }
  }
  return lastError;
}

/** Remove the sandbox with a Windows-safe retry. keepSandbox=true skips
 * removal entirely (for debugging a run by hand). Final failure after all
 * retries is a stderr warning, never a throw -- a leaked temp dir is not a
 * reason to fail the run whose result was otherwise good. */
export async function cleanupSandbox(deps: Pick<RunBehavioralDeps, "rmtree" | "sleep">, sandbox: string, keepSandbox: boolean): Promise<void> {
  if (keepSandbox) {
    console.error(`kept sandbox: ${sandbox}`);
    return;
  }

  const lastError = await rmtreeWithRetry(deps, sandbox);
  if (lastError !== null) {
    console.error(`Warning: failed to remove sandbox ${sandbox}: ${lastError}`);
  }
}

/** When an unexpected exception strikes mid copy-back, runDir may already
 * hold partial content (e.g. outputs/ copied but a later step failed).
 * Rescue whatever is there into the failure dir, then remove runDir --
 * leaving it behind would permanently block a retry of the same run_number
 * behind an unrelated "run dir already exists" harness failure, masking
 * the real cause. */
export async function quarantinePartialRunDir(
  deps: Pick<RunBehavioralDeps, "fs" | "rmtree" | "sleep">,
  runDir: string,
  failureDir: string,
): Promise<void> {
  if (!deps.fs.existsSync(runDir)) return;
  deps.fs.cpSync(runDir, join(failureDir, "run_dir"), { recursive: true, dereference: true });
  const error = await rmtreeWithRetry(deps, runDir);
  if (error !== null) {
    console.error(`Warning: failed to remove partial run dir ${runDir}: ${error}`);
  }
}

// ---------------------------------------------------------------------------
// executeRun -- the public, importable entry point

/** Run one (eval, configuration, run_number) combination hermetically.
 *
 * Returns `{status: "ok", run_dir: <string>}` or
 * `{status: "harness_failure", failure_dir: <string>, reason: <string>}`.
 *
 * Indirection map (see this module's doc comment): `deps.writeEvalMetadata`,
 * `deps.mkdtemp`, `deps.getExecutor`, `deps.deriveMetrics`, `deps.copyBack`
 * are the five late-bound seam reads; `writeHarnessFailure`,
 * `populateSandbox`, `buildPrompt`, `rescueClobberedRootArtifacts`,
 * `eventsToJsonl`, `quarantinePartialRunDir`, `cleanupSandbox`,
 * `deps.collectEvents` are called directly (the last one is a plain
 * property read on the ADDED `collectEvents` member -- never patched by a
 * test, so its indirection level carries no frozen-behavior weight, unlike
 * the five seams above). */
export async function executeRun(deps: RunBehavioralDeps, options: ExecuteRunOptions): Promise<ExecuteRunResult> {
  const {
    cli,
    evalSpec,
    configuration,
    workspace,
    runNumber,
    skillDir = null,
    model = null,
    effort = null,
    timeout = DEFAULT_TIMEOUT,
    keepSandbox = false,
    repoRoot = null,
    stream = false,
  } = options;

  const resolvedRepoRoot = repoRoot ?? deps.env.currentWorkingDirectory();
  const evalName = evalSpec.eval_name;

  deps.writeEvalMetadata(workspace, evalSpec);

  const runDir = join(workspace, evalName, configuration, `run-${runNumber}`);
  if (deps.fs.existsSync(runDir)) {
    // Checked before any sandbox is created or any CLI spawned: a
    // collision here means the caller asked to re-run a run_number that
    // already completed, and the fix is a different run_number, not a
    // wasted (real, billed) executor invocation.
    return writeHarnessFailure(deps, workspace, evalName, configuration, runNumber, "run dir already exists");
  }

  const sandbox = deps.mkdtemp(SANDBOX_PREFIX);
  // Spec §1: a SIGTERM/SIGINT mid-run removes the sandbox instead of
  // leaking it into $TMPDIR (the adapter then exits non-zero). Released in
  // the finally below -- after cleanupSandbox the path may be reused by an
  // unrelated future mkdtemp, and the handler must never touch it again.
  const releaseSignalCleanup = deps.signals.onTerminate(() => deps.rmtree(sandbox));
  try {
    try {
      populateSandbox(
        deps,
        sandbox,
        cli,
        evalSpec,
        sandboxBaseDir(workspace, configuration),
        skillDir,
        resolvedRepoRoot,
      );
    } catch (err) {
      if (err instanceof FixtureMissingError || err instanceof FixturePathEscapeError) {
        return writeHarnessFailure(deps, workspace, evalName, configuration, runNumber, err.message, { sandbox });
      }
      throw err;
    }

    const prompt = buildPrompt(evalSpec);
    const driver: BehavioralDriver = deps.getExecutor(cli);
    const [cmd, inputText] = driver.behavioralCommand(prompt, sandbox, {
      model,
      effort,
      safeMode: configuration === BASELINE_CONFIGURATION,
    });

    // --stream: a live tap on the event stream, observability only -- every
    // sink failure is contained here so it can never change a run's outcome.
    // The live file sits NEXT TO the future run dir (a file, so grading's
    // findRunDirs -- which keeps only directories -- never mistakes it for a
    // run) and uses events.jsonl's own serialization; it is removed after a
    // successful copy-back and deliberately kept on failure, where it may be
    // the only surviving event record. The stderr lines carry the run's
    // identity because --num-workers interleaves runs on one stream.
    let livePath: string | null = null;
    let onEvent: ((event: unknown) => void) | undefined;
    if (stream) {
      const liveDir = join(workspace, evalName, configuration);
      livePath = join(liveDir, `run-${runNumber}.live.jsonl`);
      const label = `${evalName}/${configuration}/run-${runNumber}`;
      let appendFailed = false;
      try {
        deps.fs.mkdirSync(liveDir, { recursive: true });
      } catch {
        // fall through -- the per-event append below reports the failure once
      }
      onEvent = (event) => {
        try {
          deps.fs.appendFileSync(livePath!, eventsToJsonl([event]));
        } catch (err) {
          if (!appendFailed) {
            appendFailed = true;
            const error = err instanceof Error ? err : new Error(String(err));
            console.error(`[${label}] live event file write failed: ${error.message}`);
          }
        }
        const summary = eventSummary(event);
        if (summary !== null) {
          console.error(`[${label}] ${summary}`);
        }
      };
    }

    let events: unknown[];
    let durationMs: number;
    let exitCode: number | null;
    try {
      [events, durationMs, exitCode] = await deps.collectEvents(cmd, sandbox, timeout, {
        // `driver.processEnv() ?? deps.currentEnvironment()`: codex's driver
        // returns `undefined` here (it must inherit the parent's environment
        // unchanged -- CODEX_HOME auth), and `Bun.spawn`'s `env` REPLACES
        // the child's environment rather than extending it, so spreading
        // `undefined` alone would silently drop HOME/PATH/CODEX_HOME for
        // every codex-executed run -- falling back to the real parent
        // snapshot keeps full inheritance for that case, matching claude's
        // driver, which already returns its own (already-filtered) object
        // and never hits the fallback.
        //
        // SKILL_FORGE_ROOT always wins over anything that snapshot already
        // carries under that name (spread order is deliberate): the agent
        // in a sandboxed run resolves the CLI to the repo's TypeScript
        // source through this variable (SKILL.md § CLI resolution step 2),
        // so it needs a live, resolved repo root, never a stale value some
        // other layer set.
        env: { ...(driver.processEnv() ?? deps.currentEnvironment()), SKILL_FORGE_ROOT: resolvedRepoRoot },
        inputText,
        onEvent,
      });
    } catch (err) {
      // FileNotFoundError (shared/errors.ts) -- `deps.collectEvents` throws
      // it the same way the flat script's bare `collectEvents` import did
      // (that import was `FileNotFoundError as BaseFileNotFoundError` from
      // `executors/base.ts`, which re-exported this exact class from
      // `shared/errors.ts` -- same identity, imported directly here since
      // `core/application/**` may import `shared/**`).
      if (err instanceof FileNotFoundError) {
        return writeHarnessFailure(deps, workspace, evalName, configuration, runNumber, err.message, { cmd, sandbox });
      }
      throw err;
    }

    if (exitCode === null) {
      return writeHarnessFailure(
        deps, workspace, evalName, configuration, runNumber,
        `timed out after ${timeout}s (killed)`,
        { cmd, exitCode, durationMs, events, sandbox },
      );
    }
    if (exitCode !== 0) {
      return writeHarnessFailure(
        deps, workspace, evalName, configuration, runNumber,
        `CLI exited with code ${exitCode}`,
        { cmd, exitCode, durationMs, events, sandbox },
      );
    }

    // From here on (transcript render through copy_back) any unexpected
    // exception must still come back as the normal harness_failure dict,
    // never propagate -- this is the last stretch that touches the
    // filesystem before declaring success, so it's exactly where a
    // disk/permissions/bug surprise is most likely and least excusable to
    // crash the whole run over.
    try {
      const transcript = driver.renderTranscript(events);
      rescueClobberedRootArtifacts(deps, sandbox);
      deps.fs.writeFileSync(join(sandbox, "events.jsonl"), eventsToJsonl(events), "utf-8");
      deps.fs.writeFileSync(join(sandbox, "transcript.md"), transcript, "utf-8");

      const metrics = deps.deriveMetrics(cli, events, transcript, join(sandbox, "outputs"));
      deps.fs.writeFileSync(join(sandbox, "outputs", "metrics.json"), JSON.stringify(metrics, null, 2) + "\n", "utf-8");

      // `driver.extractUsage(events)` returns `unknown` (see
      // `BehavioralDriver`'s doc comment for why); cast through it the same
      // way the flat script did (`usage as unknown as Record<string, unknown>`).
      const usage = driver.extractUsage(events) as Record<string, unknown>;
      const timing = buildTiming(usage, durationMs, model, effort, cli);
      deps.fs.writeFileSync(join(sandbox, "timing.json"), JSON.stringify(timing, null, 2) + "\n", "utf-8");

      deps.copyBack(sandbox, runDir, cli, evalSpec.files);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const result = writeHarnessFailure(
        deps, workspace, evalName, configuration, runNumber,
        `unexpected error while finalizing run artifacts: ${error.constructor?.name ?? "Error"}: ${error.message}`,
        { cmd, exitCode, durationMs, events, sandbox },
      );
      await quarantinePartialRunDir(deps, runDir, result.failure_dir);
      return result;
    }

    // The run's events now live in runDir/events.jsonl; the live mirror is
    // redundant. Best-effort removal -- a leftover live file must never fail
    // an otherwise successful run.
    if (livePath !== null) {
      try {
        deps.fs.rmSync(livePath, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return { status: "ok", run_dir: runDir };
  } finally {
    try {
      await cleanupSandbox(deps, sandbox, keepSandbox);
    } finally {
      releaseSignalCleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// main()'s use-case surface: the operations the primary adapter needs
// beyond pure argv parsing -- loading evals[] (via T2's runbook service or
// a plain eval-set file read) and the bound `executeRun` seam. Same shape
// as every other per-command primary adapter (see `GradeResultUseCase`/
// `AggregateBenchmarkUseCase`).

export interface RunBehavioralUseCase {
  /** T2's `loadRunbook` service, wired to the real fs/yaml adapters by
   * `composition/utils.ts` -- reused, not re-bound here. Throws the same
   * shapes `loadRunbook` always has (a Node fs error carrying `.code` for a
   * missing file, a plain Error for a validation failure). */
  loadRunbook(path: string): Record<string, unknown>;
  /** Port of `main`'s `readFileSync(args.evalSet, "utf-8")` for the
   * `--eval-set` path. */
  readTextFile(path: string): string;
  /** The `executeRun` seam, read LATE-BOUND off the composition `deps`
   * singleton at call time (`(options) => deps.executeRun(options)`) --
   * NOT the plain bound `executeRun` export -- so a test patching
   * `rb.deps.executeRun` after this use-case object was built is still
   * observed by `main()`. See `composition/run_behavioral.ts`'s doc
   * comment for why this one member needs that extra hop while every
   * other member of this interface is an ordinary bound function. */
  executeRun(options: ExecuteRunOptions): Promise<ExecuteRunResult>;
}
