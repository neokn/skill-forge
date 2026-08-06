/** Domain: pure types, constants, error classes, and pure computation for
 * `run_behavioral.ts` — the metadata/JSON-shape contracts (`EvalSpec`,
 * `Metrics`, `OkResult`, `HarnessFailureResult`, `ExecuteRunResult`,
 * `WriteHarnessFailureOptions`, `ExecuteRunOptions`), the two fixture-path
 * error classes (`FixtureMissingError`, `FixturePathEscapeError`), Python-
 * compatible JSON serialization (`pyJsonDumps`), prompt/mount-name building
 * (`buildPrompt`, `mountDirName`), the per-CLI metrics parsers
 * (`deriveMetricsClaude`/`deriveMetricsCodex`), timing-record assembly
 * (`buildTiming`), and events.jsonl rendering (`eventsToJsonl`). Moved
 * verbatim from the flat `run_behavioral.ts` (behavior-pinned; do not
 * "improve") — everything here touches only its in-memory arguments, never
 * a file, a clock, `console`, or a subprocess.
 *
 * The fs-touching half of the pipeline (`writeEvalMetadata`, `copyFixtures`,
 * `mountSkill`, `populateSandbox`, `deriveMetrics` itself — it reads
 * outputsDir via `filesCreated`/`walkFiles` — `writeHarnessFailure`,
 * `rescueClobberedRootArtifacts`, `copyBack`, `cleanupSandbox`,
 * `quarantinePartialRunDir`, and `executeRun`) lives in
 * `core/application/use-cases/run_behavioral.ts`, behind the `deps`
 * singleton composition binds (`composition/run_behavioral.ts`); the
 * argv/console/exit-code shim lives in
 * `adapters/primary/cli/commands/run_behavioral.ts`. */

import { isAbsolute, relative, resolve, sep } from "node:path";
import { UsageError } from "../../shared/errors";

// ---------------------------------------------------------------------------
// constants

/** Verbatim constant (brief requirement 3) -- told to the executor so its
 * outputs land somewhere copy-back knows to look, without altering the
 * eval's own prompt text. */
export const PROMPT_SUFFIX =
  "\n\nWrite every file you produce under the outputs/ directory of " +
  "your current working directory.";

export const DEFAULT_TIMEOUT = 600;

// codex item types that are prose/narration, never a tool call -- excluded
// from metrics.json's tool_calls breakdown (mirrors executors/codex_cli.ts's
// private PROSE_ITEM_TYPES; kept as a local copy so this module doesn't
// reach into another driver's implementation detail).
const CODEX_PROSE_ITEM_TYPES = new Set(["agent_message", "reasoning", "plan_update", "todo_list"]);

// ---------------------------------------------------------------------------
// domain types

/** One `evals[]` entry (runbook / eval-set contract). Field names stay
 * snake_case -- this is data flowing to/from JSON/YAML, not a TS-side
 * parameter list. */
export interface EvalSpec {
  id: number | string;
  eval_name: string;
  type?: string | null;
  prompt: string;
  expectations?: unknown;
  files?: string[] | null;
  priority?: unknown;
  expected_output?: unknown;
  [key: string]: unknown;
}

/** metrics.json contract (schemas.md). */
export interface Metrics {
  tool_calls: Record<string, number>;
  total_tool_calls: number;
  total_steps: number;
  files_created: string[];
  errors_encountered: number;
  output_chars: number;
  transcript_chars: number;
}

export interface OkResult {
  status: "ok";
  run_dir: string;
}

export interface HarnessFailureResult {
  status: "harness_failure";
  failure_dir: string;
  reason: string;
}

export type ExecuteRunResult = OkResult | HarnessFailureResult;

export interface WriteHarnessFailureOptions {
  cmd?: string[] | null;
  exitCode?: number | null;
  durationMs?: number | null;
  events?: unknown[] | null;
  sandbox?: string | null;
}

