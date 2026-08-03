/** Use-case: `improve_description`'s side-effecting operations --
 * `resolveCliBinary`/`callCli` (PATH resolution + subprocess spawn, both
 * behind the pre-existing `which`/`run`/`getExecutor` seams) and
 * `improveDescription` (prompt build + CLI call + optional transcript log
 * write, the latter behind `FileSystemPort`). Ported from the flat
 * `improve_description.ts` (behavior-pinned; do not "improve"), rewired so
 * this module never touches `Bun.*`/`node:fs` directly --
 * `composition/improve_description.ts` binds the real deps singleton.
 *
 * **`deps` singleton contract**: `ImproveDescriptionDeps` mirrors the flat
 * script's own `deps` object (`which`, `run`, `getExecutor`) exactly, plus
 * an added `fs` slice for the transcript-log write (a new property, not a
 * renamed/removed one -- the contract only requires existing property names
 * and default bindings survive unchanged). Every function below takes
 * `deps` as an explicit parameter and reads its members at call time
 * (`deps.which(...)`, never a destructured local) -- the composition layer
 * builds the ONE mutable singleton instance and threads the SAME object
 * reference through every call, so a test mutating `deps.which` after
 * import is visible to every subsequent call here. No mutable slot lives in
 * core itself -- see `composition/improve_description.ts`'s doc comment for
 * where the singleton object literal actually lives (its defaults touch
 * platform tech: process spawn, env, executors).
 *
 * `resolveCliBinary`/`callCli`/`improveDescription` here take `deps` as
 * their FIRST parameter, unlike the flat script's own zero-deps-parameter
 * signatures -- `composition/improve_description.ts` re-exports each under
 * the exact original signature, closing over the singleton so callers never
 * see the parameter. */

import { join } from "node:path";
import type { FileSystemPort } from "../ports/file-system";
import type { CliName } from "../services/executors/index";
import { FileNotFoundError } from "../../../shared/errors";
import {
  buildPrompt,
  extractDescription,
  finalResponse,
  parseEvents,
  toPythonJson,
  type CallCliDriver,
  type EvalResults,
  type EvalResultsFile,
  type ImproveDescriptionOptions,
  type RunOptions,
  type RunResult,
} from "../../domain/improve_description";

// ---------------------------------------------------------------------------
// resolveCliBinary / callCli / improveDescription

export interface ImproveDescriptionDeps {
  which: (name: string) => string | null;
  run: (cmd: string[], options: RunOptions) => Promise<RunResult>;
  getExecutor: (name: string) => CallCliDriver;
  fs: Pick<FileSystemPort, "mkdirSync" | "writeFileSync">;
}

/** Resolve `name` on PATH before it is ever spawned as a subprocess.
 *
 * Mirrors executors/base.ts's `launch()`: a bare spawn call with just the
 * CLI's name (e.g. "claude") relies on the OS's own executable lookup,
 * which does not consult PATHEXT on Windows -- an npm-installed CLI there
 * is a `.cmd`/`.exe` shim that a bare spawn(["claude", ...]) would silently
 * fail to find. Throws FileNotFoundError naming the missing CLI, matching
 * `launch()`'s message verbatim, when `name` isn't on PATH. */
export function resolveCliBinary(deps: Pick<ImproveDescriptionDeps, "which">, name: string): string {
  const resolved = deps.which(name);
  if (resolved === null) {
    throw new FileNotFoundError(`${name} CLI not found on PATH`);
  }
  return resolved;
}

/** Run the selected headless CLI with the prompt on stdin.
 *
 * Prompt goes over stdin (not argv) because it embeds the full SKILL.md
 * body and can easily exceed comfortable argv length. `timeoutSeconds`
 * mirrors Python's `timeout: int = 300` default. */
export async function callCli(
  deps: ImproveDescriptionDeps,
  prompt: string,
  model: string | null,
  cli: CliName,
  timeoutSeconds = 300,
): Promise<string> {
  let cmd: string[];
  if (cli === "claude") {
    cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose"];
    if (model) cmd.push("--model", model);
  } else {
    cmd = ["codex", "exec"];
    if (model) cmd.push("--model", model);
    cmd.push("--json", "--ephemeral", "-s", "read-only", "--skip-git-repo-check", "-");
  }

  // Resolved BEFORE getExecutor()/deps.run() -- an unresolvable CLI is a
  // usage error, not a reason to do any of that other work first.
  const resolved = resolveCliBinary(deps, cmd[0]!);
  cmd = [resolved, ...cmd.slice(1)];

  const driver = deps.getExecutor(cli);
  const result = await deps.run(cmd, {
    inputText: prompt,
    env: driver.processEnv(),
    timeoutMs: timeoutSeconds * 1000,
  });
  if (result.exitCode !== 0) {
    throw new Error(`${cli} CLI exited ${result.exitCode}\nstderr: ${result.stderr}`);
  }
  const text = finalResponse(cli, parseEvents(result.stdout), driver);
  if (!text) {
    throw new Error(`${cli} CLI returned no model response`);
  }
  return text;
}

/** Call the selected CLI to improve the description based on eval results.
 * Builds the prompt, makes the CLI call (with one automatic retry when the
 * model blows past the prompt's stated 1024-character hard limit), logs the
 * transcript when a log dir is given, and returns the extracted description
 * text. Required params are positional (matching Python's positional/
 * required-keyword split); the three optional keyword-only params
 * (`test_results`, `log_dir`, `iteration`) are bundled into `options`,
 * matching this port's established convention for optional trailing
 * parameters (see e.g. claude_cli.ts's `TriggerQueryOptions`). */
