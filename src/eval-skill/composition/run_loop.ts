/** Composition root for `run_loop.ts` -- the most cross-module-wired
 * composition file in this port (Task 15, last of the per-command tasks).
 * Wires the real adapters (`NodeFileSystem`, `node:os`'s `tmpdir`,
 * `Bun.spawn`/`process.platform` for the browser-open) AND three sibling
 * compositions' already-bound functions
 * (`composition/run_eval.ts`'s `findProjectRoot`/`runEval`,
 * `composition/utils.ts`'s `parseSkillMd`, `composition/improve_description.ts`'s
 * `improveDescription`) into `core/application/use-cases/run_loop.ts` and
 * re-exports the flat module's exact public surface (Appendix A:
 * `PassResult`, `EvalTally`, `summarizeResults`, `splitEvalSet`, `deps`,
 * `RunLoopHistoryEntry`, `RunLoopOutput`, `RunLoopOptions`, `runLoop`, `main`
 * -- `main` assembled in the CLI-entry section below).
 *
 * **`deps` singleton contract**: `deps` below is THE one mutable object
 * instance -- same SIX property names (`findProjectRoot`, `parseSkillMd`,
 * `runEval`, `improveDescription`, `now`, `openBrowser`) and same default
 * bindings as the pre-migration flat script's own `export const deps`, PLUS
 * one ADDED property (`fs`) the layered use-case needs for its mid-loop live
 * report write (the contract only requires existing properties survive
 * unchanged, not that no new ones are added -- same pattern
 * `composition/run_iteration.ts`/`composition/improve_description.ts`
 * already established for their own singletons).
 * This module IS the import path tests use, so
 * `deps.findProjectRoot = fake` / `deps.parseSkillMd = fake` /
 * `deps.runEval = fake` / `deps.improveDescription = fake` / `deps.now =
 * fake` / `deps.openBrowser = fake` (as `tests/run_loop.test.ts` does
 * directly, patching all six in its `afterEach`) is visible to every call
 * below.
 *
 * **Cross-module wiring (the acceptance core of this task)**:
 * `findProjectRoot`/`runEval` default to `composition/run_eval.ts`'s OWN
 * bound exports (the exact same function references tests import from
 * `composition/run_eval.ts`) -- NOT a reconstruction. Likewise
 * `parseSkillMd` defaults to `composition/utils.ts`'s bound export (T2) and
 * `improveDescription` defaults to `composition/improve_description.ts`'s
 * bound export (T9). Unlike `composition/run_eval.ts`'s own
 * `findProjectRoot`/`runEval` (which are "self-seams" -- composition's OWN
 * function, reconstructed locally, happening to also be the default `deps`
 * value), these four are plain imports of ANOTHER module's already-bound
 * function: this file introduces no additional indirection layer for them.
 *
 * **`runLoop`'s own "no self-seam needed" property**: `runLoop` below
 * passes THIS module's `deps` singleton straight into `coreRunLoop` BY
 * REFERENCE (never copied into a new object) -- since `runLoop` is not
 * itself a `deps` property (there is no `deps.runLoop`), the plain bound
 * export below already reads the CURRENT `deps` object at every call with
 * no risk of bypassing a test's patched property, exactly like
 * `composition/run_iteration.ts`'s `resolveConfigurations`/`runBatch`/etc.
 * By contrast, `runLoopMainDeps`'s `parseSkillMd`/`now`/`openBrowser`
 * members (used by `main()`, NOT by `runLoop` itself) DO need the
 * "self-seam" `(x) => deps.x(...)` live-closure wrapping -- `main()` reads
 * those three singleton properties directly, exactly as the pre-migration
 * flat script's own `main()` body did, so a test's `deps.now = fake` /
 * `deps.openBrowser = fake` (patched AFTER `runLoopMainDeps` was built) must
 * still be observed.
 *
 * **Why `now`/`openBrowser`'s real bindings, and `tmpDir`, live HERE, not in
 * core**: `Date.now()`, `Bun.spawn`/`process.platform` (the browser-open
 * command), and `node:os`'s `tmpdir()` are platform tech `core/**` is
 * forbidden from touching (machine-enforced -- see
 * `tests/architecture/dependency-rule.test.ts`'s Bun/process/node:* guard). */