export interface ExecuteRunOptions {
  cli: string;
  evalSpec: EvalSpec;
  configuration: string;
  workspace: string;
  runNumber: number;
  skillDir?: string | null;
  model?: string | null;
  effort?: string | null;
  timeout?: number;
  keepSandbox?: boolean;
  repoRoot?: string | null;
  /** Live observability (`--stream`): mirror every event into a per-run
   * `run-<N>.live.jsonl` next to the future run dir as it arrives, and
   * print one-line `eventSummary` lines to stderr, labeled with the run's
   * identity. Default off -- with it off, behavior is byte-for-byte the
   * pre-stream pipeline. */
  stream?: boolean;
}

/** Structural stand-in for whatever `getExecutor(cli)` returns -- only the
 * four members `executeRun` actually calls on it. Kept local (rather than
 * importing `ExecutorModule` from `composition/executors/index.ts`) because
 * that type lives in composition, which `core/**` may never import; the
 * driver-module namespaces `getExecutor` returns satisfy this slice
 * structurally. */
export interface BehavioralDriver {
  behavioralCommand(
    prompt: string,
    cwd: string,
    options?: { model?: string | null; effort?: string | null; safeMode?: boolean },
  ): [cmd: string[], inputText: string];
  processEnv(): Record<string, string> | undefined;
  renderTranscript(events: unknown[]): string;
  extractUsage(events: unknown[]): unknown;
}

// ---------------------------------------------------------------------------
// error classes

/** An `evals[]` entry's `files[]` list did not resolve to a real file under
 * repo_root. */
export class FixtureMissingError extends Error {
  relPath: string;
  constructor(relPath: string) {
    super(`fixture missing: ${relPath}`);
    this.name = "FixtureMissingError";
    this.relPath = relPath;
  }
}

/** An `evals[]` entry's `files[]` entry is absolute, or escapes containment
 * (e.g. via "..") on either the repo_root read side or the sandbox write
 * side. Left unchecked this is a blinding/leak threat: an escaping read
 * could reach the runbook itself (which carries the expectations); an
 * escaping write lands outside the sandbox, in the OS temp root, where
 * nothing ever cleans it up. */
export class FixturePathEscapeError extends Error {
  relPath: string;
  constructor(relPath: string) {
    super(`fixture path escapes repo root: ${relPath}`);
    this.name = "FixturePathEscapeError";
    this.relPath = relPath;
  }
}

