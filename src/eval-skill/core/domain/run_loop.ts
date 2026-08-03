/** Core domain: `run_loop`'s pure types and pure functions -- moved verbatim
 * from the flat `run_loop.ts` (behavior-pinned; do not "improve"). Nothing
 * here touches `node:fs`/`Bun.*`/`process.*`/`console.*`; the side-effecting
 * halves (the eval+improve loop's orchestration, its own `printEvalStats`
 * verbose logging) live in `core/application/use-cases/run_loop.ts`.
 *
 * `TriggerEvalItem`/`TriggerEvalResult`/`CliNameLiteral` are Task 13's
 * `core/domain/run_eval.ts` types, imported (not redefined) -- same
 * domain-to-domain import `core/domain/**` is allowed (dependency-rule
 * table). `CliNameLiteral` is used here (not the
 * `core/application/services/executors/index.ts`-layer `CliName`) for the
 * exact same reason `core/domain/run_eval.ts` itself uses it: this domain
 * module may only import `core/domain/**`/`shared/**` (machine-enforced),
 * and the two unions are structurally identical. */

import { basename, join } from "node:path";
import type { CliNameLiteral, TriggerEvalItem, TriggerEvalResult } from "./run_eval";

// ---------------------------------------------------------------------------
// summarize_results

/** The one field `summarize_results` reads off each result -- kept
 * deliberately loose (not `TriggerEvalResult`) so the ported pytest
 * fixtures, which construct minimal `{"pass": ...}` dicts, type-check
 * without transcribing every other field. Deliberately no index signature:
 * a real `run_eval()` result row (`TriggerEvalResult`) already satisfies
 * `{pass: ...}` structurally without one, and adding one would instead
 * *block* passing a `TriggerEvalResult[]` here (TypeScript does not treat a
 * closed interface as automatically satisfying another type's index
 * signature, even when every declared property lines up). */
export interface PassResult {
  pass: boolean | null;
}

export interface EvalTally {
  passed: number;
  failed: number;
  inconclusive: number;
  total: number;
}

/** `summarize_results()`: a three-state tally. A `pass` of `null` is a
 * harness-inconclusive query -- it is neither a pass nor a fail and must
 * never feed the improve loop. */
export function summarizeResults(results: PassResult[]): EvalTally {
  let passed = 0;
  let failed = 0;
  let inconclusive = 0;
  for (const r of results) {
    if (r.pass === true) passed += 1;
    else if (r.pass === false) failed += 1;
    else inconclusive += 1;
  }
  return { passed, failed, inconclusive, total: results.length };
}

// ---------------------------------------------------------------------------
// split_eval_set
//
// Deviation (constraint 15, disclosed): Python seeds CPython's Mersenne
// Twister (`random.seed(seed); random.shuffle(...)`) -- an exact algorithm
// this port does not reimplement. No pytest exercises this function at all
// (both `test_run_loop.py` cases use holdout=0, bypassing it entirely), so
// cross-language identical shuffle ORDER was never a load-bearing property;
// only same-seed determinism *within* one run is. This uses a small
// deterministic PRNG (mulberry32) + Fisher-Yates instead, matching the same
// stratify-then-shuffle-then-split structure as the Python original.