import { tmpdir } from "node:os";
import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import {
  loadEvalSetFile as coreLoadEvalSetFile,
  runLoop as coreRunLoop,
  skillMdExists as coreSkillMdExists,
  type RunLoopDeps,
  type RunLoopUseCase,
} from "../core/application/use-cases/run_loop";
import type { RunLoopOptions, RunLoopOutput } from "../core/domain/run_loop";
import { improveDescription } from "./improve_description";
import { findProjectRoot, runEval } from "./run_eval";
import { parseSkillMd } from "./utils";

export * from "../core/domain/run_loop";

// ---------------------------------------------------------------------------
// realOpenBrowser -- Bun.spawn/process.platform-based subprocess technology,
// moved verbatim from the pre-migration flat script (platform tech; must
// live in composition, never in core).

function realOpenBrowser(url: string): void {
  const platform = process.platform;
  if (platform === "darwin") {
    Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
  } else if (platform === "win32") {
    Bun.spawn(["cmd", "/c", "start", "", url], { stdout: "ignore", stderr: "ignore" });
  } else {
    Bun.spawn(["xdg-open", url], { stdout: "ignore", stderr: "ignore" });
  }
}

// ---------------------------------------------------------------------------
// THE deps singleton

/** The ONE mutable deps instance -- see this module's doc comment. */
export const deps: {
  fs: RunLoopDeps["fs"];
  findProjectRoot: typeof findProjectRoot;
  parseSkillMd: typeof parseSkillMd;
  runEval: typeof runEval;
  improveDescription: typeof improveDescription;
  now: () => number;
  openBrowser: (url: string) => void;
} = {
  fs: nodeFileSystem,
  findProjectRoot,
  parseSkillMd,
  runEval,
  improveDescription,
  now: () => Date.now(),
  openBrowser: realOpenBrowser,
};

// ---------------------------------------------------------------------------
// bound API -- exact original (zero-deps-parameter) signature, closing over
// the singleton above. `deps` (7 properties) structurally satisfies
// `RunLoopDeps` (6 properties: `fs`, `findProjectRoot`, `parseSkillMd`,
// `runEval`, `improveDescription`, `now` -- `openBrowser` is extra and
// ignored by `coreRunLoop`, exactly as it's `main()`-only in the
// pre-migration flat script too), so the singleton is passed straight
// through, by reference -- see this module's doc comment.

export function runLoop(options: RunLoopOptions): Promise<RunLoopOutput> {
  return coreRunLoop(deps, options);
}

// ---------------------------------------------------------------------------
// the wired RunLoopUseCase -- passed into createMain(deps) by the root
// shim. `parseSkillMd`/`now`/`openBrowser` are deliberately LIVE closures
// over `deps`, not the plain bound exports above -- see this module's doc
// comment for why `main()` needs that. `skillMdExists`/`readEvalSetFile`/
// `tmpDir`/`writeFile`/`ensureDir` are always the real (fs/os) adapters --
// never part of the mutable `deps` singleton, matching
// `composition/run_eval.ts`'s identical convention for its own
// `skillMdExists`/`readEvalSetFile`.

export const runLoopMainDeps: RunLoopUseCase = {
  skillMdExists: (skillPath) => coreSkillMdExists(nodeFileSystem, skillPath),
  readEvalSetFile: (path) => coreLoadEvalSetFile(nodeFileSystem, path),
  parseSkillMd: (skillPath) => deps.parseSkillMd(skillPath),
  now: () => deps.now(),
  openBrowser: (url) => deps.openBrowser(url),
  tmpDir: () => tmpdir(),
  writeFile: (path, data) => nodeFileSystem.writeFileSync(path, data, "utf-8"),
  ensureDir: (path) => nodeFileSystem.mkdirSync(path, { recursive: true }),
  runLoop,
};

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/run_loop";
export const main = createMain(runLoopMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