// ---------------------------------------------------------------------------
// small private helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** `value if isinstance(value, str) else fallback` -- matches this port's
 * established convention (claude_cli.ts/codex_cli.ts's own `asStr`) of
 * falling back rather than ever using a non-string as an object key. */
function asStr(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** `Path(base).is_relative_to(Path(target))`: true when `target` equals
 * `base` or is nested under it. Node has no built-in equivalent; computed
 * via `path.relative` and checked component-wise (not a string-prefix
 * check) so a real sibling literally named "..foo" isn't mistaken for an
 * escape. */
function isRelativeTo(base: string, target: string): boolean {
  const rel = relative(base, target);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

/** Python round(value, ndigits): nearest multiple of 10^-ndigits, exact
 * decimal ties to even. Local copy of `aggregate_benchmark.ts`'s private
 * `pythonRound` (not exported there, so not importable) -- only ndigits=1
 * is needed here (`total_duration_seconds`). */
function pythonRound(value: number, ndigits: number): number {
  const factor = 10 ** ndigits;
  const scaled = value * factor;
  if (!Number.isFinite(scaled)) return value;
  if (Math.abs(scaled % 1) === 0.5) {
    const floor = Math.floor(scaled);
    return (floor % 2 === 0 ? floor : floor + 1) / factor;
  }
  return Math.round(scaled) / factor;
}

/** POSIX-style (forward-slash) path of `target` relative to `base`,
 * regardless of platform separator -- mirrors `Path.relative_to(...).as_posix()`. */
export function toPosixRelative(base: string, target: string): string {
  return relative(base, target).split(sep).join("/");
}

// Fix round 1 (coordinator review) -- every Python `json.dumps(...)` call
// in this module that does NOT pass an explicit `indent` uses Python's
// DEFAULT separators `(", ", ": ")` -- a space after every comma and
// colon -- regardless of `ensure_ascii`. Two call sites are affected:
//   - `main()`'s two `print(json.dumps(result))` lines: no kwargs at all,
//     so ALSO `ensure_ascii=True` (escape every character outside
//     printable ASCII as `\uXXXX`).
//   - `events_to_jsonl()`: `json.dumps(event, ensure_ascii=False)` -- the
//     spaced separators still apply (indent is still None/default here),
//     but ensure_ascii is explicitly off, so no `\uXXXX` escaping.
// This is different from every OTHER json.dumps call in the Python source
// (eval_metadata.json, metrics.json, timing.json), which all explicitly
// pass `ensure_ascii=False, indent=2` -- those are already reproduced
// correctly by plain `JSON.stringify(value, null, 2)` (JS never escapes
// non-ASCII by default, and its 2-space `indent` output is byte-compatible
// with Python's).
//
// A hand-written recursive serializer is used instead of post-processing
// `JSON.stringify(value)`'s compact output with a separator-inserting
// regex: telling "a literal comma/colon inside a quoted string" apart from
// "a structural comma/colon" with a regex is exactly the kind of trap that
// looks fine until a value contains one -- building the separators in
// directly sidesteps it entirely.
//
// The `\uXXXX` escaping regex is a local copy of `aggregate_benchmark.ts`'s
// private `NON_PRINTABLE_ASCII`/`toPythonJson` (not exported there, so not
// importable) -- see that file's own comment for the exact character-range
// rationale (Python's `ESCAPE_ASCII` pattern is `[^\ -~]`, "not space
// through tilde"; JSON.stringify's own string quoting already escapes
// control characters 0x00-0x1f and quote/backslash the way JSON requires
// either way, so only 0x7f (DEL) and everything from 0x80 up need the
// extra pass).
const NON_PRINTABLE_ASCII_RANGE_START = String.fromCharCode(127); // DEL
const NON_PRINTABLE_ASCII_RANGE_END = String.fromCharCode(65535); // U+FFFF
const NON_PRINTABLE_ASCII = new RegExp(
  "[" + NON_PRINTABLE_ASCII_RANGE_START + "-" + NON_PRINTABLE_ASCII_RANGE_END + "]",
  "g",
);

function pyJsonString(value: string, ensureAscii: boolean): string {
  // JSON.stringify on a bare string already produces a correctly quoted and
  // escaped JSON string literal (control chars, quotes, backslashes) --
  // only the extra ensure_ascii=True pass is conditionally needed on top
  // of that.
  const quoted = JSON.stringify(value);
  return ensureAscii
    ? quoted.replace(NON_PRINTABLE_ASCII, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"))
    : quoted;
}

function pyJsonStringify(value: unknown, ensureAscii: boolean): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return pyJsonString(value, ensureAscii);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => pyJsonStringify(item, ensureAscii)).join(", ") + "]";
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([key, val]) => `${pyJsonString(key, ensureAscii)}: ${pyJsonStringify(val, ensureAscii)}`,
    );
    return "{" + entries.join(", ") + "}";
  }
  return "null";
}

/** Python's `json.dumps(value)` (no keyword arguments): default separators
 * `(", ", ": ")` and default `ensure_ascii=True`. Used for `main()`'s two
 * stdout result lines -- every artifact written to disk goes through plain
 * `JSON.stringify(value, null, 2)` instead (see the comment above). Pass
 * `{ ensureAscii: false }` for the `json.dumps(value, ensure_ascii=False)`
 * shape (same spaced separators, no `\uXXXX` escaping) -- used by
 * `eventsToJsonl()` below. */
export function pyJsonDumps(value: unknown, options: { ensureAscii?: boolean } = {}): string {
  return pyJsonStringify(value, options.ensureAscii ?? true);
}

// ---------------------------------------------------------------------------
// sandbox population -- pure half

/** Every platform discovery-root name, whether or not the running CLI reads
 * it. `copyBack`'s stray sweep must exempt ALL of them: a sandbox built from
 * a sandbox-base snapshot can carry a discovery root the current CLI never
 * looks at, and sweeping that tree would copy an entire mounted skill --
 * per-platform binary included -- into `runDir/outputs/_workdir/`. A mount
 * tree is an INPUT, never evidence, regardless of which CLI is running. */
