/** Core application service: codex driver logic -- headless runs via
 * `codex exec --json` (JSONL events). Ported from `executors/codex_cli.ts`
 * (formerly a flat script).
 *
 * Trigger measurement injects the candidate as a minimal skill directory
 * under the project's repo-level `.agents/skills/` (the repo-level Codex
 * discovery root -- installs are repo-level, not user-home level; the same
 * shared injection, base's injectCandidateSkill, that the Claude driver
 * mounts under `.claude/skills/`) so discovery sees its name + description,
 * then scans events for actions targeting that skill. The injected
 * directory is uniquely named and removed afterwards; the user's
 * $CODEX_HOME is never touched.
 *
 * `TimeoutError` now lives in `shared/errors.ts` (Task 3) -- re-exported
 * here (as it was from claude_cli.ts before) so both drivers keep raising
 * the exact same class. */

import { TimeoutError } from "../../../../shared/errors";
import { waitForExit, type LaunchedProcess, type LaunchOptions } from "./base";

export { TimeoutError };

// Non-message item types never carry filesystem access; a skill NAME
// mentioned in prose (it is in discovery context) must not count as a body
// read.
const PROSE_ITEM_TYPES = new Set(["agent_message", "reasoning", "plan_update", "todo_list"]);

/** Side-effecting calls this module can't unit-test without a real `codex`
 * process. Same property names as the pre-migration flat script's `deps`
 * object -- the composition layer builds the one mutable singleton
 * instance; this type only describes its shape for the functions below.
 * There is no `env` seam here (unlike claude_cli's `ClaudeCliDeps.env`):
 * `processEnv()` below reads nothing -- codex always inherits the parent
 * environment unchanged. */
export interface CodexCliDeps {
  launch: (cmd: string[], options?: LaunchOptions) => LaunchedProcess;
  iterStreamEvents: (process: LaunchedProcess, timeout: number) => AsyncIterable<unknown> | Iterable<unknown>;
}

/** Mount a candidate skill and hand the caller's `fn` its clean name --
 * bound (with a real FileSystemPort + IdsPort) by the composition layer to
 * `BaseService.injectCandidateSkill`. */
export type InjectCandidateSkill = <T>(
  mountDirName: string,
  skillName: string,
  skillDescription: string,
  fn: (cleanName: string, sandbox: string) => Promise<T>,
) => Promise<T>;

/** codex inherits the parent environment unchanged: CODEX_HOME (auth) must
 * stay visible. `undefined` here means "don't pass an env override" --
 * `launch`'s `env` option is left unset, so the process runner inherits the
 * current process's environment, the same as Python's `Popen(..., env=None)`. */
