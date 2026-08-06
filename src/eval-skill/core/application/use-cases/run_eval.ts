/** Use-case: `run_eval`'s side-effecting operations -- `findProjectRoot`
 * (a directory walk over `FileSystemPort`) and `runEval` (the worker-pool
 * trigger-eval run, routed through the `getExecutor` seam). Ported from the
 * flat `run_eval.ts` (behavior-pinned; do not "improve"), rewired so this
 * module never touches `node:fs`/`Bun.*`/`process.*` directly --
 * `composition/run_eval.ts` binds the real adapters and the real executor
 * drivers.
 *
 * **`deps` singleton contract**: the flat script's own `export const deps`
 * has FOUR properties (`getExecutor`, `findProjectRoot`, `parseSkillMd`,
 * `runEval`) -- `tests/run_eval.test.ts` patches all four directly and
 * restores them in an `afterEach`. Only `getExecutor` is actually read from
 * INSIDE this use-case's own function bodies (by `runSingleQuery`, nested
 * inside `runEval`'s worker pool) -- `findProjectRoot` and `runEval` are the
 * other two properties, but neither is read by the other's body (no
 * self-recursion in the pre-migration flat script either), so `RunEvalDeps`
 * below only needs to carry `getExecutor`. `findProjectRoot` here takes a
 * `FileSystemPort` slice directly (never through the mutable singleton --
 * the pre-migration flat script's own `findProjectRoot` body never touched
 * `deps` either) instead of a `deps`-shaped parameter.
 *
 * `composition/run_eval.ts`'s doc comment covers the remaining two
 * properties (`findProjectRoot`, `runEval` on the SINGLETON) -- both are
 * "self-seams": their default binding is composition's OWN bound function of
 * the same name (which in turn calls into this file), not a plain import,
 * so a test overwriting `deps.findProjectRoot`/`deps.runEval` is observed by
 * `main()` (which reads those two properties live, exactly as the
 * pre-migration flat script's own `main()` did). */

import { basename, dirname, join, resolve } from "node:path";
import { pyRepr } from "../../../shared/py";
import type { EnvironmentPort } from "../ports/environment";
import type { FileSystemPort } from "../ports/file-system";
import { CLI_NAMES } from "../services/executors/index";
import type { RunEvalOptions, RunEvalResult, TriggerDriver, TriggerEvalResult } from "../../domain/run_eval";

// ---------------------------------------------------------------------------
// find_project_root

function isDirectory(fs: Pick<FileSystemPort, "statSync">, path: string): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Python's `Path.resolve()` makes a path absolute AND resolves symlinks
 * (canonicalizes it, like `os.path.realpath`); `node:path`'s `resolve()` is
 * purely lexical (`.`/`..` normalization against `process.cwd()`) and never
 * touches the filesystem or dereferences a symlink. On a system where a
 * candidate ancestor is reached through a symlinked path component (e.g.
 * macOS, where `/tmp` and `$TMPDIR` are themselves symlinks into
 * `/private/...`), the two diverge -- `findProjectRoot` would otherwise
 * return a different string than Python's `find_project_root` for the
 * identical real directory.
 *
 * Python's `Path.resolve(strict=False)` (the default) resolves symlinks in
 * every path component that exists and simply appends whatever trailing
 * components don't -- it does NOT fall back to a purely lexical resolve
 * for the whole path the moment any single component is missing. Verified
 * live: a path built from an existing symlinked directory plus a
 * non-existent suffix (`Path(symlinked_dir) / "does-not-exist" /
 * "nested"`) resolves to the symlink target's real path with
 * "does-not-exist/nested" appended -- the symlinked PREFIX is still
 * canonicalized even though the full path doesn't exist. `fs.realpathSync`
 * throws ENOENT for the whole path the instant any component is missing,
 * so this walks up to the deepest existing ancestor, canonicalizes THAT,
 * and reattaches the missing suffix literally (never resolved) to match. */
function resolveCanonical(fs: Pick<FileSystemPort, "realpathSync">, path: string): string {
  const absolute = resolve(path);
  const missingSuffix: string[] = [];
  let current = absolute;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return missingSuffix.length > 0 ? join(real, ...missingSuffix) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        // Reached the filesystem root and even that failed to realpath
        // (e.g. a permissions issue) -- give up and return the lexical
        // resolve rather than looping forever.
        return absolute;
      }
      missingSuffix.unshift(basename(current));
      current = parent;
    }
  }
}