export const MOUNT_DIR_NAMES = [".claude", ".agents"] as const;

/** The configuration name that means "no skill" -- the control half of a
 * paired comparison. Must stay a member of `KNOWN_CONFIGURATIONS`
 * (`core/domain/run_iteration.ts`); a test pins the two together, because a
 * silent drift here would not fail anything: the run would still execute,
 * just with the wrong half of the pair measured. Declared here rather than
 * imported to keep the two domain modules acyclic. */
export const BASELINE_CONFIGURATION = "without_skill";

/** Platform discovery-root name at the sandbox's top level -- present
 * (empty, for baseline runs, or with a mounted skill) regardless of
 * configuration, so both configurations share identical CLI flags. */
export function mountDirName(cli: string): string {
  return cli === "codex" ? ".agents" : ".claude";
}

/** Reject an absolute path or one whose repo_root/sandbox join escapes
 * containment. Checked on BOTH sides: the repo_root side guards against
 * reading outside the repo (e.g. the runbook itself); the sandbox side
 * guards against writing outside the (auto-cleaned) sandbox into the OS
 * temp root. Throws FixturePathEscapeError; never partially validates. Pure
 * (path arithmetic only, no fs) -- `copyFixtures` (use-case) calls this
 * BEFORE touching the filesystem for any entry. */
export function validateFixturePath(relPath: string, repoRoot: string, sandbox: string): void {
  if (isAbsolute(relPath)) {
    throw new FixturePathEscapeError(relPath);
  }

  const repoRootResolved = resolve(repoRoot);
  if (!isRelativeTo(repoRootResolved, resolve(repoRootResolved, relPath))) {
    throw new FixturePathEscapeError(relPath);
  }

  const sandboxResolved = resolve(sandbox);
  if (!isRelativeTo(sandboxResolved, resolve(sandboxResolved, relPath))) {
    throw new FixturePathEscapeError(relPath);
  }
}

// ---------------------------------------------------------------------------
// fixture-exercise guard -- a target under runbooks/fixtures/ is exercise
// material: its runs execute in a temp workspace and survive only as a
// snapshot inside a real iteration workspace, never as first-class
// runbooks/<id>.yaml or result/<id>/ entries in the repo.

/** Reserved snapshot dirname inside a real iteration workspace. Evidence
 * from a fixture exercise lands under
 * `result/<id>/iteration-N/fixture-exercises/<slug>/`; run discovery
 * (grade_result's findRunDirs) skips this segment the same way it skips
 * harness-failures/ and skills-as-run/. */
export const FIXTURE_EXERCISE_DIRNAME = "fixture-exercises";

/** True when `path` — repo-relative, ./- or ../-relative, or absolute, with
 * either separator — points into runbooks/fixtures/: fixture-exercise
 * material, never a first-class eval target inside the repo. */
export function isFixtureExerciseTarget(path: string | null | undefined): boolean {
  if (!path) return false;
  const norm = String(path).replaceAll("\\", "/");
  return norm.startsWith("runbooks/fixtures/") || norm.includes("/runbooks/fixtures/");
}

/** The repo root implied by a fixture path (resolved against the given
 * `cwd`): the prefix before its `/runbooks/fixtures/` segment, or null when
 * the path has no such segment (or the segment sits at the filesystem root
 * — no usable repo prefix). Used where no --repo-root flag exists
 * (run_eval) to anchor the containment check without guessing. Takes an
 * explicit `cwd` so this stays a pure computation (core never reads
 * `process.cwd()` itself). */
export function repoRootFromFixturePath(cwd: string, path: string): string | null {
  const norm = resolve(cwd, path).replaceAll("\\", "/");
  const idx = norm.lastIndexOf("/runbooks/fixtures/");
  return idx > 0 ? norm.slice(0, idx) : null;
}

/** Enforce the destination side of the fixture-exercise contract: when
 * `target` is fixture-exercise material, `destination` (resolved against
 * `cwd`) must sit outside `repoRoot` or inside a `fixture-exercises/`
 * snapshot segment — anything else throws UsageError. A null `repoRoot`
 * (underivable) skips the check rather than guessing. Takes an explicit
 * `cwd` for the same purity reason as `repoRootFromFixturePath`. */
