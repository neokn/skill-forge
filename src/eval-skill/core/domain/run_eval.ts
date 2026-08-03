/** Core domain: `run_eval`'s pure types and pure functions -- moved verbatim
 * from the flat `run_eval.ts` (behavior-pinned; do not "improve"). Nothing
 * here touches `node:fs`/`Bun.*`/`process.*` or spawns a subprocess; the
 * side-effecting halves (`findProjectRoot`'s directory walk, `runEval`'s
 * worker pool) live in `core/application/use-cases/run_eval.ts`.
 *
 * `UsageError` is NOT redefined here -- Task 13 unifies it into
 * `shared/errors.ts` (already created by Task 1, same `extends Error {}`
 * shape as this module's pre-migration `export class UsageError extends
 * Error {}`); `validateEvalSet` below imports and throws that shared class,
 * and `composition/run_eval.ts` re-exports it directly from `shared/errors`
 * so `UsageError` stays the exact same identity every
 * `instanceof`/`.toThrow(UsageError)` check in `tests/run_eval.test.ts`
 * already relies on. `run_iteration` keeps its own separate `UsageError`
 * class -- the two were never the same identity pre-migration and no test
 * exercises them crossing, so leaving them separate preserves observable
 * behavior exactly. */

import { UsageError } from "../../shared/errors";
import { pyTypeName } from "../../shared/py";

// ---------------------------------------------------------------------------
// Domain types

/** One entry of an eval set (--eval-set JSON array, or a runbook's
 * `trigger_evals[]`). Extra keys are tolerated (not stripped), matching
 * Python's tolerant dict access. */
export interface TriggerEvalItem {
  query: string;
  should_trigger: boolean;
  [key: string]: unknown;
}

export interface TriggerEvalResult {
  query: string;
  should_trigger: boolean;
  trigger_rate: number | null;
  triggers: number;
  runs: number;
  errors: number;
  pass: boolean | null;
}

export interface EvalSummary {
  total: number;
  passed: number;
  failed: number;
  inconclusive: number;
}

/** `cli` is typed as the bare literal union (not the
 * `core/application/services/executors/index.ts`-layer `CliName`) so this
 * domain module has no cross-layer type import -- `core/domain/**` may only
 * import `core/domain/**`/`shared/**` (dependency-rule table), and the two
 * unions are structurally identical, so any `CliName`-typed caller value is
 * assignable here without a cast. Same convention `core/domain/improve_description.ts`'s
 * `finalResponse` already established. */
export type CliNameLiteral = "claude" | "codex";

/** Exact shape of `run_eval()`'s return dict -- `run_loop.py` reads
 * `all_results["results"]` off this directly, never through `main()`'s
 * added `effort`/`runbook` keys (those two are added by `main()` only, see
 * `EvalOutput` below). */
export interface RunEvalResult {
  skill_name: string;
  description: string;
  cli: CliNameLiteral;
  results: TriggerEvalResult[];
  summary: EvalSummary;
}

/** `main()`'s printed JSON: `RunEvalResult` plus `effort` (always present,
 * `null` when not given) and `runbook` (present ONLY in --runbook mode --
 * literally absent, not `null`, in --eval-set mode; see
 * `test_eval_set_mode_output_gains_null_effort_and_no_runbook_key`). */
export interface EvalOutput extends RunEvalResult {
  effort: string | null;
  runbook?: string | null;
}

/** The slice of an executor driver's surface `runEval` actually calls --
 * narrower than `executors/index.ts`'s full `ExecutorModule` union so a
 * test can substitute a minimal fake (`{ runTriggerQuery: async () => ...
 * }`) without satisfying every other export those modules happen to have.
 * The real `getExecutor` return value still structurally satisfies this
 * (it has `runTriggerQuery` plus more), so assigning it to `deps.getExecutor`
 * in composition is a normal, safe widening-to-narrower-interface
 * assignment. */
export interface TriggerDriver {
  runTriggerQuery: (
    query: string,
    skillName: string,
    skillDescription: string,
    timeout: number,
    projectRoot: string,
    options?: { model?: string | null; effort?: string | null },
  ) => Promise<boolean>;
}