export async function improveDescription(
  deps: ImproveDescriptionDeps,
  skillName: string,
  skillContent: string,
  currentDescription: string,
  evalResults: EvalResults,
  history: Record<string, unknown>[],
  model: string,
  cli: CliName,
  options: ImproveDescriptionOptions = {},
): Promise<string> {
  const { testResults = null, logDir = null, iteration = null } = options;

  const failedTriggers = evalResults.results.filter((r) => r.should_trigger && !r.pass);
  const falseTriggers = evalResults.results.filter((r) => !r.should_trigger && !r.pass);

  const trainScore = `${evalResults.summary.passed}/${evalResults.summary.total}`;
  const scoresSummary = testResults
    ? `Train: ${trainScore}, Test: ${testResults.summary.passed}/${testResults.summary.total}`
    : `Train: ${trainScore}`;

  const prompt = buildPrompt(skillName, currentDescription, scoresSummary, failedTriggers, falseTriggers, history, skillContent);

  const text = await callCli(deps, prompt, model, cli);
  let description = extractDescription(text);

  const transcript: Record<string, unknown> = {
    iteration: iteration ?? null,
    cli,
    prompt,
    response: text,
    parsed_description: description,
    char_count: description.length,
    over_limit: description.length > 1024,
  };

  // Safety net: the prompt already states the 1024-char hard limit, but if
  // the model blew past it anyway, make one fresh single-turn call that
  // quotes the too-long version and asks for a shorter rewrite. The CLIs
  // are one-shot here, so inline the prior output into the new prompt
  // instead.
  if (description.length > 1024) {
    const shortenPrompt =
      `${prompt}\n\n` +
      `---\n\n` +
      `A previous attempt produced this description, which at ` +
      `${description.length} characters is over the 1024-character hard limit:\n\n` +
      `"${description}"\n\n` +
      `Rewrite it to be under 1024 characters while keeping the most ` +
      `important trigger words and intent coverage, and keeping the ` +
      `third-person phrasing. Respond with only ` +
      `the new description in <new_description> tags.`;
    const shortenText = await callCli(deps, shortenPrompt, model, cli);
    const shortened = extractDescription(shortenText);

    transcript["rewrite_prompt"] = shortenPrompt;
    transcript["rewrite_response"] = shortenText;
    transcript["rewrite_description"] = shortened;
    transcript["rewrite_char_count"] = shortened.length;
    description = shortened;
  }

  transcript["final_description"] = description;

  if (logDir) {
    deps.fs.mkdirSync(logDir, { recursive: true });
    // Python's `f"improve_iter_{iteration or 'unknown'}.json"`: `or` falls
    // through to "unknown" for BOTH a missing iteration (None) and an
    // iteration of exactly 0 (falsy in Python too) -- `||` reproduces that
    // exact quirk; `??` would not (it would keep 0).
    const logFile = join(logDir, `improve_iter_${iteration || "unknown"}.json`);
    deps.fs.writeFileSync(logFile, toPythonJson(transcript));
  }

  return description;
}

// ---------------------------------------------------------------------------
// main()'s use-case surface: SKILL.md existence probe, eval-results/history
// file loads, parseSkillMd (T2 service, wired in by composition), and the
// improveDescription call above -- all bundled behind ONE small interface so
// the primary adapter's `createMain(deps)` takes exactly one parameter,
// same shape as every other per-command primary adapter (see
// `CheckTraceUseCase`/`GenerateReportUseCase`).

export interface ImproveDescriptionUseCase {
  /** Port of `main`'s `existsSync(join(skillPath, "SKILL.md"))` check. */
  skillMdExists(skillPath: string): boolean;
  /** Port of `main`'s `JSON.parse(readFileSync(args.evalResults, "utf-8"))`. */
  loadEvalResults(path: string): EvalResultsFile;
  /** Port of `main`'s `JSON.parse(readFileSync(args.history, "utf-8"))`. */
  loadHistory(path: string): Record<string, unknown>[];
  /** T2's `parseSkillMd` service, wired to the real fs/yaml adapters by
   * composition (either its own or reused from `composition/utils.ts` --
   * whichever preserves today's exact behavior). */
  parseSkillMd(skillPath: string): [name: string, description: string, content: string];
  /** The same `improveDescription` as above, already bound to the real
   * `ImproveDescriptionDeps` singleton by composition -- the original
   * zero-deps-parameter signature. */
  improveDescription(
    skillName: string,
    skillContent: string,
    currentDescription: string,
    evalResults: EvalResults,
    history: Record<string, unknown>[],
    model: string,
    cli: CliName,
    options?: ImproveDescriptionOptions,
  ): Promise<string>;
}

/** Port of `main`'s local `existsSync(join(skillPath, "SKILL.md"))` check. */
export function skillMdExists(fs: Pick<FileSystemPort, "existsSync">, skillPath: string): boolean {
  return fs.existsSync(join(skillPath, "SKILL.md"));
}

/** Port of `main`'s `JSON.parse(readFileSync(args.evalResults, "utf-8"))`. */
export function loadEvalResults(fs: Pick<FileSystemPort, "readFileSync">, path: string): EvalResultsFile {
  return JSON.parse(fs.readFileSync(path, "utf-8")) as EvalResultsFile;
}

/** Port of `main`'s `JSON.parse(readFileSync(args.history, "utf-8"))`. */
export function loadHistoryFile(fs: Pick<FileSystemPort, "readFileSync">, path: string): Record<string, unknown>[] {
  return JSON.parse(fs.readFileSync(path, "utf-8")) as Record<string, unknown>[];
}
