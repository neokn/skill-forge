/** Domain: pure types and pure helper logic for `improve_description.ts`.
 * Port of the relevant half of `improve_description.py` — everything that
 * touches only its in-memory arguments (parsed CLI events, eval-result
 * shapes, prompt text), never a file, a subprocess, `console`, or `Bun.*`.
 * Moved verbatim from the flat `improve_description.ts` (behavior-pinned; do
 * not "improve").
 *
 * Takes eval results (from run_eval.py / run_eval.ts) and generates an
 * improved description with the explicitly selected headless CLI. */

// ---------------------------------------------------------------------------
// shapes read from run_eval.py / run_eval.ts's output

export interface EvalResultRow {
  query: string;
  should_trigger: boolean;
  triggers: number;
  runs: number;
  pass: boolean;
  [key: string]: unknown;
}

export interface EvalResultsSummary {
  passed: number;
  failed: number;
  total: number;
  [key: string]: unknown;
}

/** The `eval_results={"results": ..., "summary": ...}` shape
 * `improveDescription()` itself reads -- a strict subset of run_eval's full
 * output (skill_name/description/cli are main()-only concerns, never read
 * inside the function). */
export interface EvalResults {
  results: EvalResultRow[];
  summary: EvalResultsSummary;
  [key: string]: unknown;
}

/** The file-parsed shape at the CLI seam: eval_results also carries the
 * `description` key main() reads directly (never passed to the pure
 * improveDescription() function itself). */
export interface EvalResultsFile extends EvalResults {
  description: string;
}

// ---------------------------------------------------------------------------
// injectable side-effect shapes (constraint 4): subprocess resolution +
// spawning data shapes. The actual side-effecting implementations
// (`spawnAndCapture`, `Bun.which`) live in `composition/improve_description.ts`
// -- this file only owns the pure data shapes both that composition-level
// code and the use-case layer's `Deps` interface need to agree on.

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  inputText: string;
  env?: Record<string, string>;
  timeoutMs: number;
}

/** The slice of an executor driver's surface `callCli` actually calls --
 * narrower than `composition/executors/index.ts`'s full `ExecutorModule`
 * union so a test can substitute a minimal fake driver without satisfying
 * every other export those modules happen to have. Defined here (not in the
 * use-case layer) because the pure `finalResponse` below takes one as a
 * parameter; the real driver value plugged into `deps.getExecutor` is the
 * canonical `getExecutor`'s driver-module namespace, which satisfies this
 * slice structurally -- see `composition/improve_description.ts`'s doc
 * comment. Mirrors run_eval.ts's identical `TriggerDriver` for the same
 * reason. */
export interface CallCliDriver {
  processEnv: () => Record<string, string> | undefined;
  renderTranscript: (events: unknown[]) => string;
}

// ---------------------------------------------------------------------------
// event-stream parsing (pure half of `_call_cli`)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse the JSONL event stream emitted by either supported CLI. Lines that
 * aren't valid JSON, or that parse to something other than an object, are
 * skipped -- matching `json.loads` + `isinstance(event, dict)`.
 *
 * Python's `stdout.splitlines()` also splits on `\r`/`\r\n` (subprocess's
 * `text=True` universal-newlines mode already normalizes those to `\n`
 * before this function ever sees them); this port's captured stdout is
 * decoded verbatim, so a `\r\n`-terminated stream from a CLI on Windows
 * would leave a trailing `\r` on each line. Every real line here is a JSON
 * object followed by a newline, and `JSON.parse` rejects trailing
 * whitespace inside the string it's given the same way either way (a
 * trailing `\r` fails to parse -- but `.trim()` below strips it before
 * parsing, so this only matters if it ever affects a *valid* JSON line,
 * which it cannot: JSON has no trailing-whitespace-sensitive grammar).
 * Not exercised by any documented Windows CI run. */
export function parseEvents(stdout: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (isPlainObject(event)) {
      events.push(event);
    }
  }
  return events;
}

/** `item.get("type") or item.get("item_type") or ""`: an empty string for
 * "type" falls through to "item_type", same as a missing key. */
function itemTypeOf(item: Record<string, unknown>): string {
  const type = item["type"];
  if (typeof type === "string" && type) return type;
  const itemType = item["item_type"];
  return typeof itemType === "string" ? itemType : "";
}

/** Extract the final model response from the selected CLI's event shape,
 * falling back to the driver's rendered transcript. `cli` is typed as the
 * bare literal union (not the executors-layer `CliName`) so this pure
 * function has no cross-layer type import -- the two are structurally
 * identical, so any `CliName`-typed caller value is assignable here. */