export interface RunEvalOptions {
  evalSet: TriggerEvalItem[];
  skillName: string;
  description: string;
  numWorkers: number;
  timeout: number;
  projectRoot: string;
  cli: CliNameLiteral;
  runsPerQuery?: number;
  triggerThreshold?: number;
  model?: string | null;
  effort?: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python truthiness for values that can come out of a loaded runbook's
 * `.get(...)` (None, an absent key, a present-but-empty list/mapping/
 * string, `0`, `False`) -- JS's own falsiness disagrees on `{}`/`[]` (both
 * truthy in JS). A local copy of `utils.ts`'s private (unexported)
 * `isPyFalsy` -- not reachable from here without either exporting it from
 * `utils.ts` (a different task's owned, already-reviewed file) or
 * duplicating this small pure predicate; duplicating it is the lower-risk
 * choice. Exported (unlike the pre-migration flat script's private
 * version) so `adapters/primary/cli/commands/run_eval.ts`'s `main()` can
 * reuse it -- pure logic belongs in domain, not reimplemented in the CLI
 * adapter. */
export function isPyFalsy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

// ---------------------------------------------------------------------------
// _validate_eval_set

/** Port of `_validate_eval_set`: validates the trigger-eval set's shape
 * once, before any pool work, for both --runbook (`trigger_evals[]`) and
 * --eval-set (JSON array) input modes -- the set must be a list; every
 * entry must be a mapping containing a string `query` and a boolean
 * `should_trigger` (extra keys tolerated). Throws `UsageError` naming the
 * offending entry (by index) or field. `main()` catches it, prints `ERROR:
 * <message>` to stderr, and exits 2 -- never an uncaught crash from
 * `runEval()`'s worker pool assuming the contract already holds (matching
 * Python's `_validate_eval_set`, which calls `sys.exit(2)` directly; this
 * port routes the same outcome through one exception type so `main()` has
 * a single place that turns "usage error" into "print + exit 2"). */
export function validateEvalSet(evalSet: unknown): TriggerEvalItem[] {
  if (!Array.isArray(evalSet)) {
    throw new UsageError(`trigger eval set must be a list (got ${pyTypeName(evalSet)})`);
  }
  evalSet.forEach((item, idx) => {
    if (!isPlainObject(item)) {
      throw new UsageError(`trigger eval #${idx} is malformed: not a mapping (got ${pyTypeName(item)})`);
    }
    if (!("query" in item)) {
      throw new UsageError(`trigger eval #${idx} is malformed: missing 'query'`);
    }
    if (typeof item["query"] !== "string") {
      throw new UsageError(
        `trigger eval #${idx} is malformed: 'query' must be a string (got ${pyTypeName(item["query"])})`,
      );
    }
    if (!("should_trigger" in item)) {
      throw new UsageError(`trigger eval #${idx} is malformed: missing 'should_trigger'`);
    }
    if (typeof item["should_trigger"] !== "boolean") {
      throw new UsageError(
        `trigger eval #${idx} is malformed: 'should_trigger' must be a boolean ` +
          `(got ${pyTypeName(item["should_trigger"])})`,
      );
    }
  });
  return evalSet as TriggerEvalItem[];
}

// ---------------------------------------------------------------------------
// formatEvalOutputJson

/** Python's `json.dumps` defaults to `ensure_ascii=True`: every character
 * at or above U+007F (DEL) is emitted as a `\uXXXX` escape, never a raw
 * multi-byte UTF-8 sequence -- Python's own `ESCAPE_ASCII` pattern is
 * `[^\ -~]`, i.e. "not space through tilde", so DEL itself (one past `~`)
 * is escaped too, not just 0x80 and above. `JSON.stringify` always emits
 * raw characters. `description`/`query`/`skill_name` are user-authored text
 * in a multilingual project -- the moment one contains, say, `café` or
 * `日本語`, this port's stdout would otherwise diverge byte-for-byte from
 * Python's, exactly the surface constraint 1's "產物 JSON 逐字一致" rule is
 * about. Verified live: `json.dumps({"d": "café 日本語 😀"})` -> `"café
 * 日本語 😀"` -- note the emoji (astral, U+1F600)
 * renders as TWO `\uXXXX` escapes, one per UTF-16 surrogate half, not one
 * `\u{1f600}`. JS strings are themselves sequences of UTF-16 code units
 * (an astral character IS already stored as a surrogate pair), so
 * `charCodeAt` per matched code unit reproduces exactly that -- no special
 * casing needed for astral characters. Every JSON structural character
 * (braces/brackets/colon/comma/quote/digit/whitespace/`true`/`false`/
 * `null`) is ASCII, so a non-ASCII code unit can only ever appear inside a
 * string value's content -- a global regex replace over the whole
 * stringified text is safe without parsing JSON structure. */
const ASCII_UPPER_BOUND = 0x7f; // DEL; this code unit and above get escaped

function escapeNonAsciiLikePython(text: string): string {
  let result = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= ASCII_UPPER_BOUND) {
      result += String.fromCharCode(92, 117) + code.toString(16).padStart(4, "0");
    } else {
      result += text[i];
    }
  }
  return result;
}

