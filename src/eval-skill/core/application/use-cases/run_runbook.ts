/** Use-case: `run-runbook` -- the mechanical orchestrator for the
 * SKILL.md § Runbooks pipeline, steps 2–5 (followups spec §9-3).
 *
 * Before this command the pipeline existed only as documentation: six
 * single-responsibility subcommands with zero cross-references, chained by
 * whichever agent executed the runbook. A skipped step (the §9 smoke run
 * lost ALL of step 5 -- review.json/report.html simply never existed) was
 * silent. This orchestrator turns the documented checklist into code:
 * every step runs in order, a failure stops the chain with a non-zero
 * exit, and a review FAIL still produces the report (diagnosis needs it)
 * while failing the overall run.
 *
 * Each step seam takes the SAME argv the documented manual command line
 * takes -- composition binds them to the sibling commands' wired `main`
 * functions, so there is exactly one implementation of every step and
 * `run-runbook` cannot drift from what the docs tell a human to type.
 *
 * Exit code: 0 = every step succeeded and every combo's review verdict is
 * pass; 1 = pipeline completed but at least one review verdict is fail;
 * 2 = a step failed / a review was inconclusive / the runbook is unusable. */

import { basename, join } from "node:path";
import type { FileSystemPort } from "../ports/file-system";
import { MANIFEST_NAME } from "../../domain/freeze_inputs";
import { assertDeclaredCarrier } from "../../domain/run_behavioral";
import { buildCombos, comboWorkspace, type Combo } from "../../domain/run_iteration";
import { UsageError } from "../../../shared/errors";

export interface RunRunbookOptions {
  cli: string;
  /** Runbook YAML path -- passed through verbatim to every step that takes
   * `--runbook`. */
  runbook: string;
  /** Iteration dir (workspace base when the runbook declares a matrix). */
  workspace: string;
  model: string | null;
  effort: string | null;
  timeout: number | null;
  workers: number | null;
  oldSkillDir: string | null;
  repoRoot: string | null;
  stream: boolean;
  /** Grader/reviewer model for both grade-result calls (quality-standards
   * E11 prefers it different from the executor model). */
  graderModel: string | null;
  /** Grader/reviewer reasoning-effort for both grade-result calls -- same
   * role as `graderModel` above, independent knob. */
  graderEffort: string | null;
  /** Force the pipeline on a runbook declaring `executor: subagent` (this
   * orchestrator is the cli carrier); forwarded to run-iteration so the
   * nested step doesn't refuse on its own. */
  overrideExecutor: boolean;
}

export interface RunRunbookDeps {
  fs: Pick<FileSystemPort, "existsSync" | "mkdirSync">;
  loadRunbook: (path: string) => Record<string, unknown>;
  /** One seam per pipeline step, each taking the documented command's own
   * argv (sans program name). Composition binds the sibling commands'
   * wired `main`s. */
  steps: {
    freezeInputs(argv: string[]): Promise<number>;
    runIteration(argv: string[]): Promise<number>;
    gradeResult(argv: string[]): Promise<number>;
    aggregateBenchmark(argv: string[]): Promise<number>;
    matrixReport(argv: string[]): Promise<number>;
    renderReport(argv: string[]): Promise<number>;
  };
}

/** stderr progress line -- mirrors run_iteration's console.error convention
 * so a human tailing the run sees where the pipeline is. */
function announce(step: string, detail: string): void {
  console.error(`[run-runbook] ${step}: ${detail}`);
}

async function runStep(step: string, detail: string, run: () => Promise<number>): Promise<number> {
  announce(step, detail);
  const code = await run();
  if (code !== 0) {
    console.error(`[run-runbook] STOP: ${step} exited ${code} — pipeline halted, later steps NOT run`);
  }
  return code;
}

