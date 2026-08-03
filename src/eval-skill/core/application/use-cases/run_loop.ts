/** Use-case: `run_loop`'s eval+improve orchestration -- the loop over
 * `deps.runEval`/`deps.improveDescription` that tracks history and returns
 * the best description found, plus the small side-effecting helpers
 * `main()` needs (`skillMdExists`, `loadEvalSetFile`). Ported from the flat
 * `run_loop.ts` (behavior-pinned; do not "improve"), rewired so this module
 * never touches `node:fs`/`Bun.*`/`process.*` directly --
 * `composition/run_loop.ts` binds the real adapters and the real
 * `findProjectRoot`/`parseSkillMd`/`runEval`/`improveDescription` bindings
 * (themselves sourced from `composition/run_eval.ts`, `composition/utils.ts`,
 * `composition/improve_description.ts` -- Tasks 13, 2, 9).
 *
 * **`deps` singleton contract**: the flat script's own `export const deps`
 * has SIX properties (`findProjectRoot`, `parseSkillMd`, `runEval`,
 * `improveDescription`, `now`, `openBrowser`) -- `tests/run_loop.test.ts`
 * patches all six directly and restores them in an `afterEach`. Only FOUR
 * of those (`findProjectRoot`, `parseSkillMd`, `runEval`,
 * `improveDescription`) plus `now` are read from INSIDE this use-case's own
 * `runLoop` body (`openBrowser` is `main()`-only -- see
 * `RunLoopUseCase` below) -- so `RunLoopDeps` only needs to carry those
 * five, plus an added `fs` slice for the mid-loop live-report write
 * (`core/**` may never touch `node:fs` directly -- machine-enforced purity
 * rule). `composition/run_loop.ts` passes its ONE mutable `deps` singleton
 * object straight into `runLoop` below BY REFERENCE (not a copy, not a
 * per-property rewrap) -- since none of the properties `runLoop` reads are
 * themselves read by another one of THIS module's own functions (no
 * self-recursion), passing the singleton directly is both simplest and
 * exactly matches the pre-migration flat script's own module-level
 * `deps.<name>(...)` property reads: every call below reads `deps.<name>`
 * fresh at call time, so a test's `deps.<name> = fake` (patching the SAME
 * object `composition/run_loop.ts` passes in here) is observed. */

import { pyRepr } from "../../../shared/py";
import { generateHtml, type ReportData } from "../../domain/generate_report";
import type { EvalResultRow, EvalResults, EvalResultsSummary, ImproveDescriptionOptions } from "../../domain/improve_description";
import type { RunEvalOptions, RunEvalResult, TriggerEvalResult } from "../../domain/run_eval";
import {
  blindHistoryEntry,
  buildSkillMdPath,
  hasConcludedPass,
  maxBy,
  pct,
  splitEvalSet,
  summarizeResults,
  type RunLoopHistoryEntry,
  type RunLoopOptions,
  type RunLoopOutput,
} from "../../domain/run_loop";
import type { CliName } from "../services/executors/index";
import type { FileSystemPort } from "../ports/file-system";

// ---------------------------------------------------------------------------
// injectable side effects -- see this module's doc comment.

/** `runLoop`'s own seam. `cli` on `improveDescription` is typed as the
 * `core/application/services/executors/index.ts`-layer `CliName` (not the
 * bare `string` `findProjectRoot` uses) because `composition/run_loop.ts`'s
 * default binding is `composition/improve_description.ts`'s own bound
 * `improveDescription`, whose `cli` parameter is already narrowed to
 * `CliName` -- under `strictFunctionTypes`, a function typed `(cli: CliName)
 * => ...` is not assignable to a field typed `(cli: string) => ...`
 * (parameters are checked contravariantly), so this field must match that
 * narrower parameter type for the composition wiring to type-check. */
export interface RunLoopDeps {
  fs: Pick<FileSystemPort, "writeFileSync">;
  findProjectRoot: (cli: string, start?: string) => string;
  parseSkillMd: (skillPath: string) => [name: string, description: string, content: string];
  runEval: (options: RunEvalOptions) => Promise<RunEvalResult>;
  improveDescription: (
    skillName: string,
    skillContent: string,
    currentDescription: string,
    evalResults: EvalResults,
    history: Record<string, unknown>[],
    model: string,
    cli: CliName,
    options?: ImproveDescriptionOptions,
  ) => Promise<string>;
  now: () => number;
}