/** `json.dumps(output, indent=2)` renders a genuine Python float that
 * happens to equal a whole number with a trailing `.0` (e.g. `1.0`,
 * `0.0`); `JSON.stringify` never distinguishes int from float, so a
 * whole-number `trigger_rate` (exactly 0 or 1, both COMMON verdicts -- a
 * skill that never/always triggers) would otherwise serialize as bare
 * `1`/`0`, breaking the port's byte-identical-JSON-schema contract.
 * `trigger_rate` is the only float-typed field anywhere in this output
 * shape (`triggers`/`runs`/`errors`/`total`/`passed`/`failed`/
 * `inconclusive` are always genuine Python ints, via `sum()`/`len()`), so
 * this single targeted, key-name-anchored post-process is sufficient. The
 * optional decimal-part capture group prevents a false match against an
 * already-fractional value like `0.6666666666666666`. Combined with
 * `escapeNonAsciiLikePython` above -- the two touch disjoint character
 * classes (ASCII digits immediately after the literal key name vs.
 * non-ASCII code units anywhere), so application order doesn't matter.
 * Verified: Python's `json.dumps(indent=2)` and `JSON.stringify(obj, null,
 * 2)` agree on every other formatting detail (empty `[]`/`{}`,
 * comma/newline placement, null/boolean rendering) -- these two are the
 * only discrepancies.
 *
 * Factored out (unchanged behavior -- pure extraction, no new tests needed
 * for THIS function itself) so `formatEvalOutputFileJson` below, which
 * wraps `output` with an added file-only `invocation` key, renders every
 * one of `output`'s own keys byte-identical to what stdout prints, not
 * just structurally equivalent JSON. */
function formatJsonPythonStyle(value: unknown): string {
  const json = JSON.stringify(value, null, 2);
  const withFloatFix = json.replace(
    /"trigger_rate": (-?\d+)(\.\d+)?/g,
    (match, intPart: string, decPart: string | undefined) => (decPart ? match : `"trigger_rate": ${intPart}.0`),
  );
  return escapeNonAsciiLikePython(withFloatFix);
}

export function formatEvalOutputJson(output: EvalOutput): string {
  return formatJsonPythonStyle(output);
}

// ---------------------------------------------------------------------------
// formatEvalOutputFileJson -- `--out PATH`'s file contents (additive; see
// docs/superpowers/specs/2026-08-02-runbook-report-design.md § "Pipeline
// changes" item 1). Stdout's own `formatEvalOutputJson` above is completely
// unchanged by this -- `main()` still prints exactly that, exactly as
// before, with or without `--out`.

/** The `--out` file's one added top-level block, recording what actually
 * ran: the bound CLI and the `--model`/`--effort` flag VALUES (not the
 * resolved/defaulted values anything downstream may compute) -- `null` for
 * either when the flag was not given on the command line, never omitted.
 * `cli` is always present (the flag itself is required). */
export interface RunEvalInvocation {
  cli: CliNameLiteral;
  model: string | null;
  effort: string | null;
}

/** Port of `--out PATH`'s file contents: the exact `output` object stdout
 * already prints via `formatEvalOutputJson`, wrapped with ONE added
 * top-level key, `invocation`, placed FIRST -- every one of `output`'s own
 * keys follows, in their existing order, untouched (object-spread
 * preserves insertion order, and `JSON.stringify` iterates own string keys
 * in that same order, so `invocation` lands first in the serialized text
 * too). 2-space indent + trailing newline, per the file's own contract --
 * the file I/O itself (`mkdirSync`+`writeFileSync`) lives in
 * `core/application/use-cases/run_eval.ts`'s `writeEvalOutputFile`, kept
 * out of this pure formatter. */
export function formatEvalOutputFileJson(invocation: RunEvalInvocation, output: EvalOutput): string {
  return `${formatJsonPythonStyle({ invocation, ...output })}\n`;
}
