/** Domain: pure types, constants, and pure computation for `run_iteration.ts`
 * — the batch orchestrator that expands a runbook into every (eval,
 * configuration, run_number) combination. Model x effort combo resolution
 * (`Combo`, `buildCombos`, `buildAggregateCommand`), deterministic queue
 * expansion (`RunQueueItem`, `buildQueue`), the bounded-concurrency worker
 * pool (`Pool`, `createPool` — this port's JS stand-in for
 * `concurrent.futures.ThreadPoolExecutor`, see `createPool`'s own doc
 * comment), progress-line formatting (`progressLine`), per-combo workspace
 * naming (`comboWorkspace`), the plain `RunResult`/`RunBatchOptions`/
 * `RunBatchSummary`/`RunCombosOptions` data shapes, `buildRunEntry`, and
 * Python-compatible JSON serialization (`pyJsonDumps`). Moved verbatim from
 * the flat `run_iteration.ts` (behavior-pinned; do not "improve") —
 * everything here touches only its in-memory arguments, never a file, a
 * clock, `console`, or a subprocess.
 *
 * The fs-touching half (`resolveConfigurations`, `snapshotSkills`,
 * `runBatch`, `runCombos`) lives in
 * `core/application/use-cases/run_iteration.ts`, behind the `deps`
 * singleton composition binds (`composition/run_iteration.ts`); the
 * argv/console/exit-code shim lives in
 * `adapters/primary/cli/commands/run_iteration.ts`. */

import { join } from "node:path";
import { UsageError } from "../../shared/errors";
import { pyRepr } from "../../shared/py";
import type { EvalSpec } from "./run_behavioral";

// ---------------------------------------------------------------------------
// worker-count default and the configuration vocabulary

export const DEFAULT_WORKERS = 2;
export const KNOWN_CONFIGURATIONS = ["with_skill", "new_skill", "without_skill", "old_skill"] as const;

// ---------------------------------------------------------------------------
// model x effort combo resolution. `matrix` is the runbook's ONLY declarative
// source of a model/effort pair -- there is no top-level `model`/`effort`
// field, so a runbook without a matrix leaves both to the --model/--effort
// flags (each unset -> the CLI's own default). This is the ONE place
// run_iteration.ts decides which combos to run; the scheduling loop treats
// every combo identically regardless of which branch produced it.

export interface Combo {
  model: string | null;
  effort: string | null;
  slug: string;
}

/** lowercase; every char outside [a-z0-9] -> '-'; collapse consecutive '-'
 * (a side effect of one regex sub, since '-' is itself outside [a-z0-9]);
 * strip leading/trailing '-'. Port of `_sanitize_slug`. */
function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** `<model-part>[-<effort-part>]` where model-part is the model string, or
 * "default" when the model is null; effort-part is only appended when an
 * effort was actually given. Port of `_combo_slug`. */
function comboSlug(model: string | null, effort: string | null): string {
  const modelPart = model !== null ? model : "default";
  const raw = effort === null ? modelPart : `${modelPart}-${effort}`;
  return sanitizeSlug(raw);
}

/** No `matrix` in the runbook -> a single combo carrying the --model/--effort
 * flag values verbatim (each null when unset, meaning the CLI default), with
 * slug "" (the "no combo suffix" signal `comboWorkspace()` acts on). A
 * `matrix` present -> one combo per matrix entry NOT scoped away from the
 * bound `cli` (an entry's own `cli` key, when given, must equal `cli` or the
 * entry is skipped with a stderr notice), each carrying a sanitized,
 * collision-checked slug.
 *
 * Throws `UsageError` (caught by `main()`, which prints it and exits 2) for:
 * --model/--effort given together with a matrix (ambiguous); every matrix
 * entry filtered out by the cli scope (nothing left to run); a matrix entry
 * whose model/effort sanitize away to nothing (this is caught HERE, not by
 * `utils.ts`'s schema validation, because it would otherwise silently
 * produce slug "", the exact sentinel `comboWorkspace()` treats as "no
 * matrix, use the base workspace dir itself"); or two combos sanitizing to
 * the same slug. Port of `build_combos`. */