export function assertFixtureExerciseDestination(
  target: string | null | undefined,
  destination: string,
  repoRoot: string | null,
  cwd: string,
): void {
  if (!isFixtureExerciseTarget(target)) return;
  const destinationAbs = resolve(cwd, destination);
  if (destinationAbs.split(/[\\/]+/).includes(FIXTURE_EXERCISE_DIRNAME)) return;
  if (repoRoot === null) return;
  if (!isRelativeTo(resolve(cwd, repoRoot), destinationAbs)) return;
  throw new UsageError(
    `'${target}' is fixture-exercise material (runbooks/fixtures/): its eval runs never land in the repo. ` +
      `Run it in a workspace outside the repo (e.g. under mktemp -d) and keep only a snapshot inside the invoking ` +
      `runbook's iteration dir (e.g. result/<id>/iteration-N/${FIXTURE_EXERCISE_DIRNAME}/<slug>/), or point the ` +
      `destination at such a ${FIXTURE_EXERCISE_DIRNAME}/ dir directly — refusing to write '${destination}'`,
  );
}

// ---------------------------------------------------------------------------
// executor-carrier guard -- the sensor side of the runbook's declared
// `executor` (schemas.md § runbook; per-carrier contracts:
// references/execution-modes.md). Exists because the substitution it blocks
// is otherwise SILENT: an agent that copies a baseline-arm run-behavioral
// command and flips `--configuration` to the primary arm has quietly
// promoted a subagent iteration to an unasked-for cli run -- wrong cost,
// wrong result stratum, no report caveat.

/** The paired comparison's PRIMARY-arm configuration names. Under
 * `executor: subagent` these run as in-session subagents (the carrier's
 * whole point); only the baseline arms stay on the hermetic CLI --
 * `without_skill` by contract (a subagent baseline is not skill-free), and
 * `old_skill` because a snapshot can't be mounted into a live session that
 * already carries the new version. */
export const PRIMARY_ARM_CONFIGURATIONS: ReadonlySet<string> = new Set(["with_skill", "new_skill"]);

/** Enforce the carrier the runbook declares. Throws UsageError when
 * `executor` is the literal "subagent" and the invocation belongs to the
 * subagent side of that carrier's split: a primary-arm `configuration`, or
 * `configuration: null` meaning a whole-batch orchestrator
 * (run-iteration / run-runbook), which is the cli carrier regardless of
 * arm. `override` (the --override-executor flag) forces the run through --
 * its results then belong to the cli stratum, never comparable with
 * subagent-carrier numbers. Any other `executor` value (including a
 * missing one, for eval-set mode) passes untouched. */
export function assertDeclaredCarrier(
  executor: unknown,
  configuration: string | null,
  override: boolean,
): void {
  if (executor !== "subagent" || override) return;
  if (configuration !== null && !PRIMARY_ARM_CONFIGURATIONS.has(configuration)) return;
  const what =
    configuration === null
      ? "this batch orchestrator is the cli carrier"
      : `configuration '${configuration}' is a primary arm, which that carrier runs as in-session subagents`;
  throw new UsageError(
    `runbook declares executor: subagent — ${what}. ` +
      `Follow the subagent choreography (eval-skill SKILL.md § Runbooks; run-behavioral serves only baseline arms there), ` +
      `edit the runbook's executor to 'cli' for a hermetic run, or pass --override-executor to force this one ` +
      `(forced results belong to the cli stratum, never comparable with subagent-carrier numbers)`,
  );
}

export function buildPrompt(evalSpec: EvalSpec): string {
  return evalSpec.prompt + PROMPT_SUFFIX;
}

// ---------------------------------------------------------------------------
// metrics.json derivation -- pure per-CLI event parsers; `files_created`
// reads outputsDir, so the full `deriveMetrics(cli, events, transcript,
// outputsDir)` assembly lives in the use-case (it calls these two).
// Documented, deterministic; a part with no evidence in the events stays at
// its zero/empty value, never fabricated beyond that (there is no "missing"
// state for a count, unlike timing.json's money/token fields -- an absent
// tool call IS zero tool calls).

