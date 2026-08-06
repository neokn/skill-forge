/** Core application service: claude driver logic -- headless runs via
 * `claude -p --output-format stream-json`. Ported from `executors/claude_cli.ts`
 * (formerly a flat script).
 *
 * `TimeoutError` now lives in `shared/errors.ts` (Task 3) -- re-exported
 * here so every existing internal reference (`throw new TimeoutError(...)`)
 * keeps working unchanged.
 *
 * `ClaudeCliDeps` mirrors the flat script's own `deps` object (`launch`,
 * `iterStreamEvents`, `env`) exactly -- same property names, so the
 * composition-layer singleton that becomes `executors/claude_cli.ts`'s
 * exported `deps` can be passed straight through to these functions with no
 * translation. `injectCandidateSkill` is passed in as a separate bound
 * function (not folded into `ClaudeCliDeps`) precisely so that object's
 * shape stays exactly what tests patch/restore (`cc.deps.launch` etc.) --
 * see this module's composition root for the wiring. */

import { TimeoutError } from "../../../../shared/errors";
import { waitForExit, type LaunchedProcess, type LaunchOptions } from "./base";

export { TimeoutError };

/** Side-effecting calls this module can't unit-test without a real `claude`
 * process, or without mutating the real environment. Same property names
 * as the pre-migration flat script's `deps` object -- the composition layer
 * builds the one mutable singleton instance; this type only describes its
 * shape for the functions below. */
export interface ClaudeCliDeps {
  launch: (cmd: string[], options?: LaunchOptions) => LaunchedProcess;
  iterStreamEvents: (process: LaunchedProcess, timeout: number) => AsyncIterable<unknown> | Iterable<unknown>;
  env: Record<string, string | undefined>;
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

/** Strip CLAUDECODE so `claude -p` can nest inside a Claude Code session.
 *
 * The guard exists for interactive terminal conflicts; programmatic
 * subprocess usage is safe. The comparison is case-insensitive because
 * Windows environment variable names are case-insensitive, so CLAUDECODE
 * could surface under any casing there. */
export function processEnv(deps: Pick<ClaudeCliDeps, "env">): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(deps.env)) {
    if (value !== undefined && key.toUpperCase() !== "CLAUDECODE") {
      env[key] = value;
    }
  }
  return env;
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

/** Scan a stream of events for an invocation of the target skill.
 *
 * Returns true as soon as any tool invocation matches the target skill;
 * returns false only when the stream ends without a match. Unrelated tool
 * calls (e.g. an exploratory ls/grep/Read first) do not end the scan. */
export async function scanStreamEvents(
  events: AsyncIterable<unknown> | Iterable<unknown>,
  cleanName: string,
): Promise<boolean> {
  let triggered = false;
  let pendingToolName: string | null = null;
  let accumulatedJson = "";

  for await (const raw of events) {
    const event = asRecord(raw);

    // Early detection via stream events
    if (event["type"] === "stream_event") {
      const se = asRecord(event["event"]);
      const seType = asStr(se["type"]);

      if (seType === "content_block_start") {
        const cb = asRecord(se["content_block"]);
        if (cb["type"] === "tool_use") {
          const toolName = asStr(cb["name"]);
          if (toolName === "Skill" || toolName === "Read") {
            pendingToolName = toolName;
            accumulatedJson = "";
          } else {
            pendingToolName = null;
            accumulatedJson = "";
          }
        }
      } else if (seType === "content_block_delta" && pendingToolName) {
        const delta = asRecord(se["delta"]);
        if (delta["type"] === "input_json_delta") {
          accumulatedJson += asStr(delta["partial_json"]);
          if (accumulatedJson.includes(cleanName)) return true;
        }
      } else if (seType === "content_block_stop" || seType === "message_stop") {
        if (pendingToolName && accumulatedJson.includes(cleanName)) return true;
        pendingToolName = null;
        accumulatedJson = "";
      }
    }

    // Fallback: full assistant message
    else if (event["type"] === "assistant") {
      const message = asRecord(event["message"]);
      const content = Array.isArray(message["content"]) ? message["content"] : [];
      for (const rawItem of content) {
        const contentItem = asRecord(rawItem);
        if (contentItem["type"] !== "tool_use") continue;
        const toolName = asStr(contentItem["name"]);
        const toolInput = asRecord(contentItem["input"]);
        if (toolName === "Skill" && asStr(toolInput["skill"]).includes(cleanName)) return true;
        if (toolName === "Read" && asStr(toolInput["file_path"]).includes(cleanName)) return true;
      }
    } else if (event["type"] === "result") {
      return triggered;
    }
  }

  return triggered;
}