/** `findProjectRoot`'s seam: a `FileSystemPort` slice for the directory
 * walk plus an `EnvironmentPort` slice for the `start ?? process.cwd()`
 * default -- `core/**` may never reference the `process` global directly
 * (machine-enforced purity rule), so the pre-migration flat script's own
 * `process.cwd()` fallback is routed through `EnvironmentPort` instead
 * (same port `core/application/use-cases/run_behavioral.ts`'s
 * `deps.env.currentWorkingDirectory()` already uses for the identical
 * reason). */
export interface FindProjectRootDeps {
  fs: Pick<FileSystemPort, "statSync" | "realpathSync">;
  env: Pick<EnvironmentPort, "currentWorkingDirectory">;
}

/** Port of `find_project_root`: find the selected CLI's nearest
 * project-level skill-discovery root -- the nearest ancestor of `start`
 * (inclusive) whose platform discovery dir (`.agents` for codex, `.claude`
 * otherwise) exists; falls back to the resolved `start` itself when no
 * ancestor has one.
 *
 * The walk is bounded by the repository `start` lives in (followups spec
 * §7): a directory carrying `.git` -- a dir for a normal checkout, a FILE
 * for a linked worktree, hence a bare existence check -- is the last level
 * inspected. Without the bound, a repo lacking its own discovery dir walks
 * past its root and, on a dev machine where `~/GitHub/.claude` or
 * `~/.claude` exists, lands the "project root" in an unrelated project or
 * the home directory. Outside any repository (e.g. a mkdtemp sandbox) the
 * walk still runs to the filesystem root, exactly as before. */
export function findProjectRoot(deps: FindProjectRootDeps, cli: string, start?: string): string {
  if (!(CLI_NAMES as readonly string[]).includes(cli)) {
    throw new Error(`Unknown CLI ${pyRepr(cli)}; expected one of ${CLI_NAMES.join(", ")}`);
  }

  const startResolved = resolveCanonical(deps.fs, start ?? deps.env.currentWorkingDirectory());
  const discoveryDir = cli === "codex" ? ".agents" : ".claude";

  let current = startResolved;
  while (true) {
    if (isDirectory(deps.fs, join(current, discoveryDir))) return current;
    if (pathExists(deps.fs, join(current, ".git"))) break; // repo boundary: never walk out of the repo
    const parent = dirname(current);
    if (parent === current) break; // reached the filesystem root, already checked above
    current = parent;
  }
  return startResolved;
}

/** Existence regardless of type -- `.git` is a directory in a normal
 * checkout but a file in a linked worktree, and either bounds the walk. */