/** `print_eval_stats()`: a precision/recall/accuracy summary line plus one
 * status line per query, all to stderr (verbose-only; never asserted by the
 * ported pytest suite). Touches `console.error` -- unlike
 * `core/domain/run_loop.ts`'s other small formatting helpers, that side
 * effect is why this lives here instead of domain (the "no console" purity
 * rule). */
function printEvalStats(label: string, results: TriggerEvalResult[], elapsedSeconds: number): void {
  const pos = results.filter((r) => r.should_trigger);
  const neg = results.filter((r) => !r.should_trigger);
  const tp = pos.reduce((sum, r) => sum + r.triggers, 0);
  const posRuns = pos.reduce((sum, r) => sum + r.runs, 0);
  const fn = posRuns - tp;
  const fp = neg.reduce((sum, r) => sum + r.triggers, 0);
  const negRuns = neg.reduce((sum, r) => sum + r.runs, 0);
  const tn = negRuns - fp;
  const total = tp + tn + fp + fn;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1.0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1.0;
  const accuracy = total > 0 ? (tp + tn) / total : 0.0;
  console.error(
    `${label}: ${tp + tn}/${total} correct, precision=${pct(precision)} recall=${pct(recall)} accuracy=${pct(accuracy)} (${elapsedSeconds.toFixed(1)}s)`,
  );
  for (const r of results) {
    const status = r.pass === null ? "INCONCLUSIVE" : r.pass ? "PASS" : "FAIL";
    const rateStr = `${r.triggers}/${r.runs}`;
    console.error(`  [${status}] rate=${rateStr} expected=${pyRepr(r.should_trigger)}: ${r.query.slice(0, 60)}`);
  }
}

/** Port of `run_loop()`: run the eval + improvement loop. Matching the
 * pre-migration flat script exactly, the train/test split (domain's
 * `splitEvalSet`) happens INSIDE this function, from the raw
 * `options.evalSet`/`options.holdout` -- never precomputed upstream. */
