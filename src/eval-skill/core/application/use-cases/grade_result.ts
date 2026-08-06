/** Use-case: `grade_result`'s side-effecting operations -- dispatching a
 * fresh headless grader/reviewer process (`dispatch`, behind the pre-existing
 * `getExecutor`/`collectEvents` seams), locating gradeable run directories
 * and their nearest `eval_metadata.json` (`nearestEvalMetadata`,
 * `findRunDirs`, both behind `FileSystemPort`), and the three full
 * sub-flows the flat script called `grade_run`/`cmd_run`/`cmd_review`
 * (`gradeRun`, `cmdRun`, `cmdReview`). Ported from the flat `grade_result.ts`
 * (behavior-pinned; do not "improve"), rewired so this module never touches
 * `node:fs`/`Bun.*` directly -- `composition/grade_result.ts` binds the real
 * deps singleton.
 *
 * `cmdRun`/`cmdReview` keep their original `console.log`/`console.error`
 * calls as bare global calls rather than routing through `OutputPort`/
 * `LoggerPort`: per the migration plan's per-task brief for this command,
 * `gradeRun`/`cmdRun`/`cmdReview` are use-case functions (may be split into
 * several, staying in one file) rather than thin argv/console/exit-code
 * shims in the primary adapter -- their console output is tightly
 * interleaved with per-run/per-gate state that would be awkward to hand off
 * to a primary adapter without duplicating that state. This is allowed by
 * the architecture's own purity rule: `core/**` may not reference
 * `Bun.`/`process.` globals or import `node:*` (beyond `node:path`), but a
 * bare `console.*` call is neither, and the machine-enforced test
 * (`tests/architecture/dependency-rule.test.ts`) only checks for those two
 * globals.
 *
 * **`deps` singleton contract**: `GradeResultDeps` mirrors the flat script's
 * own `deps` object (`getExecutor`, `collectEvents`) exactly, plus two added
 * properties (`fs`, `loadRunbook`) for the filesystem reads/writes and the
 * runbook-gates load that this use-case also needs -- new properties, not
 * renamed/removed ones (the contract only requires existing property names
 * and default bindings survive unchanged). Every function below takes
 * `deps` (or a narrower `Pick<GradeResultDeps, ...>`) as an explicit
 * parameter and reads its members at call time (`deps.getExecutor(...)`,
 * `deps.collectEvents(...)`, `deps.fs.readFileSync(...)`, never a
 * destructured local) -- the composition layer builds the ONE mutable
 * singleton instance and threads the SAME object reference through every
 * call, so a test mutating `deps.getExecutor`/`deps.collectEvents` after
 * import is visible to every subsequent call here, including the internal
 * `dispatch` call inside `gradeRun`/`cmdReview`. No mutable slot lives in
 * core itself -- see `composition/grade_result.ts`'s doc comment for where
 * the singleton object literal actually lives (its defaults touch platform
 * tech: process spawn, executors, fs). */

import { basename, dirname, isAbsolute, join } from "node:path";
import type { DirentLike, FileSystemPort } from "../ports/file-system";
import type { EnvironmentPort } from "../ports/environment";
import type { CollectEventsOptions } from "../services/executors/base";
import { FIXTURE_EXERCISE_DIRNAME } from "../../domain/run_behavioral";
import type { Pool } from "../../domain/run_iteration";
import { pyRepr } from "../../../shared/py";
import {
  DEFAULT_GRADE_WORKERS,
  GRADER_PROMPT_TEMPLATE,
  REVIEW_PROMPT_TEMPLATE,
  isNodeFsError,
  isPlainObject,
  isPyTruthy,
  pathParts,
  pyStr,
  computeGates,
  collectFailures,
  extractJsonBlock,
  findExpectedOutput,
  resolvePrimaryConfig,
  runbookLang,
  skillOverfitCheck,
  finalText,
  gradingCommand,
  runbookGrader,
  type OverfitCheckResult,
  type RunbookGrader,
  validateExpectedOutputComparison,
  validateGrading,
  type DispatchResult,
  type GradeState,
  type ReviewArgs,
  type RunArgs,
} from "../../domain/grade_result";