function mulberry32(seed: number): () => number {
  let a = seed;
  return function next(): number {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

/** `split_eval_set()`: split the eval set into train/test, stratified by
 * `should_trigger`, each group shuffled then divided at
 * `max(1, floor(len * holdout))` from the front (the test slice) with the
 * remainder as train. */
export function splitEvalSet(
  evalSet: TriggerEvalItem[],
  holdout: number,
  seed = 42,
): [TriggerEvalItem[], TriggerEvalItem[]] {
  const trigger = evalSet.filter((e) => e.should_trigger);
  const noTrigger = evalSet.filter((e) => !e.should_trigger);

  const rng = mulberry32(seed);
  const shuffledTrigger = shuffled(trigger, rng);
  const shuffledNoTrigger = shuffled(noTrigger, rng);

  const nTriggerTest = Math.max(1, Math.floor(shuffledTrigger.length * holdout));
  const nNoTriggerTest = Math.max(1, Math.floor(shuffledNoTrigger.length * holdout));

  const testSet = [...shuffledTrigger.slice(0, nTriggerTest), ...shuffledNoTrigger.slice(0, nNoTriggerTest)];
  const trainSet = [...shuffledTrigger.slice(nTriggerTest), ...shuffledNoTrigger.slice(nNoTriggerTest)];
  return [trainSet, testSet];
}

// ---------------------------------------------------------------------------
// run_loop's data shapes

export interface RunLoopHistoryEntry {
  iteration: number;
  description: string;
  train_passed: number;
  train_failed: number;
  train_inconclusive: number;
  train_total: number;
  train_results: TriggerEvalResult[];
  test_passed: number | null;
  test_failed: number | null;
  test_inconclusive: number | null;
  test_total: number | null;
  test_results: TriggerEvalResult[] | null;
  // Back-compat aliases for the report generator (mirrors run_loop.py's own
  // "For backward compat with report generator" comment).
  passed: number;
  failed: number;
  total: number;
  results: TriggerEvalResult[];
}

export interface RunLoopOutput {
  cli: CliNameLiteral;
  exit_reason: string;
  original_description: string;
  best_description: string;
  best_score: string;
  best_train_score: string;
  best_test_score: string | null;
  final_description: string;
  iterations_run: number;
  holdout: number;
  train_size: number;
  test_size: number;
  history: RunLoopHistoryEntry[];
}

export interface RunLoopOptions {
  evalSet: TriggerEvalItem[];
  skillPath: string;
  descriptionOverride: string | null;
  numWorkers: number;
  timeout: number;
  maxIterations: number;
  runsPerQuery: number;
  triggerThreshold: number;
  holdout: number;
  model: string;
  cli: CliNameLiteral;
  verbose: boolean;
  liveReportPath?: string | null;
  logDir?: string | null;
}

// ---------------------------------------------------------------------------
// small pure helpers `runLoop()`'s orchestration reads off the history it
// builds -- none of these touch fs/process/Bun/console, so (unlike
// `printEvalStats`, which does) they belong here rather than alongside
// `runLoop` itself.

/** Python `max(items, key=...)`: first-max-wins on ties; throws (mirroring
 * `ValueError: max() arg is an empty sequence`) on an empty list -- real
 * `run_loop()` always has at least one history entry by the time this
 * runs (the for-loop body executes at least once whenever `maxIterations`
 * is positive), so this only matters for a pathological `maxIterations <=
 * 0` call, where Python itself crashes the same way. */
export function maxBy<T>(items: T[], key: (item: T) => number): T {
  if (items.length === 0) {
    throw new Error("max() arg is an empty sequence");
  }
  let best = items[0]!;
  let bestKey = key(best);
  for (let i = 1; i < items.length; i++) {
    const item = items[i]!;
    const k = key(item);
    if (k > bestKey) {
      best = item;
      bestKey = k;
    }
  }
  return best;
}

export function hasConcludedPass(r: TriggerEvalResult): r is TriggerEvalResult & { pass: boolean } {
  return r.pass !== null;
}

/** Strip `test_*` keys, then strip inconclusive (`pass: null`) rows from
 * the `results`/`train_results` arrays -- port of `run_loop.py`'s blinding
 * step ahead of every `improve_description()` call: the improvement model
 * must never see test scores, and inconclusive queries carry no signal
 * about the description (rewriting from harness noise is how bad
 * descriptions get shipped). */
export function blindHistoryEntry(h: RunLoopHistoryEntry): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(h)) {
    if (!key.startsWith("test_")) entry[key] = value;
  }
  for (const key of ["results", "train_results"]) {
    const value = entry[key];
    if (Array.isArray(value)) {
      entry[key] = (value as TriggerEvalResult[]).filter((r) => r.pass !== null);
    }
  }
  return entry;
}