export async function runLoop(deps: RunLoopDeps, options: RunLoopOptions): Promise<RunLoopOutput> {
  const {
    evalSet,
    skillPath,
    descriptionOverride,
    numWorkers,
    timeout,
    maxIterations,
    runsPerQuery,
    triggerThreshold,
    holdout,
    model,
    cli,
    verbose,
    liveReportPath = null,
    logDir = null,
  } = options;

  const projectRoot = deps.findProjectRoot(cli);
  const [name, originalDescription, content] = deps.parseSkillMd(skillPath);
  let currentDescription = descriptionOverride || originalDescription;

  let trainSet: RunLoopOptions["evalSet"];
  let testSet: RunLoopOptions["evalSet"];
  if (holdout > 0) {
    [trainSet, testSet] = splitEvalSet(evalSet, holdout);
    if (verbose) {
      console.error(`Split: ${trainSet.length} train, ${testSet.length} test (holdout=${holdout})`);
    }
  } else {
    trainSet = evalSet;
    testSet = [];
  }

  const history: RunLoopHistoryEntry[] = [];
  let exitReason = "unknown";

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    if (verbose) {
      console.error(`\n${"=".repeat(60)}`);
      console.error(`Iteration ${iteration}/${maxIterations}`);
      console.error(`Description: ${currentDescription}`);
      console.error("=".repeat(60));
    }

    // Evaluate train + test together in one batch for parallelism.
    const allQueries = [...trainSet, ...testSet];
    const t0 = deps.now();
    const allResults: RunEvalResult = await deps.runEval({
      evalSet: allQueries,
      skillName: name,
      description: currentDescription,
      numWorkers,
      timeout,
      projectRoot,
      cli,
      runsPerQuery,
      triggerThreshold,
      model,
    });
    const evalElapsed = (deps.now() - t0) / 1000;

    // Split results back into train/test by matching queries.
    const trainQuerySet = new Set(trainSet.map((q) => q.query));
    const trainResultList = allResults.results.filter((r) => trainQuerySet.has(r.query));
    const testResultList = allResults.results.filter((r) => !trainQuerySet.has(r.query));

    const trainSummary = summarizeResults(trainResultList);
    const testSummary = testSet.length > 0 ? summarizeResults(testResultList) : null;

    history.push({
      iteration,
      description: currentDescription,
      train_passed: trainSummary.passed,
      train_failed: trainSummary.failed,
      train_inconclusive: trainSummary.inconclusive,
      train_total: trainSummary.total,
      train_results: trainResultList,
      test_passed: testSummary ? testSummary.passed : null,
      test_failed: testSummary ? testSummary.failed : null,
      test_inconclusive: testSummary ? testSummary.inconclusive : null,
      test_total: testSummary ? testSummary.total : null,
      test_results: testSummary ? testResultList : null,
      passed: trainSummary.passed,
      failed: trainSummary.failed,
      total: trainSummary.total,
      results: trainResultList,
    });

    // Write live report if a path was provided.
    if (liveReportPath) {
      const partialOutput: ReportData = {
        original_description: originalDescription,
        cli,
        best_description: currentDescription,
        best_score: "in progress",
        iterations_run: history.length,
        holdout,
        train_size: trainSet.length,
        test_size: testSet.length,
        history,
      };
      deps.fs.writeFileSync(liveReportPath, generateHtml(partialOutput, true, name));
    }

    if (verbose) {
      printEvalStats("Train", trainResultList, evalElapsed);
      if (testSummary) {
        printEvalStats("Test ", testResultList, 0);
      }
    }

    if (trainSummary.inconclusive === trainSummary.total) {
      exitReason = `harness_failure (iteration ${iteration}: every trigger run errored)`;
      break;
    }
    if (trainSummary.failed === 0 && trainSummary.inconclusive === 0) {
      exitReason = `all_passed (iteration ${iteration})`;
      break;
    }

    if (iteration === maxIterations) {
      exitReason = `max_iterations (${maxIterations})`;
      if (verbose) {
        console.error(`\nMax iterations reached (${maxIterations}).`);
      }
      break;
    }

    // Improve the description based on train results.
    if (verbose) {
      console.error(`\nImproving description...`);
    }

    const t1 = deps.now();
    // Strip test scores from history so the improvement model can't see
    // them, and strip inconclusive rows from each entry's results so
    // harness noise from earlier iterations can't steer this rewrite
    // either -- inconclusive queries carry no signal about the
    // description, and rewriting from harness noise is how bad
    // descriptions get shipped.
    const blindedHistory = history.map((h) => blindHistoryEntry(h));
    // `TriggerEvalResult` (run_eval.ts) and `EvalResultRow`/
    // `EvalResultsSummary` (improve_description.ts) are independently
    // authored, structurally-compatible-in-substance types -- every field
    // `EvalResultRow`/`EvalResultsSummary` require is present here -- but
    // improve_description.ts's types carry an explicit `[key: string]:
    // unknown` index signature that TypeScript does not treat a closed
    // interface (no index signature of its own) as automatically
    // satisfying, even when every named property lines up. `as unknown as`
    // documents that this is exactly that interop gap, not a real type
    // hazard.
    const concluded = trainResultList.filter(hasConcludedPass) as unknown as EvalResultRow[];
    const evalResultsForImprove: EvalResults = { results: concluded, summary: trainSummary as unknown as EvalResultsSummary };
    const improveOptions: ImproveDescriptionOptions = { logDir, iteration };

    const newDescription = await deps.improveDescription(
      name,
      content,
      currentDescription,
      evalResultsForImprove,
      blindedHistory,
      model,
      cli,
      improveOptions,
    );
    const improveElapsed = (deps.now() - t1) / 1000;

    if (verbose) {
      console.error(`Proposed (${improveElapsed.toFixed(1)}s): ${newDescription}`);
    }

    currentDescription = newDescription;
  }

  // Find the best iteration by TEST score (or train if no test set).
  let best: RunLoopHistoryEntry;
  let bestScore: string;
  if (testSet.length > 0) {
    best = maxBy(history, (h) => h.test_passed ?? 0);
    bestScore = `${best.test_passed}/${best.test_total}`;
  } else {
    best = maxBy(history, (h) => h.train_passed);
    bestScore = `${best.train_passed}/${best.train_total}`;
  }

  if (verbose) {
    console.error(`\nExit reason: ${exitReason}`);
    console.error(`Best score: ${bestScore} (iteration ${best.iteration})`);
  }

  return {
    cli,
    exit_reason: exitReason,
    original_description: originalDescription,
    best_description: best.description,
    best_score: bestScore,
    best_train_score: `${best.train_passed}/${best.train_total}`,
    best_test_score: testSet.length > 0 ? `${best.test_passed}/${best.test_total}` : null,
    final_description: currentDescription,
    iterations_run: history.length,
    holdout,
    train_size: trainSet.length,
    test_size: testSet.length,
    history,
  };
}

