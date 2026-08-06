/** Composition root for `grade_result.ts`. Wires the real adapters
 * (`node:fs` via `NodeFileSystem`, the real executor drivers via
 * `composition/executors/`, T2's `loadRunbook` via `composition/utils.ts`)
 * into `core/application/use-cases/grade_result.ts` and re-exports the flat
 * module's exact public surface (Appendix A: `deps`, `gradingCommand`,
 * `finalText`, `extractJsonBlock`, `DispatchResult`, `dispatch`,
 * `nearestEvalMetadata`, `findRunDirs`, `GradedExpectation`,
 * `validateGrading`, `RunArgs`, `GradeState`, `gradeRun`, `cmdRun`,
 * `GateVerdict`, `Gate`, `computeGates`, `collectFailures`, `ReviewArgs`,
 * `cmdReview`).
 *
 * **`deps` singleton contract**: `deps` below is THE one mutable object
 * instance -- same property names (`getExecutor`, `collectEvents`) and same
 * default bindings as the pre-migration flat script's own `export const
 * deps` (plus two ADDED properties, `fs` and `loadRunbook`, for the
 * filesystem reads/writes and runbook-gates load `gradeRun`/`cmdRun`/
 * `cmdReview` need; the contract only requires existing properties survive
 * unchanged, not that no new ones are added). This module IS the import
 * path tests use, so `deps.getExecutor = fake`/
 * `deps.collectEvents = fake` (as `tests/grade_result.test.ts` does
 * directly) is visible to every call below: `dispatch`/`gradeRun`/`cmdRun`/
 * `cmdReview` all read `deps.<member>(...)` at call time (never a
 * destructured local), and this file's own bound wrapper functions
 * (`dispatch`, `nearestEvalMetadata`, `findRunDirs`, `gradeRun`, `cmdRun`,
 * `cmdReview` below) pass THIS SAME object reference into the core
 * functions on every call -- never a snapshot taken once.
 *
 * **Why the singleton's default bindings live HERE, not in core**: `fs`
 * (`NodeFileSystem`) and the real spawn/executor machinery underlying
 * `collectEvents` are platform tech `core/**` is forbidden from touching
 * (machine-enforced -- see `tests/architecture/dependency-rule.test.ts`'s
 * Bun/process/node:* guard).
 *
 * **`getExecutor`'s default binding** is `composition/executors/index.ts`'s
 * canonical `getExecutor` (driver-module namespaces structurally satisfy
 * the one-member `processEnv` slice `dispatch` reads); `collectEvents` is
 * bound from `composition/executors/base.ts` -- the exact wired function
 * reference `tests/grade_result.test.ts` imports as `base.collectEvents`. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { systemEnvironment } from "../adapters/secondary/env/system-environment";
import { collectEvents } from "./executors/base";
import { getExecutor } from "./executors/index";
import {
  cmdReview as coreCmdReview,
  cmdRun as coreCmdRun,
  dispatch as coreDispatch,
  findRunDirs as coreFindRunDirs,
  gradeRun as coreGradeRun,
  nearestEvalMetadata as coreNearestEvalMetadata,
  type GradeResultDeps,
  type GradeResultUseCase,
} from "../core/application/use-cases/grade_result";
import type { DispatchResult, GradeState, ReviewArgs, RunArgs } from "../core/domain/grade_result";
import { createPool } from "../core/domain/run_iteration";
import { main as renderReportMain } from "./render_report";
import { loadRunbook } from "./utils";

export * from "../core/domain/grade_result";

// ---------------------------------------------------------------------------
// THE deps singleton

/** The ONE mutable deps instance -- see this module's doc comment. */
export const deps: GradeResultDeps = {
  env: systemEnvironment,
  getExecutor,
  collectEvents,
  fs: nodeFileSystem,
  loadRunbook,
  createPool,
};

// ---------------------------------------------------------------------------
// bound API -- exact original (zero-deps-parameter) signatures, closing
// over the singleton above.

export function dispatch(
  cliName: string,
  prompt: string,
  cwd: string,
  timeout: number,
  model: string | null,
  effort: string | null = null,
): Promise<DispatchResult> {
  return coreDispatch(deps, cliName, prompt, cwd, timeout, model, effort);
}

export function nearestEvalMetadata(runDir: string): Record<string, unknown> | null {
  return coreNearestEvalMetadata(deps, runDir);
}

export function findRunDirs(root: string): string[] {
  return coreFindRunDirs(deps, root);
}

export function gradeRun(runDir: string, args: RunArgs): Promise<[GradeState, string]> {
  return coreGradeRun(deps, runDir, args);
}

export function cmdRun(args: RunArgs): Promise<number> {
  return coreCmdRun(deps, args);
}

export function cmdReview(args: ReviewArgs): Promise<number> {
  return coreCmdReview(deps, args);
}

// ---------------------------------------------------------------------------
// the wired GradeResultUseCase -- passed into createMain(deps) by the root
// shim. Reuses the SAME bound `cmdRun`/`cmdReview` above (no second copy).

export const gradeResultMainDeps: GradeResultUseCase = {
  cmdRun,
  cmdReview,
  // review's automatic post-verdict render -- the same wired sibling `main`
  // run_runbook's composition chains (see its steps wiring).
  renderReport: (argv) => renderReportMain(argv),
};

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/grade_result";
export const main = createMain(gradeResultMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