// ---------------------------------------------------------------------------
// Injectable side-effect seam: pytest monkeypatches `gr.get_executor` and
// `gr.base.collect_events` (attribute assignment on the imported module
// objects); TS's static `import` bindings are read-only, so this module
// routes both through the `deps` object, same workaround already used by
// executors/claude_cli.ts (and Task 9's improve_description.ts) for their
// own equivalent seams.

export interface GradeResultDeps {
  /** ADDED (followups spec §8-2): cwd for resolving the runbook's
   * `target_skill` (a repo-relative path, per the documented "run from the
   * repo root" convention) when `cmdReview` reads the skill text for the
   * mechanical overfit check. Best-effort -- an unresolvable skill makes
   * the check report `checked: false`, never an error. */
  env: Pick<EnvironmentPort, "currentWorkingDirectory">;
  getExecutor: (name: string) => { processEnv(): Record<string, string> | undefined };
  collectEvents: (
    cmd: string[],
    cwd: string,
    timeout: number,
    options?: CollectEventsOptions,
  ) => Promise<[events: unknown[], durationMs: number, exitCode: number | null]>;
  fs: FileSystemPort;
  /** T2's `loadRunbook` service, wired to the real fs/yaml adapters by
   * composition (reused from `composition/utils.ts` -- same binding, no
   * second copy). `cmdReview` calls this when `args.runbook` is given
   * (required input, gates computation); `gradeRun`'s `resolveExpectedOutput`
   * calls it too, when `args.runbook` is given, to resolve the eval's
   * `expected_output` for the additive `expected_output_comparison` field
   * (Pipeline changes item 2) -- same binding, second call site, its own
   * failures handled leniently rather than propagated (see that
   * function's own doc comment). */
  loadRunbook: (path: string) => Record<string, unknown>;
  /** Bounded-concurrency factory for `cmdRun`'s grading loop, injected
   * rather than imported so a test can observe the worker count the way
   * `run_iteration`'s own `createPool` spy does. Composition binds
   * `run_iteration`'s pure `createPool`; there is one implementation, not
   * a second copy. */
  createPool: (maxWorkers: number) => Pool;
}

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

/** Recursively collect every entry (file, directory, or symlink) anywhere
 * under `root` whose basename starts with `run-` — the non-filtering half
 * of `Path.rglob("run-*")`. A REAL directory is always recursed into
 * regardless of whether it itself matched (mirrors rglob walking *into* a
 * matched directory too), but a symlink is NEVER recursed into, even one
 * that resolves to a directory — verified empirically against the real
 * `pathlib.Path.rglob()` (Python 3.9, this repo's version; pre-3.13, before
 * `rglob(..., recurse_symlinks=True)` existed as an opt-in): a `run-*`
 * subdirectory reachable only through a symlinked intermediate directory is
 * never found by `rglob`. A symlink whose OWN basename matches `run-*` is
 * still collected as a leaf entry (rglob matches by name regardless of
 * type; `findRunDirs`' later `isDir` filter follows the symlink to decide
 * whether it's a valid run dir) — only descending *through* it is skipped.
 * A `DirentLike.isDirectory()` never returns true for a symlink (it
 * reflects the directory-entry's own type, not the resolved target —
 * unlike `Path.is_dir()`/`statSync`, which follow symlinks), so omitting a
 * symlink branch entirely is sufficient to reproduce `followlinks=False`-style
 * behavior; no extra `isSymbolicLink()` check is needed here (contrast
 * `freeze_inputs.ts`'s `walkFiles`, which walks *files* and therefore does
 * need to classify a symlink's target). */