function pathExists(fs: Pick<FileSystemPort, "statSync">, path: string): boolean {
  try {
    fs.statSync(path);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// run_eval

/** `runEval`'s own seam -- only `getExecutor` is read from inside this
 * use-case's call graph (see this module's doc comment for why
 * `findProjectRoot`/`runEval` themselves aren't part of this type). */
export interface RunEvalDeps {
  getExecutor: (name: string) => TriggerDriver;
}

/** Port of `run_single_query`: resolve the platform driver and run one
 * trigger check. Routed through `deps.getExecutor` (never called
 * directly) so a test can fake the driver without spawning a real `claude`/
 * `codex` subprocess -- the same seam pytest exercises one level up (at the
 * `run_eval`/`find_project_root`/`parse_skill_md` boundary), extended here
 * because `run_eval()`'s own body has no pytest coverage at all to mirror
 * (see the flat module's original docstring). */
async function runSingleQuery(
  deps: RunEvalDeps,
  query: string,
  skillName: string,
  skillDescription: string,
  timeout: number,
  cli: string,
  model: string | null,
  effort: string | null,
): Promise<boolean> {
  const driver = deps.getExecutor(cli);
  return driver.runTriggerQuery(query, skillName, skillDescription, timeout, { model, effort });
}

/** Port of `run_eval`: run the full eval set through a bounded worker pool
 * and return the aggregate verdict per query.
 *
 * `numWorkers <= 0` throws with the exact message
 * `concurrent.futures.ProcessPoolExecutor(max_workers=0)` raises in Python
 * (`max_workers must be greater than 0`) -- an uncaught crash in both, not
 * a usage error `main()` catches (Python never wraps the `with
 * ProcessPoolExecutor(...)` construction in a try/except either).
 *
 * Determinism deviation (untested by pytest, which never calls this
 * function -- see the flat module's original docstring): Python aggregates
 * via `query_triggers.items()`, a dict keyed by query TEXT and populated in
 * `as_completed()` COMPLETION order. Both the emitted result order and
 * (for a query text repeated across more than one eval-set entry with
 * different `should_trigger`) which entry's `should_trigger` value wins are
 * therefore timing-dependent and were never pinned down by Python itself.
 * This port instead uses deterministic first-occurrence-in-`evalSet` order
 * for the emitted results and last-occurrence-in-`evalSet` for
 * `should_trigger` -- a reproducible stand-in for behavior Python left
 * undefined, matching the approach
 * `eval-cli/src/core/application/use-cases/run-trigger-eval.ts` already
 * took for the identical reason. */
export async function runEval(deps: RunEvalDeps, options: RunEvalOptions): Promise<RunEvalResult> {
  const {
    evalSet,
    skillName,
    description,
    numWorkers,
    timeout,
    cli,
    runsPerQuery = 1,
    triggerThreshold = 0.5,
    model = null,
    effort = null,
  } = options;

  if (numWorkers <= 0) {
    throw new Error("max_workers must be greater than 0");
  }

  const shouldTriggerByQuery = new Map<string, boolean>();
  const queryOrder: string[] = [];
  for (const item of evalSet) {
    if (!shouldTriggerByQuery.has(item.query)) queryOrder.push(item.query);
    shouldTriggerByQuery.set(item.query, item.should_trigger);
  }

  const tasks: string[] = [];
  for (const item of evalSet) {
    for (let i = 0; i < runsPerQuery; i++) tasks.push(item.query);
  }

  const outcomes: Array<{ ok: boolean; triggered: boolean }> = new Array(tasks.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= tasks.length) return;
      const query = tasks[index]!;
      try {
        const triggered = await runSingleQuery(
          deps,
          query,
          skillName,
          description,
          timeout,
          cli,
          model,
          effort,
        );
        outcomes[index] = { ok: true, triggered };
      } catch (error) {
        // A harness/infrastructure error (crash, timeout) is neither a
        // trigger nor a non-trigger -- it must not be booked as false.
        // Exclude it from the trigger-rate denominator and report it
        // separately so harness noise is never read as a skill result.
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Warning: query errored (excluded from trigger rate): ${message}`);
        outcomes[index] = { ok: false, triggered: false };
      }
    }
  };
  const workerCount = Math.min(numWorkers, Math.max(tasks.length, 1));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const aggByQuery = new Map<string, { triggers: number; runs: number; errors: number }>();
  for (const query of queryOrder) aggByQuery.set(query, { triggers: 0, runs: 0, errors: 0 });
  for (let i = 0; i < tasks.length; i++) {
    const agg = aggByQuery.get(tasks[i]!)!;
    const outcome = outcomes[i]!;
    if (outcome.ok) {
      agg.runs += 1;
      if (outcome.triggered) agg.triggers += 1;
    } else {
      agg.errors += 1;
    }
  }

  const results: TriggerEvalResult[] = queryOrder.map((query) => {
    const agg = aggByQuery.get(query)!;
    const shouldTrigger = shouldTriggerByQuery.get(query)!;
    let triggerRate: number | null = null;
    let verdictPass: boolean | null = null;
    if (agg.runs > 0) {
      triggerRate = agg.triggers / agg.runs;
      verdictPass = shouldTrigger ? triggerRate >= triggerThreshold : triggerRate < triggerThreshold;
    }
    return {
      query,
      should_trigger: shouldTrigger,
      trigger_rate: triggerRate,
      triggers: agg.triggers,
      runs: agg.runs,
      errors: agg.errors,
      pass: verdictPass,
    };
  });

  const summary = {
    total: results.length,
    passed: results.filter((r) => r.pass === true).length,
    failed: results.filter((r) => r.pass === false).length,
    inconclusive: results.filter((r) => r.pass === null).length,
  };

  return { skill_name: skillName, description, cli, results, summary };
}

// ---------------------------------------------------------------------------
// main()'s use-case surface: runbook load, SKILL.md existence probe,
// eval-set JSON load, parseSkillMd (T2 service, wired in by composition),
// findProjectRoot and runEval above (each threaded through composition as a
// LIVE read of the mutable `deps` singleton -- see
// `composition/run_eval.ts`'s doc comment) -- all bundled behind ONE small
// interface so the primary adapter's `createMain(deps)` takes exactly one
// parameter, same shape as every other per-command primary adapter.

export interface RunEvalUseCase {
  /** T2's `loadRunbook` service, wired to the real fs/yaml adapters --
   * always the real implementation (never part of the mutable `deps`
   * singleton either before or after this migration; the pre-migration flat
   * script called it bare, not via `deps.loadRunbook`). */
  loadRunbook(path: string): Record<string, unknown>;
  /** Port of `main`'s `existsSync(join(skillPath, "SKILL.md"))` check. */
  skillMdExists(skillPath: string): boolean;
  /** Port of `main`'s `JSON.parse(readFileSync(args.evalSetPath, "utf-8"))`. */
  readEvalSetFile(path: string): unknown;
  /** T2's `parseSkillMd` service -- a LIVE read of `deps.parseSkillMd`
   * (composition), matching the pre-migration flat script's own
   * `deps.parseSkillMd(skillPath)` call site. */
  parseSkillMd(skillPath: string): [name: string, description: string, content: string];
  /** A LIVE read of `deps.findProjectRoot` (composition's self-seam) --
   * matching the pre-migration flat script's own `deps.findProjectRoot(cli)`
   * call site. */
  findProjectRoot(cli: string, start?: string): string;
  /** A LIVE read of `deps.runEval` (composition's self-seam) -- matching
   * the pre-migration flat script's own `deps.runEval({...})` call site. */
  runEval(options: RunEvalOptions): Promise<RunEvalResult>;
  /** Port of `main`'s runbook-mode `join(process.cwd(), targetSkill)`
   * default (used when `--skill-path` is omitted). `adapters/primary/**`
   * may only import `core/**`/`shared/**` (dependency-rule table) -- no
   * `node:path`, no `process` global -- so this join lives here instead of
   * in the CLI adapter, exactly like every other side effect main() needs. */
  resolveSkillPathFromTarget(targetSkill: string): string;
  /** `--out PATH`'s mkdir+write tail (see `writeEvalOutputFile` below) --
   * an ADDITIVE member (ARCHITECTURE.md § deps singleton contract: every
   * pre-existing `RunEvalUseCase` member above keeps its exact name and
   * behavior). The primary adapter builds `content` itself via
   * `core/domain/run_eval.ts`'s pure `formatEvalOutputFileJson` before
   * calling this -- this method is I/O only, same division of labor as
   * `matrix_report`'s `generateMarkdown` (domain) + `writeReport`
   * (use-case) pair. */
  writeOutputFile(path: string, content: string): void;
}

/** Port of `--out`'s mkdir+write tail: ensure the parent directory exists,
 * then write the already-fully-rendered `content` to `path`. Mirrors
 * `matrix_report`'s identical `writeReport` shape exactly -- I/O only,
 * never touches JSON formatting itself (that's
 * `core/domain/run_eval.ts`'s `formatEvalOutputFileJson`, called by the
 * primary adapter before this). */
export function writeEvalOutputFile(
  fs: Pick<FileSystemPort, "mkdirSync" | "writeFileSync">,
  path: string,
  content: string,
): void {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, content, "utf-8");
}

/** Port of `main`'s local `existsSync(join(skillPath, "SKILL.md"))` check. */
export function skillMdExists(fs: Pick<FileSystemPort, "existsSync">, skillPath: string): boolean {
  return fs.existsSync(join(skillPath, "SKILL.md"));
}

/** Port of `main`'s `JSON.parse(readFileSync(args.evalSetPath, "utf-8"))`. */
export function loadEvalSetFile(fs: Pick<FileSystemPort, "readFileSync">, path: string): unknown {
  return JSON.parse(fs.readFileSync(path, "utf-8"));
}

/** Port of `main`'s runbook-mode `join(process.cwd(), targetSkill)` --
 * `process.cwd()` routed through `EnvironmentPort` (see
 * `FindProjectRootDeps`'s doc comment for why). */
export function resolveSkillPathFromTarget(
  env: Pick<EnvironmentPort, "currentWorkingDirectory">,
  targetSkill: string,
): string {
  return join(env.currentWorkingDirectory(), targetSkill);
}