export function finalResponse(cli: "claude" | "codex", events: Record<string, unknown>[], driver: CallCliDriver): string {
  if (cli === "claude") {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event["type"] === "result" && typeof event["result"] === "string") {
        return event["result"];
      }
    }
  } else {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event["type"] !== "item.completed") continue;
      const item = isPlainObject(event["item"]) ? event["item"] : {};
      if (itemTypeOf(item) === "agent_message" && typeof item["text"] === "string") {
        return item["text"];
      }
    }
  }
  return driver.renderTranscript(events).trim();
}

// ---------------------------------------------------------------------------
// prompt building

/** Python `dict.get(key, default)`: the default is used ONLY when the key
 * is absent -- a present-but-null value is returned as-is. */
function get(obj: Record<string, unknown>, key: string, dflt: unknown = undefined): unknown {
  return key in obj ? obj[key] : dflt;
}

/** Python `str(x)` for the value shapes these history dicts carry: None ->
 * "None", True/False -> "True"/"False", everything else via its own string
 * form. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  return String(value);
}

/** One `<attempt ...>...</attempt>` block of the PREVIOUS ATTEMPTS section.
 * Tolerates both old-format (`passed`/`total`) and new-format
 * (`train_passed`/`train_total`) history entries, mirroring
 * `h.get('train_passed', h.get('passed', 0))`. */
function historyAttemptBlock(h: Record<string, unknown>): string {
  const trainPassed = get(h, "train_passed", get(h, "passed", 0));
  const trainTotal = get(h, "train_total", get(h, "total", 0));
  const trainS = `${pyStr(trainPassed)}/${pyStr(trainTotal)}`;

  const testPassedRaw = get(h, "test_passed");
  let testS: string | null = null;
  if (testPassedRaw !== undefined && testPassedRaw !== null) {
    testS = `${pyStr(testPassedRaw)}/${pyStr(get(h, "test_total", "?"))}`;
  }
  const scoreStr = `train=${trainS}` + (testS ? `, test=${testS}` : "");

  let block = `<attempt ${scoreStr}>\n`;
  block += `Description: "${pyStr(get(h, "description", ""))}"\n`;

  if ("results" in h) {
    block += "Train results:\n";
    for (const raw of h["results"] as Record<string, unknown>[]) {
      const status = get(raw, "pass") ? "PASS" : "FAIL";
      const query = pyStr(get(raw, "query", "")).slice(0, 80);
      block += `  [${status}] "${query}" (triggered ${pyStr(get(raw, "triggers", 0))}/${pyStr(get(raw, "runs", 0))})\n`;
    }
  }

  const note = get(h, "note");
  if (note) block += `Note: ${pyStr(note)}\n`;
  block += "</attempt>\n\n";
  return block;
}

function headPrompt(skillName: string, currentDescription: string, scoresSummary: string): string {
  return `You are optimizing a description for an agent skill called "${skillName}". A "skill" is sort of like a prompt, but with progressive disclosure -- there's a title and description that the host agent sees when deciding whether to use the skill, and then if it does use the skill, it reads the .md file which has lots more details and potentially links to other resources in the skill folder like helper files and scripts and additional documentation or examples.

The description appears in the host agent's available-skills context. When a user sends a query, the agent decides whether to invoke the skill based solely on the title and this description. Your goal is to write a description that triggers for relevant queries, and doesn't trigger for irrelevant ones.

Here's the current description:
<current_description>
"${currentDescription}"
</current_description>

Current scores (${scoresSummary}):
<scores_summary>
`;
}

function tailPrompt(skillContent: string): string {
  return `</scores_summary>

Skill content (for context on what the skill does):
<skill_content>
${skillContent}
</skill_content>

Based on the failures, write a new and improved description that is more likely to trigger correctly. When I say "based on the failures", it's a bit of a tricky line to walk because we don't want to overfit to the specific cases you're seeing. So what I DON'T want you to do is produce an ever-expanding list of specific queries that this skill should or shouldn't trigger for. Instead, try to generalize from the failures to broader categories of user intent and situations where this skill would be useful or not useful. The reason for this is twofold:

1. Avoid overfitting
2. The list might get loooong and it's injected into ALL queries and there might be a lot of skills, so we don't want to blow too much space on any given description.

Concretely, your description should not be more than about 100-200 words, even if that comes at the cost of accuracy. There is a hard limit of 1024 characters — descriptions over that will be truncated, so stay comfortably under it.

Here are some tips that we've found to work well in writing these descriptions:
- The description must be phrased in the THIRD PERSON, describing the skill about itself for a harness reading it -- "This skill should be used when ..." rather than the imperative "Use this skill for ...". Never phrase it as a command to the reader.
- The skill description should focus on the user's intent, what they are trying to achieve, vs. the implementation details of how the skill works.
- The description competes with other skills for the host agent's attention — make it distinctive and immediately recognizable.
- If you're getting lots of failures after repeated attempts, change things up. Try different sentence structures or wordings, while keeping the third-person "This skill should be used when ..." framing.

I'd encourage you to be creative and mix up the style in different iterations since you'll have multiple opportunities to try different approaches and we'll just grab the highest-scoring one at the end.

Please respond with only the new description text in <new_description> tags, nothing else.`;
}