export function buildCombos(
  runbook: Record<string, unknown>,
  cli: string,
  modelOverride: string | null,
  effortOverride: string | null,
): Combo[] {
  const matrix = runbook["matrix"] as Array<Record<string, unknown>> | null | undefined;
  // Python's `if not matrix:` is falsy for both a missing/null matrix AND an
  // empty list -- `![]` in JS is `false` (a non-empty-array check needs to
  // be explicit), so an empty array must be checked separately to match.
  // Unreachable via the CLI (loadRunbook's own `matrix` schema validation
  // rejects an empty list before main() ever calls buildCombos), but this
  // function is called directly in tests/by any future caller, so the pure
  // function itself must still match Python's semantics on its own.
  if (!matrix || matrix.length === 0) {
    return [{ model: modelOverride, effort: effortOverride, slug: "" }];
  }

  if (modelOverride !== null || effortOverride !== null) {
    throw new UsageError(
      "--model/--effort are ambiguous with a runbook matrix; drop the flags or remove the matrix from the runbook",
    );
  }

  const combos: Combo[] = [];
  for (const entry of matrix) {
    const entryCli = (entry["cli"] as string | null | undefined) ?? null;
    if (entryCli !== null && entryCli !== cli) {
      console.error(
        `NOTICE: skipping matrix entry ${pyRepr(entry)} -- scoped to cli=${pyRepr(entryCli)}, bound cli is ${pyRepr(cli)}`,
      );
      continue;
    }
    const model = (entry["model"] as string | null | undefined) ?? null;
    const effort = (entry["effort"] as string | null | undefined) ?? null;
    const slug = comboSlug(model, effort);
    if (slug === "") {
      throw new UsageError(`matrix entry model sanitizes to empty slug: ${pyRepr(model)}`);
    }
    combos.push({ model, effort, slug });
  }

  if (combos.length === 0) {
    throw new UsageError(`matrix has no entries for cli=${cli}`);
  }

  const seenSlugs = new Set<string>();
  for (const combo of combos) {
    if (seenSlugs.has(combo.slug)) {
      throw new UsageError(`duplicate matrix combo slug: ${combo.slug}`);
    }
    seenSlugs.add(combo.slug);
  }

  return combos;
}

// ---------------------------------------------------------------------------
// a ready-to-run aggregate-benchmark invocation per combo.
// The documented choreography (SKILL.md) never passed --executor-model/--effort
// to aggregate-benchmark, so benchmark.json's metadata.executor_model/
// executor_effort stayed null forever and matrix.md's identity columns were
// permanently em-dash. Rather than rely on the agent to remember and
// hand-assemble those flags per combo, the summary JSON now carries the
// exact command to run — prefixed with how THIS process was launched, so
// the printed command works verbatim whichever shape (compiled binary or
// `bun …/cli.ts`) produced it. Port of `build_aggregate_command`.

/** How this very process was launched, as an argv prefix for a ready-to-run
 * subcommand: a compiled binary is re-invoked by its own path; a `bun
 * …/cli.ts` run by `bun` plus the entry script. Compiled detection keys off
 * Bun's embedded-entrypoint virtual paths (`/$bunfs/…` on unix, a
 * `<drive>:/~BUN/…` path on windows), which only `bun build --compile`
 * binaries ever report as their main module. Pure: callers outside core pass
 * `process.execPath` / `Bun.main`. */
export function selfInvocation(execPath: string, mainPath: string): string[] {
  const compiled = mainPath.startsWith("/$bunfs/") || /^[a-z]:[\\/]+~bun[\\/]/i.test(mainPath);
  return compiled ? [execPath] : ["bun", mainPath];
}