export interface TriggerQueryOptions {
  model?: string | null;
  effort?: string | null;
}

/** Run a single trigger query and return whether the skill was triggered.
 *
 * Mounts the candidate as a minimal skill under a THROWAWAY sandbox's
 * .claude/skills/ so it appears in Claude's available_skills list, then runs
 * `claude -p` with that sandbox as cwd and the query delivered over stdin
 * (argv stays static -- a Windows npm .cmd shim re-parses argv through
 * cmd.exe, corrupting quotes and capping length).
 *
 * The sandbox replaces what used to be the caller's project root. Running
 * in-vivo was deliberate once -- the argument being that a description must
 * win against a realistic field of competitors -- but it justified a
 * realistic competitor SET, not the live working tree, and the cost was
 * concrete: a run killed before cleanup left a real skill directory in the
 * repo's discovery root, where it then competed against future candidates
 * with a character-identical description and deflated their measured
 * trigger rate. The user-level layer still loads (no --setting-sources
 * here), so the run is not measured in a vacuum.
 *
 * Uses --include-partial-messages to detect triggering early from
 * stream events (content_block_start) rather than waiting for the
 * full assistant message, which only arrives after tool execution.
 * `effort`, when given, appends `--effort <E>` to argv (never the prompt). */
export async function runTriggerQuery(
  deps: ClaudeCliDeps,
  injectCandidateSkill: InjectCandidateSkill,
  query: string,
  skillName: string,
  skillDescription: string,
  timeout: number,
  options: TriggerQueryOptions = {},
): Promise<boolean> {
  const { model, effort } = options;
  return injectCandidateSkill(".claude", skillName, skillDescription, async (cleanName, sandbox) => {
    const cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
    if (model) cmd.push("--model", model);
    if (effort) cmd.push("--effort", effort);

    const child = deps.launch(cmd, { cwd: sandbox, env: processEnv(deps), inputText: query });
    try {
      const streamStarted = performance.now();
      const triggered = await scanStreamEvents(deps.iterStreamEvents(child, timeout), cleanName);
      if (triggered) return true;
      // Stream ended without a trigger. Distinguish a genuine non-trigger
      // (process exited on its own -- possibly a hair before the OS marks
      // it reapable, see base.waitForExit) from a real timeout (process
      // still running once the rest of the original deadline is spent
      // too): a killed-at-timeout run is a harness failure, not evidence
      // the skill didn't trigger, so raise for the caller to book as
      // inconclusive rather than false.
      const remaining = timeout - (performance.now() - streamStarted) / 1000;
      if ((await waitForExit(child, Math.max(remaining, 0))) === null) {
        throw new TimeoutError(`claude -p exceeded ${timeout}s before completing`);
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
  permissionMode?: string;
  /** Baseline runs add `--safe-mode`, which disables every customization
   * (CLAUDE.md, skills, plugins, hooks, MCP, custom commands/agents, output
   * styles, ...) from ALL layers. It composes with `--permission-mode`:
   * verified on darwin-arm64 that a safe-mode run still writes files and
   * reports no permission denials, so a baseline's `files_created` is a
   * real measurement rather than a structural zero. */
  safeMode?: boolean;
}

/** Command + stdin payload for one Tier 2/3 behavioral run; the process's
 * cwd is the run dir (a hermetic sandbox -- see run_behavioral.ts).
 * Returns `[cmd, inputText]`: the prompt travels over stdin, never argv (a
 * Windows npm .cmd shim re-parses argv through cmd.exe, corrupting quotes
 * and capping length).
 *
 * `--setting-sources project` and `--strict-mcp-config` are ALWAYS
 * present (not conditional on anything): they pin the run to the
 * sandbox's project settings layer, excluding the user/local layers that
 * would otherwise leak ~/.claude (CLAUDE.md, skills, plugins) into every
 * run, and disable MCP server discovery. Both configurations (with/without
 * a mounted skill) get identical flags -- presence of the skill in the
 * sandbox is the only difference between them. `cwd` is accepted (unused in
 * this body) only to keep the same call shape as the codex driver, whose
 * `-C` flag needs it. */
export function behavioralCommand(
  prompt: string,
  cwd: string,
  options: BehavioralCommandOptions = {},
): [cmd: string[], inputText: string] {
  const { model, effort, permissionMode = "acceptEdits", safeMode = false } = options;
  const cmd = [
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    permissionMode,
    "--setting-sources",
    "project",
    "--strict-mcp-config",
  ];
  // The baseline's "no skill" is now DECLARED rather than constructed. The
  // sandbox already withholds the mount, and safe-mode makes the CLI itself
  // guarantee nothing is loaded -- so the control half stops depending on
  // the harness having plugged every leak.
  if (safeMode) cmd.push("--safe-mode");
  if (model) cmd.push("--model", model);
  if (effort) cmd.push("--effort", effort);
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

function intOrNull(value: unknown): number | null {
  return typeof value === "number" ? Math.trunc(value) : null;
}

/** Pull the full metrics contract from the LAST type=="result" event:
 * total_tokens (sum of ALL known parts -- input + output + cache_creation +
 * cache_read, a billed-volume proxy), the per-part breakdown, total_cost_usd,
 * and duration_api_ms. A part/field missing from that event stays null --
 * never fabricate a zero (missing metrics stay missing). */
export function extractUsage(events: unknown[]): Usage {
  let resultEvent: Record<string, unknown> | null = null;
  for (const raw of events) {
    const event = asRecord(raw);
    if (event["type"] === "result") resultEvent = event;
  }

  const tokens: Usage["tokens"] = { input: null, output: null, cache_creation: null, cache_read: null };
  let totalTokens: number | null = null;
  let totalCostUsd: number | null = null;
  let durationApiMs: number | null = null;

  if (resultEvent !== null) {
    const usage = resultEvent["usage"];
    if (isRecord(usage)) {
      tokens.input = intOrNull(usage["input_tokens"]);
      tokens.output = intOrNull(usage["output_tokens"]);
      tokens.cache_creation = intOrNull(usage["cache_creation_input_tokens"]);
      tokens.cache_read = intOrNull(usage["cache_read_input_tokens"]);
      const known = Object.values(tokens).filter((v): v is number => v !== null);
      if (known.length > 0) totalTokens = known.reduce((a, b) => a + b, 0);
    }

    const cost = resultEvent["total_cost_usd"];
    if (typeof cost === "number") totalCostUsd = cost;

    const duration = resultEvent["duration_api_ms"];
    if (typeof duration === "number") durationApiMs = Math.trunc(duration);
  }

  return { total_tokens: totalTokens, tokens, total_cost_usd: totalCostUsd, duration_api_ms: durationApiMs };
}

/** Best-effort readable transcript from stream-json events. */
export function renderTranscript(events: unknown[]): string {
  const lines: string[] = [];
  for (const raw of events) {
    const event = asRecord(raw);
    if (event["type"] === "assistant") {
      const message = asRecord(event["message"]);
      const content = Array.isArray(message["content"]) ? message["content"] : [];
      for (const rawItem of content) {
        const item = asRecord(rawItem);
        if (item["type"] === "text" && item["text"]) {
          lines.push(String(item["text"]));
        } else if (item["type"] === "tool_use") {
          lines.push(`[tool_use] ${item["name"] !== undefined ? String(item["name"]) : "?"}`);
        }
      }
    } else if (event["type"] === "result") {
      if (event["result"]) {
        lines.push(`[result] ${String(event["result"])}`);
      }
    }
  }
  return lines.join("\n\n") + (lines.length > 0 ? "\n" : "");
}