function findRunPrefixedEntries(fs: Pick<FileSystemPort, "readdirSync">, root: string): string[] {
  const results: string[] = [];
  function walk(dir: string): void {
    let entries: DirentLike[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.name.startsWith("run-")) {
        results.push(full);
      }
      if (entry.isDirectory()) {
        walk(full);
      }
    }
  }
  walk(root);
  return results;
}

// ---------------------------------------------------------------------------
// Headless CLI dispatch

/** Run one headless grader/reviewer process; returns [parsed, durationMs,
 * error]. Port of `dispatch`. */
export async function dispatch(
  deps: Pick<GradeResultDeps, "getExecutor" | "collectEvents">,
  cliName: string,
  prompt: string,
  cwd: string,
  timeout: number,
  model: string | null,
  effort: string | null = null,
): Promise<DispatchResult> {
  const driver = deps.getExecutor(cliName);
  const [cmd, inputText] = gradingCommand(cliName, prompt, model, effort);
  const [events, durationMs, exitCode] = await deps.collectEvents(cmd, cwd, timeout, {
    env: driver.processEnv(),
    inputText,
  });
  if (exitCode === null) {
    return [null, durationMs, `timed out after ${timeout}s (killed) — harness failure`];
  }
  if (exitCode !== 0) {
    return [null, durationMs, `CLI exited with code ${exitCode} — harness failure`];
  }
  const text = finalText(cliName, events);
  const parsed = extractJsonBlock(text);
  if (parsed === null) {
    const detail = text ? text.slice(-400) : "(empty reply)";
    return [null, durationMs, `no parseable JSON in reply — harness failure. Tail: ${detail}`];
  }
  return [parsed, durationMs, null];
}

// ---------------------------------------------------------------------------
// run: grade run directories

/** Nearest-ancestor eval_metadata.json (mirrors the eval-viewer's
 * discovery), walking from `runDir` up through every ancestor to the
 * filesystem root. Port of `nearest_eval_metadata`.
 *
 * Deliberate, disclosed divergence: the Python original returns whatever
 * `json.loads` decodes, even a non-mapping (list/scalar) — the caller then
 * crashes with an uncaught `AttributeError` on `.get()` a few lines later.
 * That is reachable only via a malformed `eval_metadata.json` (never
 * produced by this pipeline, uncovered by pytest); this port treats a
 * non-mapping decode the same as "not found" instead of propagating a
 * crash, which only changes behavior on that same unreachable-in-practice
 * input. */