export function buildAggregateCommand(
  selfCommand: readonly string[],
  cli: string,
  workspace: string,
  model: string | null,
  effort: string | null,
): string {
  const parts = [...selfCommand, "aggregate-benchmark", workspace, `--cli=${cli}`];
  if (model !== null) parts.push("--executor-model", model);
  if (effort !== null) parts.push("--effort", effort);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// configuration -> skill_dir mapping options. The mapping-building function
// itself (`resolveConfigurations`) touches fs (checks SKILL.md/directory
// existence) and lives in `core/application/use-cases/run_iteration.ts`;
// this options shape is plain data, so it stays here alongside every other
// pure type.

export interface ResolveConfigurationsOptions {
  repoRoot: string;
  targetSkill: string | null;
  oldSkillDir: string | null;
}

// ---------------------------------------------------------------------------
// deterministic expansion

export interface RunQueueItem {
  evalSpec: EvalSpec;
  configuration: string;
  runNumber: number;
}

/** (eval, run_number, configuration) expansion: eval outer (runbook order),
 * run_number middle, configuration inner (runbook order). This exact
 * nesting is what makes every configuration pair adjacent in the queue --
 * the with-skill/baseline pairing rule -- and submission in `runBatch`
 * follows queue order exactly. Port of `build_queue`. */
export function buildQueue(runbook: Record<string, unknown>): RunQueueItem[] {
  const queue: RunQueueItem[] = [];
  const evals = (runbook["evals"] as EvalSpec[] | null | undefined) ?? [];
  const runCount = (runbook["runs_per_configuration"] as number | null | undefined) ?? 0;
  const configurations = (runbook["configurations"] as string[] | null | undefined) ?? [];
  for (const evalSpec of evals) {
    for (let runNumber = 1; runNumber <= runCount; runNumber++) {
      for (const configuration of configurations) {
        queue.push({ evalSpec, configuration, runNumber });
      }
    }
  }
  return queue;
}

// ---------------------------------------------------------------------------
// progress line + per-run result shape

/** A single run's outcome, as `executeOne`'s belt-and-braces catch can
 * fabricate one WITHOUT a `failure_dir` (unlike `runBehavioral`'s own
 * `ExecuteRunResult`, whose `HarnessFailureResult` always carries one) --
 * this is a strict superset of that type. */
export type RunResult =
  | { status: "ok"; run_dir: string }
  | { status: "harness_failure"; failure_dir?: string | null; reason?: string | null };

export function progressLine(item: RunQueueItem, result: RunResult, elapsedSeconds: number): string {
  const label = `${item.evalSpec.eval_name} ${item.configuration} run-${item.runNumber}`;
  if (result.status === "ok") {
    return `[ok] ${label} (${elapsedSeconds.toFixed(1)}s)`;
  }
  return `[harness-failure] ${label}: ${result.reason ?? ""}`;
}

/** Pure per-run summary-entry assembly, shared by `runBatch`'s two totals
 * bookkeeping call sites. Port of an inlined block in `run_batch`. */
export function buildRunEntry(item: RunQueueItem, result: RunResult): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    eval_name: item.evalSpec.eval_name,
    configuration: item.configuration,
    run_number: item.runNumber,
    status: result.status,
  };
  if (result.status === "ok") {
    entry.run_dir = result.run_dir;
  } else {
    entry.failure_dir = result.failure_dir ?? null;
    entry.reason = result.reason ?? null;
  }
  return entry;
}

// ---------------------------------------------------------------------------
// bounded-concurrency worker pool -- this port's stand-in for Python's
// `concurrent.futures.ThreadPoolExecutor`. JS has no OS threads; this hands
// out up to `maxWorkers` concurrent `run()` calls at a time over a single
// event loop, using a plain FIFO wait queue of resolvers -- correctness
// depends only on the (guaranteed) FIFO ordering of the microtask queue,
// not on any real parallelism.

export interface Pool {
  run<T>(task: () => Promise<T>): Promise<T>;
}

/** Pure factory (no fs/process/Bun touch) -- composition spreads this
 * straight into the `deps` singleton as the default `createPool` binding,
 * same reference tests observe (unless a test overrides `deps.createPool`
 * with its own fake). */
export function createPool(maxWorkers: number): Pool {
  let running = 0;
  const waiting: Array<() => void> = [];

  function acquire(): Promise<void> {
    if (running < maxWorkers) {
      running += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiting.push(() => {
        running += 1;
        resolve();
      });
    });
  }

  function release(): void {
    running -= 1;
    const next = waiting.shift();
    if (next) next();
  }

  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// batch/combo execution option and summary shapes -- plain data, no logic;