export interface MetricsParts {
  toolCalls: Record<string, number>;
  totalToolCalls: number;
  totalSteps: number;
  errorsEncountered: number;
  outputChars: number;
}

export function deriveMetricsClaude(events: unknown[]): MetricsParts {
  const toolCalls: Record<string, number> = {};
  let totalSteps = 0;
  let errorsEncountered = 0;
  let lastResultEvent: Record<string, unknown> | null = null;

  for (const raw of events) {
    const event = asRecord(raw);
    const etype = event["type"];
    if (etype === "assistant") {
      totalSteps += 1;
      const message = asRecord(event["message"]);
      const content = Array.isArray(message["content"]) ? message["content"] : [];
      for (const rawItem of content) {
        const item = asRecord(rawItem);
        if (item["type"] === "tool_use") {
          const name = asStr(item["name"], "?");
          toolCalls[name] = (toolCalls[name] ?? 0) + 1;
        }
      }
    } else if (etype === "user") {
      const message = asRecord(event["message"]);
      const content = Array.isArray(message["content"]) ? message["content"] : [];
      for (const rawItem of content) {
        const item = asRecord(rawItem);
        if (item["type"] === "tool_result" && item["is_error"]) {
          errorsEncountered += 1;
        }
      }
    } else if (etype === "result") {
      lastResultEvent = event; // last one wins, mirrors extractUsage()
    }
  }

  let outputChars = 0;
  if (lastResultEvent !== null) {
    const resultText = lastResultEvent["result"];
    if (typeof resultText === "string") {
      outputChars = resultText.length;
    }
  }

  return {
    toolCalls,
    totalToolCalls: Object.values(toolCalls).reduce((a, b) => a + b, 0),
    totalSteps,
    errorsEncountered,
    outputChars,
  };
}

function codexItemType(event: Record<string, unknown>): string {
  const item = event["item"];
  if (isRecord(item)) {
    return asStr(item["type"]) || asStr(item["item_type"]);
  }
  return "";
}

export function deriveMetricsCodex(events: unknown[]): MetricsParts {
  const toolCalls: Record<string, number> = {};
  let totalSteps = 0;
  let errorsEncountered = 0;
  let lastAgentMessage: string | null = null;

  for (const raw of events) {
    const event = asRecord(raw);
    if (event["type"] !== "item.completed") continue;
    const item = asRecord(event["item"]);
    const itemType = codexItemType(event);

    if (itemType === "agent_message") {
      totalSteps += 1;
      const text = item["text"];
      if (typeof text === "string") {
        lastAgentMessage = text; // last one wins
      }
    }

    if (!CODEX_PROSE_ITEM_TYPES.has(itemType)) {
      toolCalls[itemType] = (toolCalls[itemType] ?? 0) + 1;
      if (itemType === "command_execution") {
        const exitCode = item["exit_code"];
        if (typeof exitCode === "number" && exitCode !== 0) {
          errorsEncountered += 1;
        }
      }
    }
  }

  const outputChars = lastAgentMessage ? lastAgentMessage.length : 0;
  return {
    toolCalls,
    totalToolCalls: Object.values(toolCalls).reduce((a, b) => a + b, 0),
    totalSteps,
    errorsEncountered,
    outputChars,
  };
}

// ---------------------------------------------------------------------------
// live-stream event summaries (--stream)

const SUMMARY_SNIPPET_MAX = 80;

/** Collapse to one line (all whitespace runs -> single spaces) and cap at
 * SUMMARY_SNIPPET_MAX chars -- stderr progress lines must never wrap or
 * carry raw newlines. */
function summarySnippet(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > SUMMARY_SNIPPET_MAX ? `${collapsed.slice(0, SUMMARY_SNIPPET_MAX)}…` : collapsed;
}

/** One-line human summary of a single stream event, for `--stream`'s live
 * stderr feed. Understands the same claude/codex shapes deriveMetricsClaude/
 * deriveMetricsCodex parse; anything else -- partial-message deltas, unknown
 * types, non-objects -- returns null, meaning "print nothing" (the live
 * events file still records every event verbatim). */