/** Build the full prompt sent to the improvement CLI. Pure string assembly
 * over already-loaded eval results/history/skill content -- no I/O. */
export function buildPrompt(
  skillName: string,
  currentDescription: string,
  scoresSummary: string,
  failedTriggers: EvalResultRow[],
  falseTriggers: EvalResultRow[],
  history: Record<string, unknown>[],
  skillContent: string,
): string {
  let prompt = headPrompt(skillName, currentDescription, scoresSummary);

  if (failedTriggers.length > 0) {
    prompt += "FAILED TO TRIGGER (should have triggered but didn't):\n";
    for (const r of failedTriggers) {
      prompt += `  - "${r.query}" (triggered ${r.triggers}/${r.runs} times)\n`;
    }
    prompt += "\n";
  }

  if (falseTriggers.length > 0) {
    prompt += "FALSE TRIGGERS (triggered but shouldn't have):\n";
    for (const r of falseTriggers) {
      prompt += `  - "${r.query}" (triggered ${r.triggers}/${r.runs} times)\n`;
    }
    prompt += "\n";
  }

  if (history.length > 0) {
    prompt += "PREVIOUS ATTEMPTS (do NOT repeat these — try something structurally different):\n\n";
    for (const h of history) {
      prompt += historyAttemptBlock(h);
    }
  }

  prompt += tailPrompt(skillContent);
  return prompt;
}

const DESCRIPTION_TAG_PATTERN = /<new_description>([\s\S]*?)<\/new_description>/;

/** Python's `str.strip('"')` strips EVERY leading/trailing `"`, not just
 * one pair. */
function stripSurroundingQuotes(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === '"') start++;
  while (end > start && s[end - 1] === '"') end--;
  return s.slice(start, end);
}

/** Extract the `<new_description>...</new_description>` payload from the
 * model's raw response, falling back to the full trimmed response when the
 * tag is absent, and stripping surrounding quotes either way. */
export function extractDescription(text: string): string {
  const match = DESCRIPTION_TAG_PATTERN.exec(text);
  const raw = match ? match[1]!.trim() : text.trim();
  return stripSurroundingQuotes(raw);
}

// ---------------------------------------------------------------------------
// improveDescription's optional keyword-only params

export interface ImproveDescriptionOptions {
  testResults?: EvalResults | null;
  logDir?: string | null;
  iteration?: number | null;
}

// ---------------------------------------------------------------------------
// ensure_ascii-equivalent JSON serialization

/** Python's `json.dumps(..., indent=2)` defaults to `ensure_ascii=True`:
 * every character outside the printable-ASCII range `0x20`-`0x7e` is
 * escaped as `\uXXXX` (Python's own `ESCAPE_ASCII` pattern is `[^\ -~]`,
 * i.e. "not space through tilde"). `JSON.stringify` already escapes
 * control characters `0x00`-`0x1f` and quotes/backslashes the same way
 * JSON requires either way, so the only characters it leaves literal that
 * Python would still escape are `0x7f` (DEL) and everything from `0x80` up
 * (CJK, em dashes, emoji, ...) -- exactly the range this regex covers. No
 * trailing newline, matching `json.dumps`'s own output. The static prompt
 * template above embeds real em dashes, so this isn't a hypothetical edge
 * case: every transcript log and most `main()` stdout prints go through
 * this path. */
const NON_PRINTABLE_ASCII_RANGE_START = String.fromCharCode(127); // DEL
const NON_PRINTABLE_ASCII_RANGE_END = String.fromCharCode(65535); // U+FFFF
const NON_PRINTABLE_ASCII = new RegExp(`[${NON_PRINTABLE_ASCII_RANGE_START}-${NON_PRINTABLE_ASCII_RANGE_END}]`, "g");

/** `json.dumps(value, indent=2)`-equivalent serialization (`ensure_ascii=True`
 * by default) -- used both by the use-case's transcript log write and by
 * `main`'s own stdout print. */
export function toPythonJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    NON_PRINTABLE_ASCII,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