// `runBatch`/`runCombos` themselves (fs- and runBehavioral.deps-touching)
// live in `core/application/use-cases/run_iteration.ts`.

export interface RunBatchOptions {
  cli: string;
  workspace: string;
  configurationSkillDirs: Record<string, string | null>;
  model: string | null;
  effort: string | null;
  timeout: number;
  repoRoot: string;
  workers: number;
  /** `--stream` passthrough to every executeRun (live per-run JSONL +
   * labeled stderr summaries). Optional so pre-stream callers stay valid;
   * absent means off. */
  stream?: boolean;
}

export interface RunBatchSummary {
  totals: Record<string, number>;
  runs: Record<string, unknown>[];
}

export interface RunCombosOptions {
  cli: string;
  workspaceBase: string;
  configurationSkillDirs: Record<string, string | null>;
  timeout: number;
  repoRoot: string;
  workers: number;
  /** argv prefix from `selfInvocation()` — core stays free of
   * `process.`/`Bun.` globals, so the primary adapter supplies it. */
  selfCommand: readonly string[];
  /** Same `--stream` passthrough RunBatchOptions carries. */
  stream?: boolean;
}

/** slug "" (no matrix) -> the base directory itself, byte-compatible with
 * today's single-workspace behavior; any other slug -> the CHILD
 * "<base>/<slug>" directory, nested inside the base workspace (not a
 * sibling). Pure path arithmetic (no fs touch). Port of
 * `_combo_workspace`. */
export function comboWorkspace(workspaceBase: string, slug: string): string {
  if (slug === "") return workspaceBase;
  return join(workspaceBase, slug);
}

// ---------------------------------------------------------------------------
// Python-compatible JSON stdout formatting. `json.dumps(x)` with no
// `indent`/`separators` override (Python's own default here) uses a
// comma-space item separator and a colon-space key separator --
// `JSON.stringify`'s compact form omits both spaces -- and `ensure_ascii`
// defaults True (every codepoint above U+007F gets a numeric escape).
// Neither `json.loads` (what pytest's ported test file uses) nor
// `JSON.parse` (what this port's own tests use) cares about the spacing,
// but a human or shell pipeline expecting Python's exact byte shape does.
// Kept local to this module (rather than `run_behavioral.ts`'s own
// `pyJsonDumps`) since a parallel fix to `run_behavioral.ts` landed its own
// copy of this same concern independently.

const ASCII_UPPER_BOUND = 0x7f;

/** JSON-encodes `value`, then widens every UTF-16 code unit at or above
 * U+007F (DEL and everything above it) into a `\u`-numeric escape
 * (`ensure_ascii=True` semantics --
 * an astral character becomes two escapes, one per surrogate half, the
 * same granularity Python's own ensure_ascii uses). `JSON.stringify`
 * already produces correct quote/backslash/control-character escaping
 * (matching Python's own), so only this widening step is needed on top of
 * it. Built as an explicit code-unit loop, not a regex character-class
 * literal, to avoid any risk of an escape sequence being misread as a
 * literal character by an intermediate text-processing layer. */
function pyJsonString(value: string): string {
  const escaped = JSON.stringify(value);
  let out = "";
  for (let i = 0; i < escaped.length; i += 1) {
    const code = escaped.charCodeAt(i);
    if (code >= ASCII_UPPER_BOUND) {
      out += "\\u" + code.toString(16).padStart(4, "0");
    } else {
      out += escaped[i];
    }
  }
  return out;
}

/** Port of `json.dumps(value)` (default separators, `ensure_ascii=True`).
 * Only needs to handle the shapes this module's own summary output ever
 * builds: null/undefined, booleans, finite numbers, strings, arrays, and
 * plain objects (nested arbitrarily). */
export function pyJsonDumps(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "string") return pyJsonString(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => pyJsonDumps(item)).join(", ")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return `{${entries.map(([key, val]) => `${pyJsonString(key)}: ${pyJsonDumps(val)}`).join(", ")}}`;
  }
  return "null";
}