// ---------------------------------------------------------------------------
// main()'s use-case surface: SKILL.md existence probe, eval-set JSON load
// (always the real fs, never part of the mutable `deps` singleton -- same
// convention `core/application/use-cases/run_eval.ts`'s own
// `skillMdExists`/`loadEvalSetFile` already established), plus live reads of
// `deps.parseSkillMd`/`deps.now`/`deps.openBrowser` (the THREE singleton
// properties `main()` itself touches directly, matching the pre-migration
// flat script's own `deps.parseSkillMd(...)`/`deps.now()`/
// `deps.openBrowser(...)` call sites), a couple of small fs-touching
// artifact-writing members, and `runLoop` itself (composition's bound,
// zero-deps-parameter function, which -- per this module's doc comment --
// already reads the CURRENT `deps` singleton live on every call, so no
// extra self-seam wrapping is needed for it specifically).

export interface RunLoopUseCase {
  /** Port of `main`'s `existsSync(join(skillPath, "SKILL.md"))` check. */
  skillMdExists(skillPath: string): boolean;
  /** Port of `main`'s `JSON.parse(readFileSync(args.evalSetPath, "utf-8"))`. */
  readEvalSetFile(path: string): unknown;
  /** A LIVE read of `deps.parseSkillMd` (composition) -- matching the
   * pre-migration flat script's own `deps.parseSkillMd(skillPath)` call site
   * inside `main()` (separate from `runLoop`'s own internal read of the
   * same property). */
  parseSkillMd(skillPath: string): [name: string, description: string, content: string];
  /** A LIVE read of `deps.now` (composition) -- matching `main()`'s own
   * `deps.now()` call sites (auto report-path / results-dir timestamps). */
  now(): number;
  /** A LIVE read of `deps.openBrowser` (composition). */
  openBrowser(url: string): void;
  /** `os.tmpdir()` -- the one platform-specific OS call `main()`'s
   * `--report auto` default needs; `core/**` may never call `node:os`
   * directly (machine-enforced purity rule), so composition binds the real
   * implementation. Always real, never part of the mutable `deps`
   * singleton (no test overrides it). */
  tmpDir(): string;
  /** `writeFileSync(path, data, "utf-8")` -- `main()`'s report/results
   * artifact writes (the placeholder HTML, the final report HTML,
   * results.json). Always real, never part of the mutable `deps` singleton. */
  writeFile(path: string, data: string): void;
  /** `mkdirSync(path, {recursive: true})` -- `main()`'s `--results-dir`
   * directory creation. Always real, never part of the mutable `deps`
   * singleton. */
  ensureDir(path: string): void;
  /** The same `runLoop` as above, already bound to the real `RunLoopDeps`
   * singleton by composition -- the original zero-deps-parameter signature. */
  runLoop(options: RunLoopOptions): Promise<RunLoopOutput>;
}

/** Port of `main`'s local `existsSync(join(skillPath, "SKILL.md"))` check. */
export function skillMdExists(fs: Pick<FileSystemPort, "existsSync">, skillPath: string): boolean {
  return fs.existsSync(buildSkillMdPath(skillPath));
}

/** Port of `main`'s `JSON.parse(readFileSync(args.evalSetPath, "utf-8"))`. */
export function loadEvalSetFile(fs: Pick<FileSystemPort, "readFileSync">, path: string): unknown {
  return JSON.parse(fs.readFileSync(path, "utf-8"));
}
