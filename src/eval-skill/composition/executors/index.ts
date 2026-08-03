/** Symmetric headless executor drivers. Port of `executors/__init__.py`.
 *
 * Every eval run is one fresh headless CLI process; the platform difference
 * is confined to a driver module. Both drivers expose the same surface:
 *
 *     runTriggerQuery(query, skillName, skillDescription, timeout,
 *                     projectRoot, options?) -> Promise<boolean>   // Tier 1 trigger measurement
 *     behavioralCommand(prompt, cwd, options?) -> [cmd, inputText]  // Tier 2/3
 *     processEnv() -> Record<string, string> | undefined
 *     extractUsage(events) -> Usage
 *     renderTranscript(events) -> string
 *
 * Select with `getExecutor("claude" | "codex")` — it returns the sibling
 * driver module's namespace object itself, so `getExecutor("claude")` is
 * reference-`===` to `import * as cc from "./claude_cli"`
 * (`tests/executors_claude_cli.test.ts` pins this with `.toBe(cc)`), and
 * patching `cc.deps.*` is observed by everything the returned driver does.
 * This is also the ONE production `getExecutor`: every command's `deps`
 * singleton (`composition/{run_behavioral,run_eval,grade_result,
 * improve_description}.ts`) binds this exact function, whose returned
 * namespaces structurally satisfy each command's narrower driver slice
 * (`BehavioralDriver`, `TriggerDriver`, `CallCliDriver`, …). */

import { CLI_NAMES, type CliName } from "../../core/application/services/executors/index";
import * as claudeCli from "./claude_cli";
import * as codexCli from "./codex_cli";

export { CLI_NAMES };
export type { CliName };

export type ExecutorModule = typeof claudeCli | typeof codexCli;

export function getExecutor(name: string): ExecutorModule {
  if (name === "claude") return claudeCli;
  if (name === "codex") return codexCli;
  throw new Error(`Unknown CLI '${name}'. Available: ${CLI_NAMES.join(", ")}`);
}
