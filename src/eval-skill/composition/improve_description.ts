/** Composition root for `improve_description.ts`. Wires the real adapters
 * (`Bun.spawn`/`Bun.which` via a composition-local `spawnAndCapture`,
 * `node:fs` via `NodeFileSystem`, the real executor drivers via
 * `composition/executors/`, T2's `parseSkillMd` via `composition/utils.ts`)
 * into `core/application/use-cases/improve_description.ts` and re-exports
 * the flat module's exact public surface (Appendix A: `EvalResultRow`,
 * `EvalResultsSummary`, `EvalResults`, `EvalResultsFile`, `RunResult`,
 * `RunOptions`, `deps`, `resolveCliBinary`, `callCli`,
 * `ImproveDescriptionOptions`, `improveDescription`).
 *
 * **`deps` singleton contract**: `deps` below is THE one mutable object
 * instance -- same property names (`which`, `run`, `getExecutor`) and same
 * default bindings as the pre-migration flat script's own `export const
 * deps` (plus one ADDED property, `fs`, for the transcript-log write; the
 * contract only requires existing properties survive unchanged, not that no
 * new ones are added). This module IS the import path tests use, so
 * `deps.which = fake` (as
 * `tests/improve_description.test.ts` does directly) is visible to every
 * call below: `resolveCliBinary`/`callCli`/`improveDescription` all read
 * `deps.<member>(...)` at call time (never a destructured local), and this
 * file's own bound wrapper functions (`resolveCliBinary`, `callCli`,
 * `improveDescription` below) pass THIS SAME object reference into the core
 * functions on every call -- never a snapshot taken once.
 *
 * **Why the singleton's default bindings live HERE, not in core**: `which`
 * (`Bun.which`) and `run` (`spawnAndCapture`, built on `Bun.spawn`) are
 * platform tech `core/**` is forbidden from touching (machine-enforced --
 * see `tests/architecture/dependency-rule.test.ts`'s Bun/process guard).
 *
 * **`getExecutor`'s default binding** is `composition/executors/index.ts`'s
 * canonical `getExecutor`: the returned driver-module namespaces
 * (`./executors/claude_cli.ts`, `./executors/codex_cli.ts`) structurally
 * satisfy the narrower `CallCliDriver` slice this command reads
 * (`processEnv`/`renderTranscript`), and they are the SAME modules
 * `tests/executors_*.test.ts` import and patch. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { getExecutor } from "./executors/index";
import type { CliName } from "../core/application/services/executors/index";
import {
  callCli as coreCallCli,
  improveDescription as coreImproveDescription,
  loadEvalResults as coreLoadEvalResults,
  loadHistoryFile as coreLoadHistoryFile,
  resolveCliBinary as coreResolveCliBinary,
  skillMdExists as coreSkillMdExists,
  type ImproveDescriptionDeps,
  type ImproveDescriptionUseCase,
} from "../core/application/use-cases/improve_description";
import type {
  EvalResults,
  ImproveDescriptionOptions,
  RunOptions,
  RunResult,
} from "../core/domain/improve_description";
import { parseSkillMd } from "./utils";

export * from "../core/domain/improve_description";

// ---------------------------------------------------------------------------
// spawnAndCapture -- Bun.spawn-based subprocess technology, moved verbatim
// from the pre-migration flat script (platform tech; must live in
// composition, never in core).

/** `subprocess.run(cmd, input=prompt, capture_output=True, text=True,
 * env=..., timeout=...)`: spawn `cmd` (already resolved -- see
 * `resolveCliBinary`), write `inputText` to stdin, capture stdout+stderr in
 * full, and resolve once the child exits. A child still running once
 * `timeoutMs` elapses is killed and this throws -- mirroring Python's
 * `subprocess.TimeoutExpired`, which `_call_cli` does not catch either (it
 * propagates uncaught to `main()`, crashing the process with a nonzero exit,
 * same end result this port gets via an unhandled rejection). Not
 * byte-for-byte the same exception type/message as Python's (no pytest case
 * pins it -- see the task report's Deviations). */
async function spawnAndCapture(cmd: string[], options: RunOptions): Promise<RunResult> {
  const child = Bun.spawn(cmd, {
    env: options.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  try {
    child.stdin.write(options.inputText);
    await child.stdin.end();
  } catch {
    // child exited early / closed its stdin first -- not fatal here, same
    // tolerance as executors/base.ts's launch().
  }

  const stdoutPromise = new Response(child.stdout).text();
  const stderrPromise = new Response(child.stderr).text();

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, options.timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([stdoutPromise, stderrPromise, child.exited]);
    if (timedOut) {
      throw new Error(`Command '${cmd.join(" ")}' timed out after ${options.timeoutMs / 1000} seconds`);
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// THE deps singleton

/** The ONE mutable deps instance -- see this module's doc comment. */
export const deps: ImproveDescriptionDeps = {
  which: (name) => Bun.which(name),
  run: spawnAndCapture,
  getExecutor,
  fs: nodeFileSystem,
};

// ---------------------------------------------------------------------------
// bound API -- exact original (zero-deps-parameter) signatures, closing
// over the singleton above.

export function resolveCliBinary(name: string): string {
  return coreResolveCliBinary(deps, name);
}

export function callCli(prompt: string, model: string | null, cli: CliName, timeoutSeconds?: number): Promise<string> {
  return coreCallCli(deps, prompt, model, cli, timeoutSeconds);
}

export function improveDescription(
  skillName: string,
  skillContent: string,
  currentDescription: string,
  evalResults: EvalResults,
  history: Record<string, unknown>[],
  model: string,
  cli: CliName,
  options?: ImproveDescriptionOptions,
): Promise<string> {
  return coreImproveDescription(deps, skillName, skillContent, currentDescription, evalResults, history, model, cli, options);
}

// ---------------------------------------------------------------------------
// the wired ImproveDescriptionUseCase -- injected into createMain(deps)
// below. `parseSkillMd` is reused from `composition/utils.ts` (T2's
// service, already bound to the real fs/yaml adapters) rather than rewired
// again here -- same binding, no second copy.

export const improveDescriptionMainDeps: ImproveDescriptionUseCase = {
  skillMdExists: (skillPath) => coreSkillMdExists(nodeFileSystem, skillPath),
  loadEvalResults: (path) => coreLoadEvalResults(nodeFileSystem, path),
  loadHistory: (path) => coreLoadHistoryFile(nodeFileSystem, path),
  parseSkillMd,
  improveDescription,
};

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/improve_description";
export const main = createMain(improveDescriptionMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