export async function runRunbook(deps: RunRunbookDeps, options: RunRunbookOptions): Promise<number> {
  const { cli, runbook: runbookPath, workspace } = options;

  let runbook: Record<string, unknown>;
  try {
    runbook = deps.loadRunbook(runbookPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`ERROR: ${message}`);
    return 2;
  }

  // Executor-carrier guard: refuse a subagent-carrier runbook BEFORE
  // freeze-inputs writes anything into the workspace.
  try {
    assertDeclaredCarrier(runbook["executor"], null, options.overrideExecutor);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`ERROR: ${err.message}`);
      return 2;
    }
    throw err;
  }

  const targetSkill = typeof runbook["target_skill"] === "string" ? runbook["target_skill"] : "";
  const skillName = targetSkill !== "" ? basename(targetSkill) : "unknown";

  let combos: Combo[];
  try {
    combos = buildCombos(runbook, cli, options.model, options.effort);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`ERROR: ${err.message}`);
      return 2;
    }
    throw err;
  }
  const hasMatrix = Array.isArray(runbook["matrix"]) && (runbook["matrix"] as unknown[]).length > 0;

  // Step: freeze-inputs -- write before run 1 (fresh workspace), check on a
  // workspace that already carries a manifest. The workspace dir must exist
  // before `write` can put the manifest into it; run-iteration would create
  // it anyway one step later.
  const manifestPath = join(workspace, MANIFEST_NAME);
  let code: number;
  if (deps.fs.existsSync(manifestPath)) {
    code = await runStep("freeze-inputs", "check (manifest present)", () =>
      deps.steps.freezeInputs(["check", "--workspace", workspace]),
    );
  } else {
    deps.fs.mkdirSync(workspace, { recursive: true });
    const paths = [runbookPath];
    if (targetSkill !== "") {
      paths.push(options.repoRoot !== null ? join(options.repoRoot, targetSkill) : targetSkill);
    }
    code = await runStep("freeze-inputs", "write (fresh workspace)", () =>
      deps.steps.freezeInputs(["write", "--workspace", workspace, ...paths]),
    );
  }
  if (code !== 0) return 2;

  // Step: run-iteration -- one command runs every eval × configuration ×
  // repetition (and every matrix combo).
  const runIterationArgv = ["--cli", cli, "--runbook", runbookPath, "--workspace", workspace];
  if (options.model !== null) runIterationArgv.push("--model", options.model);
  if (options.effort !== null) runIterationArgv.push("--effort", options.effort);
  if (options.timeout !== null) runIterationArgv.push("--timeout", String(options.timeout));
  if (options.workers !== null) runIterationArgv.push("--workers", String(options.workers));
  if (options.oldSkillDir !== null) runIterationArgv.push("--old-skill-dir", options.oldSkillDir);
  if (options.repoRoot !== null) runIterationArgv.push("--repo-root", options.repoRoot);
  if (options.stream) runIterationArgv.push("--stream");
  if (options.overrideExecutor) runIterationArgv.push("--override-executor");
  code = await runStep("run-iteration", workspace, () => deps.steps.runIteration(runIterationArgv));
  if (code !== 0) return 2;

  // Step: grade-result run -- recursive from the workspace root, so one
  // call covers every nested combo (SKILL.md § Runbooks step 4).
  const graderFlags: string[] = [];
  if (options.graderModel !== null) graderFlags.push("--model", options.graderModel);
  if (options.graderEffort !== null) graderFlags.push("--effort", options.graderEffort);
  const gradeRunArgv = ["--cli", cli, ...graderFlags, "run", workspace, "--runbook", runbookPath];
  if (options.workers !== null) gradeRunArgv.push("--workers", String(options.workers));
  code = await runStep("grade-result run", workspace, () => deps.steps.gradeResult(gradeRunArgv));
  if (code !== 0) return 2;

  // Steps: per-combo aggregate + review. Reviews never short-circuit the
  // loop -- the runbook-level verdict needs EVERY combo's verdict, and the
  // report renders regardless (a fail without report.html is undiagnosable).
  const comboDirs: Array<[string, Combo]> = hasMatrix
    ? combos.map((combo) => [comboWorkspace(workspace, combo.slug), combo])
    : [[workspace, combos[0] ?? { model: options.model, effort: options.effort, slug: "" }]];

  let worstReview = 0;
  for (const [comboDir, combo] of comboDirs) {
    const aggregateArgv = ["--cli", cli, "--skill-name", skillName];
    if (combo.model !== null) aggregateArgv.push("--executor-model", combo.model);
    if (combo.effort !== null) aggregateArgv.push("--effort", combo.effort);
    aggregateArgv.push(comboDir);
    code = await runStep("aggregate-benchmark", comboDir, () => deps.steps.aggregateBenchmark(aggregateArgv));
    if (code !== 0) return 2;

    // Deliberately NOT runStep: a non-zero review is a verdict, not a
    // pipeline halt -- the loop continues so every combo gets its verdict
    // and the report still renders.
    announce("grade-result review", comboDir);
    // --no-render: this pipeline renders once at the iteration root below;
    // without it, review's own automatic render would duplicate per combo.
    const reviewCode = await deps.steps.gradeResult([
      "--cli", cli, ...graderFlags, "review", comboDir, "--runbook", runbookPath, "--no-render",
    ]);
    if (reviewCode === 1) {
      console.error(`[run-runbook] review verdict: FAIL (${comboDir})`);
    } else if (reviewCode > 1) {
      console.error(`[run-runbook] review verdict: inconclusive/error, exit ${reviewCode} (${comboDir})`);
    }
    worstReview = Math.max(worstReview, reviewCode);
  }

  if (hasMatrix) {
    code = await runStep("matrix-report", workspace, () =>
      deps.steps.matrixReport(["--workspace-base", workspace]),
    );
    if (code !== 0) return 2;
  }

  code = await runStep("render-report", workspace, () =>
    deps.steps.renderReport(["--workspace-base", workspace, "--runbook", runbookPath]),
  );
  if (code !== 0) return 2;

  // 0 = every review passed; 1 = at least one fail; ≥2 = inconclusive.
  return worstReview === 0 ? 0 : worstReview === 1 ? 1 : 2;
}