export function nearestEvalMetadata(deps: Pick<GradeResultDeps, "fs">, runDir: string): Record<string, unknown> | null {
  let current = runDir;
  while (true) {
    const candidate = join(current, "eval_metadata.json");
    if (isFile(deps.fs, candidate)) {
      try {
        const parsed: unknown = JSON.parse(deps.fs.readFileSync(candidate, "utf-8"));
        return isPlainObject(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/** All run-N directories under root, excluding five snapshot/record trees
 * that can legitimately carry run-* directories of their own without any of
 * them being a gradeable run of THIS workspace: quarantined harness
 * failures, sandbox-base/ execution snapshots, skills-as-run/ snapshots,
 * outputs/_workdir/ stray sweeps (an executor's own nested eval workspace —
 * e.g. an agent-under-test running a fixture benchmark inside its sandbox —
 * rides back there wholesale), and fixture-exercises/ snapshots (evidence of
 * a fixture exercise copied into a real iteration workspace; see
 * FIXTURE_EXERCISE_DIRNAME). Port of `find_run_dirs`.
 *
 * `skills-as-run` stays in the list even though `sandbox-base` supersedes it:
 * iterations recorded before the switch still carry those trees, and dropping
 * the entry would retroactively turn their contents into gradeable runs. */
export function findRunDirs(deps: Pick<GradeResultDeps, "fs">, root: string): string[] {
  const rootBasename = basename(root);
  if (rootBasename.startsWith("run-") && isDir(deps.fs, root)) {
    return [root];
  }
  const matches = findRunPrefixedEntries(deps.fs, root).filter((d) => {
    if (!isDir(deps.fs, d)) return false;
    const parts = pathParts(d);
    return (
      !parts.includes("harness-failures") &&
      !parts.includes("sandbox-base") &&
      !parts.includes("skills-as-run") &&
      !parts.includes("_workdir") &&
      !parts.includes(FIXTURE_EXERCISE_DIRNAME)
    );
  });
  matches.sort();
  return matches;
}

/** Resolve `evalName`'s `expected_output` from `runbookPath`'s eval suite
 * (Pipeline changes item 2) for `gradeRun` to fold into the SAME grading
 * prompt/call -- reuses the exact `deps.loadRunbook` binding `cmdReview`
 * already calls (see this interface member's own doc comment), just from a
 * second call site. Returns `null` -- "no comparison" -- when no runbook was
 * given, `evalName` is blank, the eval isn't listed, it has no
 * `expected_output`, OR `loadRunbook` itself throws.
 *
 * That last case is a deliberate divergence from `cmdReview`'s handling of
 * the SAME dependency: `cmdReview`'s `--runbook` is required input for gate
 * computation, so a bad path/contract violation there must be loud (rethrown
 * fs errors, a reported usage error for contract violations -- see its own
 * comment). Here `--runbook` is a purely-additive companion to a grading
 * flow that already succeeds without it; grading's existing success/failure
 * semantics are frozen, so a broken companion flag must degrade silently
 * (no comparison) rather than newly fail a run that used to grade fine. */
function resolveExpectedOutput(
  deps: Pick<GradeResultDeps, "loadRunbook">,
  runbookPath: string | null | undefined,
  evalName: string,
): string | null {
  if (!runbookPath || !evalName) return null;
  try {
    return findExpectedOutput(deps.loadRunbook(runbookPath), evalName);
  } catch {
    return null;
  }
}

/** Resolve the runbook's `lang` for `gradeRun`'s grader prompt, with the
 * SAME silent-degrade contract as `resolveExpectedOutput` above (and for the
 * same reason): `--runbook` is a purely-additive companion to a grading flow
 * that already succeeds without it, so a broken runbook must degrade to "no
 * language instruction", never newly fail the run. */
function resolveRunbookLang(
  deps: Pick<GradeResultDeps, "loadRunbook">,
  runbookPath: string | null | undefined,
): string | null {
  if (!runbookPath) return null;
  try {
    return runbookLang(deps.loadRunbook(runbookPath));
  } catch {
    return null;
  }
}

/** Resolve the effective grader model/effort: an explicit `--model`/
 * `--effort` always wins (quality-standards E11's override case), resolved
 * independently per key -- one can come from the flag while the other falls
 * back to the runbook. Otherwise falls back to the runbook's declarative
 * `grader` field, with the SAME silent-degrade contract as
 * `resolveRunbookLang` above -- a broken runbook must never newly fail a run
 * that graded fine before this field existed. */
function resolveGrader(
  deps: Pick<GradeResultDeps, "loadRunbook">,
  explicitModel: string | null,
  explicitEffort: string | null,
  runbookPath: string | null | undefined,
): RunbookGrader {
  if (explicitModel !== null && explicitEffort !== null) {
    return { model: explicitModel, effort: explicitEffort };
  }
  let declared: RunbookGrader = { model: null, effort: null };
  if (runbookPath) {
    try {
      declared = runbookGrader(deps.loadRunbook(runbookPath));
    } catch {
      // broken/unreadable runbook: degrade to "no declared grader", same as
      // resolveRunbookLang/resolveExpectedOutput above
    }
  }
  return {
    model: explicitModel !== null ? explicitModel : declared.model,
    effort: explicitEffort !== null ? explicitEffort : declared.effort,
  };
}

/** Grade one run dir. Returns [state, detail]. Port of `grade_run`. */
export async function gradeRun(deps: GradeResultDeps, runDir: string, args: RunArgs): Promise<[GradeState, string]> {
  const gradingPath = join(runDir, "grading.json");
  if (isFile(deps.fs, gradingPath) && !args.regrade) {
    return ["skipped", "grading.json already present (use --regrade to overwrite)"];
  }

  const metadata = nearestEvalMetadata(deps, runDir);
  if (metadata === null) {
    return ["harness_failure", "no eval_metadata.json found in ancestors"];
  }
  const rawExpectations = metadata["expectations"];
  const expectations: string[] =
    Array.isArray(rawExpectations) && rawExpectations.length > 0 ? rawExpectations : [];
  if (expectations.length === 0) {
    return ["harness_failure", "eval_metadata.json has no expectations[] — freeze them before grading"];
  }

  const rawFixtures = metadata["files"];
  const fixtures: string[] = Array.isArray(rawFixtures) && rawFixtures.length > 0 ? rawFixtures : [];
  const evalName = typeof metadata["eval_name"] === "string" ? metadata["eval_name"] : "";
  const expectedOutput = resolveExpectedOutput(deps, args.runbook, evalName);
  const lang = resolveRunbookLang(deps, args.runbook);
  const grader = resolveGrader(deps, args.model, args.effort ?? null, args.runbook);
  const prompt = GRADER_PROMPT_TEMPLATE(
    fixtures.length > 0 ? fixtures.join(", ") : "(none)",
    expectations.map((text) => `- ${text}`).join("\n"),
    expectedOutput,
    lang,
  );
  const [parsed, durationMs, error] = await dispatch(deps, args.cli, prompt, runDir, args.timeout, grader.model, grader.effort);
  if (error !== null) {
    return ["harness_failure", error];
  }
  const [grading, invalid] = validateGrading(parsed!, expectations);
  if (invalid !== null) {
    return ["harness_failure", `grader reply violates contract: ${invalid}`];
  }

  // Deterministic passthrough of executor-produced metrics (grader.md Step 8):
  // copied mechanically, never via the model. Missing metrics stay missing.
  const metricsPath = join(runDir, "outputs", "metrics.json");
  if (isFile(deps.fs, metricsPath)) {
    try {
      grading!["execution_metrics"] = JSON.parse(deps.fs.readFileSync(metricsPath, "utf-8"));
    } catch {
      // malformed/unreadable metrics.json: leave execution_metrics absent
    }
  }

  grading!["grader"] = { cli: args.cli, model: grader.model, effort: grader.effort, duration_ms: durationMs };

  // Additive, always LAST (Pipeline changes item 2): only even inspected
  // when the eval itself defines expected_output -- gated on `expectedOutput`
  // rather than merely on the reply's own shape, so an eval WITHOUT
  // expected_output can never surface a comparison even if a reply
  // spontaneously contained a well-formed-looking block. Never affects
  // status/exit-code semantics: a missing/malformed reply field simply
  // leaves grading.json exactly as it was before this feature existed.
  if (expectedOutput !== null) {
    const comparison = validateExpectedOutputComparison(parsed!);
    if (comparison !== null) {
      grading!["expected_output_comparison"] = comparison;
    }
  }

  deps.fs.writeFileSync(gradingPath, `${JSON.stringify(grading, null, 2)}\n`, "utf-8");
  if (grading!["status"] === "inconclusive") {
    return ["graded", "status=inconclusive (harness fault recorded by grader)"];
  }
  const summary = grading!["summary"] as { passed: number; total: number };
  return ["graded", `${summary.passed}/${summary.total} expectations passed`];
}

/** Port of `cmd_run`. */
export async function cmdRun(deps: GradeResultDeps, args: RunArgs): Promise<number> {
  const runDirs: string[] = [];
  for (const target of args.targets) {
    const found = findRunDirs(deps, target);
    if (found.length === 0) {
      console.error(`Warning: no run-* directories under ${target}`);
    }
    runDirs.push(...found);
  }
  if (runDirs.length === 0) {
    console.error("ERROR: nothing to grade");
    return 2;
  }

  const tagFor: Record<GradeState, string> = { graded: "OK", skipped: "SKIP", harness_failure: "HARNESS-FAILURE" };
  // Every run's grader is an independent process writing its own
  // grading.json, so nothing here is order-dependent -- the loop was
  // serial only because nothing forced it not to be. Two properties the
  // pool must not cost us, split exactly the way run_iteration splits
  // them: progress prints in COMPLETION order (a finished grader reports
  // the moment it finishes, so a long run never withholds a short one's
  // line), while the failure tally folds over the settled array in QUEUE
  // order, where it cannot race.
  const pool = deps.createPool(args.workers ?? DEFAULT_GRADE_WORKERS);
  const states = await Promise.all(
    runDirs.map((runDir) =>
      pool.run(async () => {
        const [state, detail] = await gradeRun(deps, runDir, args);
        console.log(`[${tagFor[state]}] ${runDir}: ${detail}`);
        return state;
      }),
    ),
  );
  const failures = states.filter((state) => state === "harness_failure").length;
  if (failures > 0) {
    console.error(
      `\n${failures} run(s) hit harness failures — repair and re-run; ` +
        "they are inconclusive, never target results.",
    );
    return 2;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// review: gates + improvement suggestions

/** Port of `cmd_review`. */
/** Assemble the §8-2 mechanical overfit check's inputs from the loaded
 * runbook: eval prompts straight from `evals[]`, skill text from
 * `<cwd>/<target_skill>/SKILL.md`. Every missing piece degrades to "nothing
 * to check" (`checked: false`) -- the check is evidence for the reviewer,
 * never a reason a review run can fail. */
function runOverfitCheck(deps: Pick<GradeResultDeps, "fs" | "env">, runbook: Record<string, unknown>): OverfitCheckResult {
  const rawEvals = runbook["evals"];
  const evals = Array.isArray(rawEvals)
    ? rawEvals
        .filter(isPlainObject)
        .map((e) => ({
          eval_name: pyStr(e["eval_name"] ?? e["id"] ?? ""),
          prompt: typeof e["prompt"] === "string" ? e["prompt"] : "",
        }))
        .filter((e) => e.prompt !== "")
    : [];

  let skillText = "";
  const targetSkill = runbook["target_skill"];
  if (typeof targetSkill === "string" && targetSkill.trim() !== "") {
    const skillRoot = isAbsolute(targetSkill) ? targetSkill : join(deps.env.currentWorkingDirectory(), targetSkill);
    const skillMd = join(skillRoot, "SKILL.md");
    if (isFile(deps.fs, skillMd)) {
      try {
        skillText = deps.fs.readFileSync(skillMd, "utf-8");
      } catch {
        skillText = "";
      }
    }
  }
  return skillOverfitCheck(skillText, evals);
}

export async function cmdReview(deps: GradeResultDeps, args: ReviewArgs): Promise<number> {
  const iterationDir = args.iterationDir;
  const benchmarkPath = join(iterationDir, "benchmark.json");
  if (!isFile(deps.fs, benchmarkPath)) {
    console.error(`ERROR: ${benchmarkPath} not found — run aggregate_benchmark first`);
    return 2;
  }
  const benchmark = JSON.parse(deps.fs.readFileSync(benchmarkPath, "utf-8")) as Record<string, unknown>;
  const benchmarkMetadata = isPlainObject(benchmark["metadata"]) ? benchmark["metadata"] : {};
  const benchmarkCli = benchmarkMetadata["cli"] ?? null;
  if (benchmarkCli !== args.cli) {
    console.error(`ERROR: benchmark metadata.cli=${pyRepr(benchmarkCli)}; review was invoked with --cli=${args.cli}`);
    return 2;
  }

  let gatesConfig: Record<string, unknown> = {};
  let reviewLang: string | null = null;
  let declaredGrader: RunbookGrader = { model: null, effort: null };
  let overfitCheck: OverfitCheckResult = skillOverfitCheck("", []);
  if (args.runbook) {
    let runbook: Record<string, unknown>;
    try {
      runbook = deps.loadRunbook(args.runbook);
    } catch (err) {
      // Python's cmd_review only catches ValueError from load_runbook (the
      // schema_version/executor contract violation) -- a missing/unreadable
      // file raises FileNotFoundError/OSError, which is NOT caught there and
      // crashes the whole script (uncaught exception, exit 1, traceback to
      // stderr; verified against the real binary). composition/utils.ts's
      // loadRunbook mirrors that split: a bad path throws the underlying
      // unwrapped Node fs error (see its own doc comment), while a contract
      // violation throws a plain Error with a message. So only a plain
      // (non-fs) Error gets the fixed "ERROR: runbook must use
      // schema_version..." message here; an fs error must be rethrown to
      // crash the same way Python's does, rather than being silently
      // absorbed into a misleading exit 2.
      if (isNodeFsError(err)) {
        throw err;
      }
      console.error("ERROR: runbook must use schema_version: 2 and executor: cli or subagent");
      return 2;
    }
    const rawGates = runbook["gates"];
    gatesConfig = isPyTruthy(rawGates) && isPlainObject(rawGates) ? rawGates : {};
    reviewLang = runbookLang(runbook);
    declaredGrader = runbookGrader(runbook);
    overfitCheck = runOverfitCheck(deps, runbook);
  }
  if (args.minPassRate !== null) {
    gatesConfig = { ...gatesConfig, min_pass_rate: args.minPassRate };
  }
  // Explicit --model/--effort always win (E11 override case), resolved
  // independently per key -- same precedence as --min-pass-rate overriding
  // gates.min_pass_rate above.
  const explicitEffort = args.effort ?? null;
  const grader: RunbookGrader = {
    model: args.model !== null ? args.model : declaredGrader.model,
    effort: explicitEffort !== null ? explicitEffort : declaredGrader.effort,
  };

  const [verdict, gates] = computeGates(benchmark, gatesConfig);
  const runSummary = isPlainObject(benchmark["run_summary"]) ? benchmark["run_summary"] : {};
  // Same resolution as computeGates: delta.primary when present, else the
  // sole configuration of a single-config benchmark (which has no delta
  // block at all) — otherwise the reviewer prompt would silently get
  // "(none)" for failures on every single-config iteration.
  const primary = resolvePrimaryConfig(runSummary) ?? "";
  const failures = collectFailures(benchmark, primary);
  const skillName = "skill_name" in benchmarkMetadata ? benchmarkMetadata["skill_name"] : "unknown";

  const prompt = REVIEW_PROMPT_TEMPLATE({
    skillName: pyStr(skillName),
    gates: JSON.stringify({ verdict, gates }, null, 2),
    summary: JSON.stringify(runSummary, null, 2),
    failures: failures.length > 0 ? JSON.stringify(failures, null, 2) : "(none)",
    analysis: JSON.stringify(isPlainObject(benchmark["analysis"]) ? benchmark["analysis"] : {}, null, 2),
    // Only a non-empty flag list is worth the analyst's attention -- a clean
    // or unchecked result adds nothing to diagnose (review.json records it
    // either way).
    overfit: overfitCheck.flagged.length > 0 ? JSON.stringify(overfitCheck, null, 2) : null,
    lang: reviewLang,
  });
  const [parsed, durationMs, error] = await dispatch(deps, args.cli, prompt, iterationDir, args.timeout, grader.model, grader.effort);
  let suggestions: Record<string, unknown>[] = [];
  let assessment: unknown = "";
  let reviewerError: string | null = null;
  if (error !== null) {
    reviewerError = error;
    console.error(`Warning: reviewer process failed (${error}); verdict stands, no suggestions.`);
  } else {
    assessment = "assessment" in parsed! ? parsed["assessment"] : "";
    const raw = parsed!["suggestions"];
    if (Array.isArray(raw)) {
      suggestions = raw.filter(
        (s): s is Record<string, unknown> => isPlainObject(s) && isPyTruthy(s["suggestion"]),
      );
    }
  }

  const review: Record<string, unknown> = {
    schema_version: 2,
    skill_name: skillName,
    verdict,
    gates,
    assessment,
    suggestions,
    overfit_check: overfitCheck,
    reviewer: { cli: args.cli, model: grader.model, effort: grader.effort, duration_ms: durationMs, error: reviewerError },
  };
  deps.fs.writeFileSync(join(iterationDir, "review.json"), `${JSON.stringify(review, null, 2)}\n`, "utf-8");

  const lines: string[] = [
    `# Review: ${pyStr(skillName)}`,
    "",
    `**Verdict: ${verdict.toUpperCase()}** (mechanical gate check; suggestions are hypotheses)`,
    "",
    "## Gates",
    "",
    "| Gate | Threshold | Observed | Passed |",
    "|---|---|---|---|",
  ];
  for (const gate of gates) {
    const threshold = "threshold" in gate ? pyStr(gate.threshold) : "—";
    lines.push(`| ${gate.name} | ${threshold} | ${pyStr(gate.observed ?? null)} | ${gate.passed ? "yes" : "NO"} |`);
  }
  if (isPyTruthy(assessment)) {
    lines.push("", "## Assessment", "", pyStr(assessment));
  }
  if (overfitCheck.flagged.length > 0) {
    lines.push(
      "",
      "## Skill-overfit check (mechanical n-gram overlap — report-only, human decides)",
      "",
      `Skill text shares ≥${overfitCheck.threshold * 100}% of ${overfitCheck.ngram_size}-word n-grams with these eval prompts:`,
      "",
    );
    for (const flag of overfitCheck.flagged) {
      lines.push(`- **${flag.eval_name}** (overlap ${flag.overlap}): e.g. ${flag.shared_ngram_samples.map((s) => `"${s}"`).join(", ")}`);
    }
  }
  if (suggestions.length > 0) {
    lines.push("", "## Improvement suggestions (hypotheses — validate in a new iteration)", "");
    for (const s of suggestions) {
      const priority = "priority" in s ? pyStr(s["priority"]) : "?";
      const scope = "scope" in s ? pyStr(s["scope"]) : "?";
      lines.push(`- **[${priority}/${scope}]** ${pyStr(s["suggestion"] ?? null)}`);
      for (const key of ["evidence", "expected_impact", "validation"] as const) {
        if (isPyTruthy(s[key])) {
          lines.push(`  - ${key}: ${pyStr(s[key])}`);
        }
      }
    }
  }
  if (reviewerError !== null) {
    lines.push("", `> Reviewer process failed: ${reviewerError}`);
  }
  deps.fs.writeFileSync(join(iterationDir, "review.md"), `${lines.join("\n")}\n`, "utf-8");

  console.log(`Verdict: ${verdict}  (${join(iterationDir, "review.md")})`);
  const exitByVerdict: Record<string, number> = { pass: 0, fail: 1 };
  return exitByVerdict[verdict] ?? 2;
}

// ---------------------------------------------------------------------------
// main()'s use-case surface: bundles the two bound (zero-`deps`-parameter)
// entry points `main` (the primary adapter) calls, same shape as every
// other per-command primary adapter (see `ImproveDescriptionUseCase`).

export interface GradeResultUseCase {
  cmdRun(args: RunArgs): Promise<number>;
  cmdReview(args: ReviewArgs): Promise<number>;
  /** The render-report step `review` chains automatically after its verdict
   * (same argv contract as `render_report`'s `main`). Injected rather than
   * imported so the adapter stays free of sibling-command wiring; suppressed
   * by `review --no-render`. Best-effort by contract: the caller warns on a
   * non-zero exit and never lets it change review's own exit code. */
  renderReport(argv: string[]): Promise<number>;
}