export function eventSummary(event: unknown): string | null {
  if (!isRecord(event)) return null;
  const etype = event["type"];

  if (etype === "system") {
    if (event["subtype"] !== "init") return null;
    const model = asStr(event["model"]);
    return model ? `init model=${model}` : "init";
  }

  if (etype === "assistant") {
    const message = asRecord(event["message"]);
    const content = Array.isArray(message["content"]) ? message["content"] : [];
    const parts: string[] = [];
    for (const rawItem of content) {
      const item = asRecord(rawItem);
      if (item["type"] === "tool_use") {
        parts.push(`tool_use ${asStr(item["name"], "?")}`);
      } else if (item["type"] === "text" && typeof item["text"] === "string" && item["text"].trim() !== "") {
        parts.push(`text "${summarySnippet(item["text"])}"`);
      }
    }
    return parts.length > 0 ? parts.join("; ") : null;
  }

  if (etype === "user") {
    const message = asRecord(event["message"]);
    const content = Array.isArray(message["content"]) ? message["content"] : [];
    let results = 0;
    let errors = 0;
    for (const rawItem of content) {
      const item = asRecord(rawItem);
      if (item["type"] === "tool_result") {
        results += 1;
        if (item["is_error"]) errors += 1;
      }
    }
    if (results === 0) return null;
    let line = "tool_result";
    if (results > 1) line += ` x${results}`;
    if (errors > 0) line += ` (${errors} error${errors > 1 ? "s" : ""})`;
    return line;
  }

  if (etype === "result") {
    const resultText = event["result"];
    const chars = typeof resultText === "string" ? resultText.length : 0;
    let line = `result ${chars} chars`;
    const cost = event["total_cost_usd"];
    if (typeof cost === "number") line += ` cost=$${cost}`;
    const api = event["duration_api_ms"];
    if (typeof api === "number") line += ` api=${api}ms`;
    return line;
  }

  if (etype === "item.completed") {
    const item = asRecord(event["item"]);
    const itemType = codexItemType(event);
    if (itemType === "") return null;
    if (itemType === "agent_message" && typeof item["text"] === "string") {
      return `${itemType} "${summarySnippet(item["text"])}"`;
    }
    if (itemType === "command_execution") {
      let line = itemType;
      const exitCode = item["exit_code"];
      if (typeof exitCode === "number") line += ` exit=${exitCode}`;
      const command = item["command"];
      if (typeof command === "string" && command.trim() !== "") line += ` "${summarySnippet(command)}"`;
      return line;
    }
    return itemType;
  }

  return null;
}

// ---------------------------------------------------------------------------
// timing.json

/** timing.json v2: driver.extractUsage()'s four-key contract (total_tokens,
 * tokens, total_cost_usd, duration_api_ms) plus this run's wall-clock
 * duration and provenance. `usage` is merged, not mutated. */
export function buildTiming(
  usage: Record<string, unknown>,
  durationMs: number | null,
  model: string | null,
  effort: string | null,
  cli: string,
): Record<string, unknown> {
  const timing: Record<string, unknown> = { ...usage };
  timing["duration_ms"] = durationMs;
  timing["total_duration_seconds"] = durationMs !== null ? pythonRound(durationMs / 1000, 1) : null;
  timing["model"] = model;
  timing["effort"] = effort;
  timing["cli"] = cli;
  return timing;
}

// ---------------------------------------------------------------------------
// events.jsonl (used for both the success path and, when partial events
// exist, a harness-failure quarantine)

export function eventsToJsonl(events: unknown[]): string {
  // Python: `json.dumps(event, ensure_ascii=False)` per event -- indent is
  // still None/default here, so the default spaced separators `(", ", ": ")`
  // still apply (see the Fix round 1 comment above pyJsonDumps); only the
  // ensure_ascii escaping is turned off. Plain `JSON.stringify(event)` was
  // missing the separator spacing entirely (a Fix round 1 finding, not
  // originally flagged but the same root cause).
  const lines = events.map((event) => pyJsonDumps(event, { ensureAscii: false }));
  return lines.join("\n") + (lines.length > 0 ? "\n" : "");
}