export function pct(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

// ---------------------------------------------------------------------------
// JSON output formatting
//
// `run_loop.py`'s `json.dumps(output, indent=2)` inherits the same two
// fidelity gaps `run_eval.ts`'s `formatEvalOutputJson` already found and
// fixed -- PLUS an extra one of its own, since this output's schema is a
// superset of run_eval's: (1) `history[].results`/`train_results`/
// `test_results` nest full `run_eval` result rows, each with `trigger_rate`
// (a genuine Python float) -- a whole-number `trigger_rate` (0 or 1) renders
// as `0.0`/`1.0` in Python, but bare `0`/`1` via `JSON.stringify`; (2) the
// TOP-LEVEL `holdout` field is *also* a genuine Python float at the CLI
// boundary this function serializes (argparse's `--holdout` is declared
// `type=float`, so even the documented "disable" value `--holdout 0` is
// Python float `0.0`, not int `0`) -- same whole-number-vs-`.0` gap,
// independently discovered (not covered by run_eval.ts's own fix, since
// run_eval's output has no `holdout` field at all); (3) `json.dumps`
// defaults to `ensure_ascii=True`, escaping every character >= U+007F (DEL
// and above -- Python's own `ESCAPE_ASCII` pattern is `[^\ -~]`, "not space
// through tilde") as `\uXXXX`, while `JSON.stringify` emits raw characters
// -- `description`/`query` are user-authored, multilingual text. Duplicated
// locally rather than imported from `run_eval.ts` (whose
// `formatEvalOutputJson` is typed to its own `EvalOutput` shape,
// structurally incompatible with `RunLoopOutput`), matching this port's
// established flat, no-shared-helpers convention (e.g.
// `improve_description.ts`'s `toPythonJson`).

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

function fixWholeNumberFloatField(json: string, fieldName: string): string {
  const pattern = new RegExp(`"${fieldName}": (-?\\d+)(\\.\\d+)?`, "g");
  return json.replace(
    pattern,
    (match, intPart: string, decPart: string | undefined) => (decPart ? match : `"${fieldName}": ${intPart}.0`),
  );
}

export function formatRunLoopOutputJson(output: RunLoopOutput): string {
  const json = JSON.stringify(output, null, 2);
  const withFloatFix = fixWholeNumberFloatField(fixWholeNumberFloatField(json, "trigger_rate"), "holdout");
  return escapeNonAsciiLikePython(withFloatFix);
}

// ---------------------------------------------------------------------------
// Path/timestamp arithmetic for `main()`'s artifact writing -- pure given
// their inputs (an already-resolved OS temp dir, an epoch-ms timestamp),
// matching this port's established convention of pure path builders living
// in domain (e.g. `core/domain/run_iteration.ts`'s `comboWorkspace`) rather
// than the use-case/adapter that calls them. `node:path`'s `join`/`basename`
// are the one exception `core/domain/**` may import (dependency-rule table).

/** Python's `time.strftime("%Y%m%d_%H%M%S")` / `"%Y-%m-%d_%H%M%S"`: local
 * time, `sep` between the year/month/day components (`""` for the first
 * format, `"-"` for the second). */
export function formatTimestamp(epochMs: number, sep: string): string {
  const d = new Date(epochMs);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const date = `${d.getFullYear()}${sep}${pad(d.getMonth() + 1)}${sep}${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${date}_${time}`;
}

/** Port of `main`'s `join(skillPath, "SKILL.md")` existence-check target. */
export function buildSkillMdPath(skillPath: string): string {
  return join(skillPath, "SKILL.md");
}

/** Port of `main`'s `--report auto` default:
 * `join(tmpdir(), "skill_description_report_" + basename(skillPath) + "_" +
 * timestamp + ".html")`. `tmpDirPath` is the caller-supplied `os.tmpdir()`
 * value (a real OS call `core/**` may never make itself -- composition binds
 * it); everything else here is pure string arithmetic. */
export function buildAutoReportPath(tmpDirPath: string, skillPath: string, nowMs: number): string {
  const timestamp = formatTimestamp(nowMs, "");
  return join(tmpDirPath, `skill_description_report_${basename(skillPath)}_${timestamp}.html`);
}

/** Port of `main`'s `join(args.resultsDir, timestamp)` (`sep="-"` form). */
export function buildResultsDirPath(baseDir: string, nowMs: number): string {
  return join(baseDir, formatTimestamp(nowMs, "-"));
}

/** Port of `main`'s `join(resultsDir, "logs")`. */
export function buildLogDirPath(resultsDir: string): string {
  return join(resultsDir, "logs");
}

/** Port of `main`'s `join(resultsDir, "results.json")`. */
export function buildResultsJsonPath(resultsDir: string): string {
  return join(resultsDir, "results.json");
}

/** Port of `main`'s `join(resultsDir, "report.html")`. */
export function buildReportHtmlPath(resultsDir: string): string {
  return join(resultsDir, "report.html");
}