export function processEnv(): Record<string, string> | undefined {
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function asStr(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** `item.get("type") or item.get("item_type") or ""`: an empty string for
 * "type" falls through to "item_type", same as a missing key. */
function itemTypeOf(item: Record<string, unknown>): string {
  return asStr(item["type"]) || asStr(item["item_type"]);
}

function itemOf(event: Record<string, unknown>): Record<string, unknown> {
  return asRecord(event["item"]);
}

/** True when any non-prose event targets the injected skill.
 *
 * Matching (empirically calibrated against codex-cli 0.144 JSONL):
 * - a command_execution whose COMMAND names the skill (cat/sed of its
 *   SKILL.md, ls of its directory -- navigation toward the skill counts,
 *   mirroring the claude driver's Read-with-path match). Deliberately NOT
 *   matched in aggregated_output: an `ls skills/` listing that merely
 *   prints the directory name is not a trigger.
 * - any other non-prose item whose payload carries the skill's path
 *   (covers a dedicated skill-selection item type, if this codex version
 *   emits one -- unverified, see driver module doc). */
export async function scanEvents(events: AsyncIterable<unknown> | Iterable<unknown>, cleanName: string): Promise<boolean> {
  const pathNeedles = [`skills/${cleanName}`, `${cleanName}/SKILL.md`];
  for await (const raw of events) {
    const event = asRecord(raw);
    const eventType = asStr(event["type"]);
    if (!eventType.startsWith("item")) continue;
    const item = itemOf(event);
    const iType = itemTypeOf(item);
    if (PROSE_ITEM_TYPES.has(iType)) continue;
    if (iType === "command_execution") {
      if (asStr(item["command"]).includes(cleanName)) return true;
      continue;
    }
    const serialized = JSON.stringify(item);
    if (pathNeedles.some((needle) => serialized.includes(needle))) return true;
  }
  return false;
}

export interface TriggerQueryOptions {
  model?: string | null;
  effort?: string | null;
}

/** Inject the candidate into a THROWAWAY sandbox's .agents/skills, run
 * `codex exec` there, scan events. See the claude driver's counterpart for
 * why the sandbox replaced the caller's project root.
 *
 * The query travels over stdin (`codex exec ... -` reads the prompt from
 * stdin rather than argv) -- argv stays static, avoiding Windows argv
 * length caps and .cmd-shim quote corruption. `effort`, when given, is
 * inserted as `-c model_reasoning_effort=<E>` before the trailing "-"
 * stdin sentinel. */
export async function runTriggerQuery(
  deps: CodexCliDeps,
  injectCandidateSkill: InjectCandidateSkill,
  query: string,
  skillName: string,
  skillDescription: string,
  timeout: number,
  options: TriggerQueryOptions = {},
): Promise<boolean> {
  const { model, effort } = options;
  return injectCandidateSkill(".agents", skillName, skillDescription, async (cleanName, sandbox) => {
    const cmd = ["codex", "exec", "--json", "--ephemeral", "-s", "read-only", "--skip-git-repo-check"];
    if (model) cmd.push("-m", model);
    if (effort) cmd.push("-c", `model_reasoning_effort=${effort}`);
    cmd.push("-"); // read the prompt from stdin, not argv

    const child = deps.launch(cmd, { cwd: sandbox, env: processEnv(), inputText: query });
    try {
      const streamStarted = performance.now();
      const triggered = await scanEvents(deps.iterStreamEvents(child, timeout), cleanName);
      if (triggered) return true;
      // A killed-at-timeout run is a harness failure, not a non-trigger:
      // raise so the caller books it inconclusive (see claude_cli.ts). But
      // the stream can end via EOF a hair before the child is actually
      // reapable (see base.waitForExit), so spend whatever remains of the
      // original deadline waiting for it, rather than a bare check that can
      // misread "not yet reaped" as "still running."
      const remaining = timeout - (performance.now() - streamStarted) / 1000;
      if ((await waitForExit(child, Math.max(remaining, 0))) === null) {
        throw new TimeoutError(`codex exec exceeded ${timeout}s before completing`);
      }
      return false;
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await child.exited;
      }
    }
  });
}

export interface BehavioralCommandOptions {
  model?: string | null;
  effort?: string | null;
  sandbox?: string;
  /** Baseline runs add `--ignore-user-config --ignore-rules` -- codex's
   * closest equivalent to claude's `--safe-mode` (followups spec §3):
   * `$CODEX_HOME/config.toml` customizations and execpolicy `.rules` stay
   * unloaded while auth still resolves through CODEX_HOME (verified against
   * codex-cli 0.145.0's `exec --help`). Caveat recorded in the spec: with no
   * explicit `-m`, ignoring the user config can change the default model, so
   * gating runbooks should pin the model explicitly. */
  safeMode?: boolean;
}

/** Command + stdin payload for one Tier 2/3 behavioral run; `-C` pins the
 * run dir as workspace (a hermetic sandbox -- see run_behavioral.ts).
 * Returns `[cmd, inputText]`: the prompt travels over stdin (`codex exec
 * ... -` reads the prompt from stdin), never argv. Config overrides
 * (`-m`, `-c model_reasoning_effort=...`) are inserted before the trailing
 * "-" that marks stdin-prompt mode. */
export function behavioralCommand(
  prompt: string,
  cwd: string,
  options: BehavioralCommandOptions = {},
): [cmd: string[], inputText: string] {
  const { model, effort, sandbox = "workspace-write", safeMode = false } = options;
  const cmd = ["codex", "exec", "--json", "--ephemeral", "-s", sandbox, "--skip-git-repo-check", "-C", String(cwd)];
  if (safeMode) cmd.push("--ignore-user-config", "--ignore-rules");
  if (model) cmd.push("-m", model);
  if (effort) cmd.push("-c", `model_reasoning_effort=${effort}`);
  cmd.push("-");
  return [cmd, prompt];
}

export interface Usage {
  total_tokens: number | null;
  tokens: {
    input: number | null;
    output: number | null;
    cache_creation: number | null;
    cache_read: number | null;
  };
  total_cost_usd: number | null;
  duration_api_ms: number | null;
}

/** Pull token usage from turn/thread events (any event carrying a usage
 * dict directly or under "info"; later events override earlier ones,
 * field by field -- an event whose usage contributes nothing leaves
 * already-seen fields untouched, same as today's total_tokens behavior).
 * total_cost_usd and duration_api_ms are always null: codex reports
 * neither. cache_creation is always null: codex doesn't report it either.
 * Null when unavailable -- never fabricate a zero (missing metrics stay
 * missing). */
export function extractUsage(events: unknown[]): Usage {
  let totalTokens: number | null = null;
  const tokens: Usage["tokens"] = { input: null, output: null, cache_creation: null, cache_read: null };

  for (const raw of events) {
    const event = asRecord(raw);
    let usage: unknown = event["usage"];
    if (!isRecord(usage)) {
      const info = event["info"];
      usage = isRecord(info) ? info["usage"] : null;
    }
    if (!isRecord(usage)) continue;

    if (typeof usage["input_tokens"] === "number") tokens.input = Math.trunc(usage["input_tokens"]);
    if (typeof usage["output_tokens"] === "number") tokens.output = Math.trunc(usage["output_tokens"]);
    if (typeof usage["cached_input_tokens"] === "number") tokens.cache_read = Math.trunc(usage["cached_input_tokens"]);

    if (typeof usage["total_tokens"] === "number") {
      totalTokens = Math.trunc(usage["total_tokens"]);
      continue;
    }
    const parts = [usage["input_tokens"], usage["output_tokens"]];
    const known = parts.filter((p): p is number => typeof p === "number");
    if (known.length > 0) totalTokens = Math.trunc(known.reduce((a, b) => a + b, 0));
  }

  return { total_tokens: totalTokens, tokens, total_cost_usd: null, duration_api_ms: null };
}

/** Best-effort readable transcript from codex JSONL events. */
export function renderTranscript(events: unknown[]): string {
  const lines: string[] = [];
  for (const raw of events) {
    const event = asRecord(raw);
    if (event["type"] !== "item.completed") continue;
    const item = itemOf(event);
    const iType = itemTypeOf(item);
    if (iType === "agent_message" && item["text"]) {
      lines.push(String(item["text"]));
    } else if (iType === "command_execution") {
      lines.push(`[command] ${asStr(item["command"])}`);
      const output = asStr(item["aggregated_output"]);
      if (output) lines.push(output.slice(0, 2000));
    } else if (iType === "file_change" || iType === "patch_apply") {
      const changes = "changes" in item ? item["changes"] : "path" in item ? item["path"] : "";
      lines.push(`[${iType}] ${JSON.stringify(changes).slice(0, 500)}`);
    }
  }
  return lines.join("\n\n") + (lines.length > 0 ? "\n" : "");
}
