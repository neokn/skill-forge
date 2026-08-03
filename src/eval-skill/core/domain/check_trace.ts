/** Domain: pure trace-assertion logic for `check_trace.ts`. Port of the
 * relevant half of `check_trace.py` — everything that touches only its
 * in-memory arguments (parsed events, extracted command lists, assertion
 * specs), never a file, a subprocess, or `console`. Moved verbatim from the
 * flat `check_trace.ts` (behavior-pinned; do not "improve").
 *
 * Grades PROCESS expectations (which commands ran, in what order, how many)
 * mechanically from the executor's captured event stream instead of asking
 * an LLM grader to eyeball the transcript — cheaper, reproducible, and the
 * failure evidence points at the exact command. Platform event shapes
 * differ, so the caller selects the extractor via `EXTRACTORS[cli]` (same
 * rule as every other script: Codex passes --cli=codex, Claude Code passes
 * --cli=claude).
 */

// ---------------------------------------------------------------------------
// Domain types

export type CliName = "claude" | "codex";

/** One parsed JSONL event from a run's events.jsonl. */
export type TraceEvent = Record<string, unknown>;

export interface TraceCheck {
  check: string;
  passed: boolean;
  evidence: string;
}

/** Namespace-equivalent of argparse's `args` object, restricted to the
 * fields `run_checks` actually reads. Field names are camelCase per the
 * port's naming convention (`not_ran` -> `notRan`, `max_commands` ->
 * `maxCommands`); `null` stands in for Python's `None`. */
export interface TraceAssertions {
  ran: string[];
  notRan: string[];
  order: string[];
  maxCommands: number | null;
}

// ---------------------------------------------------------------------------
// per-CLI command extraction

/** Port of `commands_claude`: Bash tool_use inputs from assistant events. */
export function commandsClaude(events: TraceEvent[]): string[] {
  const commands: string[] = [];
  for (const event of events) {
    if (event["type"] !== "assistant") continue;
    const message = asRecord(event["message"]);
    const content = message?.["content"];
    if (!Array.isArray(content)) continue;
    for (const raw of content) {
      const item = asRecord(raw);
      if (item === null) continue;
      if (item["type"] !== "tool_use" || item["name"] !== "Bash") continue;
      const input = asRecord(item["input"]);
      const command = input?.["command"];
      if (typeof command === "string") commands.push(command);
    }
  }
  return commands;
}

/** Port of `commands_codex`: command_execution items from item.completed
 * events. */
export function commandsCodex(events: TraceEvent[]): string[] {
  const commands: string[] = [];
  for (const event of events) {
    if (event["type"] !== "item.completed") continue;
    const item = asRecord(event["item"]) ?? {};
    const command = item["command"];
    if (item["type"] === "command_execution" && typeof command === "string") {
      commands.push(command);
    }
  }
  return commands;
}

/** Port of `EXTRACTORS`: explicit per-platform selection, keyed by --cli. */
export const EXTRACTORS: Record<CliName, (events: TraceEvent[]) => string[]> = {
  claude: commandsClaude,
  codex: commandsCodex,
};

// ---------------------------------------------------------------------------
// assertion engine

/** Port of `first_match`: index + command of the first regex hit, or `null`
 * when nothing matches (Python's `idx, command = first_match(...)`
 * destructure, where both come back `None` together). Returned as a single
 * object rather than a `[index, command]` tuple: a tuple union like
 * `[number, string] | [null, null]` gives TS two *independent* bindings on
 * destructure, so narrowing `idx !== null` would not narrow `command` too —
 * a real strict-mode compile error even though the two are correlated at
 * runtime. A single nullable object narrows correctly with one check. */
export function firstMatch(commands: string[], pattern: string): { index: number; command: string } | null {
  const rx = new RegExp(pattern);
  for (let idx = 0; idx < commands.length; idx += 1) {
    const command = commands[idx]!;
    if (rx.test(command)) return { index: idx, command };
  }
  return null;
}

/** str.partition(",") on Python: split at the FIRST comma so RX2 may itself
 * contain commas; no comma leaves the second half empty (Python's partition
 * returns `(s, "", "")` when the separator is absent). Shared by `runChecks`
 * below and by the primary adapter's `--order` pre-validation, so it lives
 * here (single source, no second copy) even though it is only exported for
 * that cross-layer reuse, not part of the module's original public surface. */
export function partitionComma(pair: string): [string, string] {
  const comma = pair.indexOf(",");
  if (comma < 0) return [pair, ""];
  return [pair.slice(0, comma), pair.slice(comma + 1)];
}

/** Python f-string parity: a missing index renders as the literal "None". */
export function formatIndex(index: number | null): string {
  return index === null ? "None" : String(index);
}

/** Port of `run_checks`: grade every assertion against the extracted
 * command list. Assumes malformed regexes / --order pairs were already
 * rejected by `main`'s validation pass. */
export function runChecks(commands: string[], assertions: TraceAssertions): TraceCheck[] {
  const checks: TraceCheck[] = [];

  for (const pattern of assertions.ran) {
    const match = firstMatch(commands, pattern);
    checks.push({
      check: `ran: ${pattern}`,
      passed: match !== null,
      evidence: match !== null ? `command[${match.index}]: ${match.command.slice(0, 200)}` : "no executed command matched",
    });
  }

  for (const pattern of assertions.notRan) {
    const match = firstMatch(commands, pattern);
    checks.push({
      check: `not-ran: ${pattern}`,
      passed: match === null,
      evidence: match === null ? "no executed command matched" : `command[${match.index}]: ${match.command.slice(0, 200)}`,
    });
  }

  for (const pair of assertions.order) {
    const [rawFirst, rawSecond] = partitionComma(pair);
    const firstPattern = rawFirst.trim();
    const secondPattern = rawSecond.trim();
    const firstIdx = firstMatch(commands, firstPattern)?.index ?? null;
    const secondIdx = firstMatch(commands, secondPattern)?.index ?? null;
    const ok = firstIdx !== null && secondIdx !== null && firstIdx < secondIdx;
    checks.push({
      check: `order: ${firstPattern} before ${secondPattern}`,
      passed: ok,
      evidence: `first at ${formatIndex(firstIdx)}, second at ${formatIndex(secondIdx)}`,
    });
  }

  if (assertions.maxCommands !== null) {
    checks.push({
      check: `max-commands: ${assertions.maxCommands}`,
      passed: commands.length <= assertions.maxCommands,
      evidence: `${commands.length} commands executed`,
    });
  }

  return checks;
}

// ---------------------------------------------------------------------------
// small shared helpers

/** True for a plain JSON object (not an array, not null). Exported so the
 * use-case layer's `loadEvents` (which filters parsed JSONL lines down to
 * mapping documents, matching Python's `isinstance(parsed, dict)` guard)
 * can reuse the same predicate instead of duplicating it. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isPlainObject(value) ? value : null;
}
