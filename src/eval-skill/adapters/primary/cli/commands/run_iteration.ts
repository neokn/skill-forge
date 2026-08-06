/** Primary adapter: `run_iteration`'s CLI entry point. Port of
 * `run_iteration.py`'s single-level argparse (`--cli`, `--runbook`,
 * `--workspace`, `--workers`, `--model`, `--effort`, `--timeout`,
 * `--old-skill-dir`, `--repo-root`), `-h`/`--help`, and the stdout/stderr +
 * exit-code contract. Moved verbatim from the flat `run_iteration.ts`
 * (behavior-pinned; do not "improve").
 *
 * The only side effects this command needs beyond argv parsing (loading a
 * runbook, resolving configuration -> skill_dir, snapshotting skills,
 * ensuring a workspace directory exists, and running the batch/combos) live
 * behind `RunIterationUseCase` in
 * `core/application/use-cases/run_iteration.ts`. This adapter may only
 * import `core/**`/`shared/**` (never `composition/run_iteration.ts`), so
 * it never constructs the real adapters/deps singleton itself:
 * `createMain(deps)` takes the wired `RunIterationUseCase` as an explicit
 * parameter -- plain dependency injection, no service-locator/mutable-slot
 * indirection. `composition/run_iteration.ts` builds the real instance and
 * calls `createMain(...)` once, at wiring time, exporting the result as
 * `main`. */

import {
  DEFAULT_WORKERS,
  buildAggregateCommand,
  buildCombos,
  comboWorkspace,
  pyJsonDumps,
  selfInvocation,
  type Combo,
} from "../../../../core/domain/run_iteration";
import { assertDeclaredCarrier, assertFixtureExerciseDestination, DEFAULT_TIMEOUT } from "../../../../core/domain/run_behavioral";
import { UsageError } from "../../../../shared/errors";
import type { RunIterationUseCase } from "../../../../core/application/use-cases/run_iteration";

/** Signals a CLI-usage failure whose message is already on stderr; main()
 * turns this into exit code 2. Kept internal to this module -- callers of
 * the use-case never see it. */
class CliUsageError extends Error {}

/** Signals `-h`/`--help` was seen where argparse would treat it as its own
 * option. Caught separately from `CliUsageError` in `main` so it exits 0
 * with help text instead of 2 with an error line. */
class HelpRequested extends Error {}

const PROG = "run_iteration.ts";

const USAGE = `usage: ${PROG} [-h] --cli {claude,codex} --runbook RUNBOOK --workspace
                         WORKSPACE [--workers WORKERS] [--model MODEL]
                         [--effort EFFORT] [--timeout TIMEOUT]
                         [--old-skill-dir OLD_SKILL_DIR]
                         [--repo-root REPO_ROOT] [--stream]
                         [--override-executor]`;

/** Short, hand-written stand-in for argparse's auto-generated `-h`/`--help`
 * output. Not a byte-for-byte reproduction of argparse's usage-block
 * formatting (no pytest case pins that text -- only the exit code is a
 * documented contract, same rationale as `run_behavioral.ts`'s own
 * argparse-level messages) but covers every flag so a human running
 * `--help` gets real use out of it. */
const HELP_TEXT = `${USAGE}

Batch orchestrator: expands a runbook into every (eval, configuration,
run_number) combination and executes them via run_behavioral.execute_run().

options:
  -h, --help            show this help message and exit
  --cli {claude,codex}  headless CLI to run every eval through
  --runbook RUNBOOK     runbook YAML path (evals[]/configurations source)
  --workspace WORKSPACE
                        iteration directory, e.g. result/<id>/iteration-1;
                        created if absent
  --workers WORKERS     parallel worker count (default ${DEFAULT_WORKERS}). Keep low
                        when nesting inside a live CLI session
  --model MODEL         model id for every run; conflicts with a runbook
                        matrix
  --effort EFFORT       reasoning-effort passthrough value for the CLI
  --timeout TIMEOUT     seconds before a run's executor is killed (default ${DEFAULT_TIMEOUT})
  --old-skill-dir OLD_SKILL_DIR
                        skill directory for the old_skill configuration;
                        required when the runbook's configurations include
                        old_skill
  --repo-root REPO_ROOT
                        repo root for resolving target_skill (default: cwd);
                        passed through to execute_run
  --stream              live observability: mirror each run's events into a
                        per-run run-<N>.live.jsonl (tail -f-able; removed on
                        success) and print one-line event summaries to stderr,
                        labeled <eval>/<configuration>/run-<N>
  --override-executor   run the hermetic batch even though the runbook
                        declares executor: subagent (results belong to the
                        cli stratum)`;

interface ParsedArgs {
  cli: string;
  runbook: string;
  workspace: string;
  workers: number;
  model: string | null;
  effort: string | null;
  timeout: number;
  oldSkillDir: string | null;
  repoRoot: string | null;
  stream: boolean;
  overrideExecutor: boolean;
}

const INT_PATTERN = /^\s*[+-]?\d+\s*$/;

/** argparse has no Bun built-in equivalent, so this is a small hand-rolled
 * parser scoped to exactly this script's flags -- same idiom as
 * `run_behavioral.ts`/`check_trace.ts`: `--flag value` and `--flag=value`
 * both accepted, `-h`/`--help` recognized as its OWN token at the top of the
 * loop, and a value slot rejects any token that starts with "-" (a
 * simplification of argparse's own negative-number-value exception --
 * untested by pytest, not exercised by documented usage of this script's
 * numeric flags, same disclosed deviation `run_behavioral.ts` already
 * established for this port; no abbreviation support either, matching this
 * script's own `allow_abbrev=False`). */
function parseCliArgs(argv: string[]): ParsedArgs {
  let cli: string | null = null;
  let runbook: string | null = null;
  let workspace: string | null = null;
  let workers = DEFAULT_WORKERS;
  let model: string | null = null;
  let effort: string | null = null;
  let timeout = DEFAULT_TIMEOUT;
  let oldSkillDir: string | null = null;
  let repoRoot: string | null = null;
  let stream = false;
  let overrideExecutor = false;

  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;

    if (token === "-h" || token === "--help") {
      throw new HelpRequested();
    }

    if (!token.startsWith("--")) {
      throw new CliUsageError(`unrecognized arguments: ${token}`);
    }

    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inlineValue = eq >= 0 ? token.slice(eq + 1) : null;

    const takeValue = (): string => {
      if (inlineValue !== null) {
        i += 1;
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new CliUsageError(`argument ${name}: expected one argument`);
      }
      i += 2;
      return next;
    };

    switch (name) {
      case "--cli": {
        const value = takeValue();
        if (value !== "claude" && value !== "codex") {
          throw new CliUsageError(`argument --cli: invalid choice: '${value}' (choose from 'claude', 'codex')`);
        }
        cli = value;
        break;
      }
      case "--runbook":
        runbook = takeValue();
        break;
      case "--workspace":
        workspace = takeValue();
        break;
      case "--workers": {
        const value = takeValue();
        if (!INT_PATTERN.test(value)) {
          throw new CliUsageError(`argument --workers: invalid int value: '${value}'`);
        }
        workers = Number(value);
        break;
      }
      case "--model":
        model = takeValue();
        break;
      case "--effort":
        effort = takeValue();
        break;
      case "--timeout": {
        const value = takeValue();
        if (!INT_PATTERN.test(value)) {
          throw new CliUsageError(`argument --timeout: invalid int value: '${value}'`);
        }
        timeout = Number(value);
        break;
      }
      case "--old-skill-dir":
        oldSkillDir = takeValue();
        break;
      case "--repo-root":
        repoRoot = takeValue();
        break;
      case "--stream":
        // Boolean flag -- no value slot, unlike every case above (argparse
        // store_true equivalent): `--stream=x` is rejected as unrecognized.
        if (inlineValue !== null) {
          throw new CliUsageError(`unrecognized arguments: ${token}`);
        }
        stream = true;
        i += 1;
        break;
      case "--override-executor":
        if (inlineValue !== null) {
          throw new CliUsageError(`unrecognized arguments: ${token}`);
        }
        overrideExecutor = true;
        i += 1;
        break;
      default:
        throw new CliUsageError(`unrecognized arguments: ${token}`);
    }
  }

  const missing: string[] = [];
  if (cli === null) missing.push("--cli");
  if (runbook === null) missing.push("--runbook");
  if (workspace === null) missing.push("--workspace");
  if (missing.length > 0) {
    throw new CliUsageError(`the following arguments are required: ${missing.join(", ")}`);
  }

  return {
    cli: cli!,
    runbook: runbook!,
    workspace: workspace!,
    workers,
    model,
    effort,
    timeout,
    oldSkillDir,
    repoRoot,
    stream,
    overrideExecutor,
  };
}

/** Builds `main(argv)`, closing over the already-wired `RunIterationUseCase`
 * (`loadRunbook`/`ensureWorkspace`/`resolveConfigurations`/`snapshotSkills`/
 * `runBatch`/`runCombos`, all already bound to the real adapters/deps
 * singleton by `composition/run_iteration.ts`). Plain dependency injection:
 * `deps` is an ordinary function parameter, not a service-locator or a slot
 * this module writes into. The composition module calls `createMain(deps)`
 * exactly once, at wiring time, and exports the returned function as `main`.
 *
 * `argv` excludes the bun executable and script path (matching the
 * entry-point convention shared across this port). */
export function createMain(deps: RunIterationUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    let args: ParsedArgs;
    try {
      args = parseCliArgs(argv);
    } catch (error) {
      if (error instanceof HelpRequested) {
        console.log(HELP_TEXT);
        return 0;
      }
      if (error instanceof CliUsageError) {
        console.error(USAGE);
        console.error(`${PROG}: error: ${error.message}`);
        return 2;
      }
      throw error;
    }

    let runbook: Record<string, unknown>;
    try {
      runbook = deps.loadRunbook(args.runbook);
    } catch (err) {
      // Mirrors run_behavioral.ts's own loadEvals(): a missing/unreadable file
      // surfaces as a Node fs error carrying `.code` (Python's
      // FileNotFoundError/OSError equivalent); a validation failure
      // loadRunbook() raises itself is a plain, code-less Error (Python's
      // ValueError equivalent).
      if (err && typeof err === "object" && "code" in err) {
        console.error(`ERROR: runbook not found: ${args.runbook}`);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`ERROR: ${message}`);
      }
      return 2;
    }

    // Executor-carrier guard: this orchestrator IS the cli carrier, so a
    // runbook declaring executor: subagent is refused whole -- BEFORE any
    // workspace dir is created. --override-executor forces the batch.
    try {
      assertDeclaredCarrier(runbook["executor"], null, args.overrideExecutor);
    } catch (err) {
      if (err instanceof UsageError) {
        console.error(`ERROR: ${err.message}`);
        return 2;
      }
      throw err;
    }

    const repoRoot = args.repoRoot ? args.repoRoot : process.cwd();

    // Fixture-exercise guard: BEFORE any workspace dir is created or any
    // skill snapshotted, so a refused invocation costs nothing and leaves
    // nothing behind.
    try {
      assertFixtureExerciseDestination(
        (runbook["target_skill"] as string | null | undefined) ?? null,
        args.workspace,
        repoRoot,
        process.cwd(),
      );
    } catch (err) {
      if (err instanceof UsageError) {
        console.error(`ERROR: ${err.message}`);
        return 2;
      }
      throw err;
    }

    let configurationSkillDirs: Record<string, string | null>;
    try {
      configurationSkillDirs = deps.resolveConfigurations(
        (runbook["configurations"] as string[] | null | undefined) ?? [],
        {
          repoRoot,
          targetSkill: (runbook["target_skill"] as string | null | undefined) ?? null,
          oldSkillDir: args.oldSkillDir,
        },
      );
    } catch (err) {
      if (err instanceof UsageError) {
        console.error(`ERROR: ${err.message}`);
        return 2;
      }
      throw err;
    }

    let combos: Combo[];
    try {
      combos = buildCombos(runbook, args.cli, args.model, args.effort);
    } catch (err) {
      if (err instanceof UsageError) {
        console.error(`ERROR: ${err.message}`);
        return 2;
      }
      throw err;
    }

    const workspaceBase = args.workspace;
    const matrix = runbook["matrix"];

    if (!Array.isArray(matrix) || matrix.length === 0) {
      // EXACTLY today's behavior and summary shape -- pinned, unmodified, by
      // every pre-existing test ("no matrix -> byte-identical" contract).
      const combo = combos[0]!;
      const workspace = workspaceBase;
      deps.ensureWorkspace(workspace);
      try {
        deps.mintSandboxBase(workspace, args.cli, configurationSkillDirs);
      } catch (err) {
        if (err instanceof UsageError) {
          console.error(`ERROR: ${err.message}`);
          return 2;
        }
        throw err;
      }

      const summary = await deps.runBatch(runbook, {
        cli: args.cli,
        workspace,
        configurationSkillDirs,
        model: combo.model,
        effort: combo.effort,
        timeout: args.timeout,
        repoRoot,
        workers: args.workers,
        stream: args.stream,
      });

      const output = {
        runbook: runbook["runbook"] ?? null,
        cli: args.cli,
        workspace,
        model: combo.model,
        effort: combo.effort,
        totals: summary.totals,
        runs: summary.runs,
        aggregate_command: buildAggregateCommand(selfInvocation(process.execPath, Bun.main), args.cli, workspace, combo.model, combo.effort),
      };
      console.log(pyJsonDumps(output));

      return (summary.totals["harness_failure"] ?? 0) === 0 ? 0 : 2;
    }

    // Eager snapshot of EVERY combo workspace before any run: a snapshot
    // failure must cost zero (billed) executor invocations, and must never
    // strike between combos, where it would abort the loop and lose the
    // completed combos' stdout summary.
    try {
      for (const combo of combos) {
        const comboWs = comboWorkspace(workspaceBase, combo.slug);
        deps.ensureWorkspace(comboWs);
        deps.mintSandboxBase(comboWs, args.cli, configurationSkillDirs);
      }
    } catch (err) {
      if (err instanceof UsageError) {
        console.error(`ERROR: ${err.message}`);
        return 2;
      }
      throw err;
    }

    // Matrix path: sequential per-combo runs, each into its own nested
    // combo workspace under the base dir; exit code and totals aggregate
    // across every combo, none of which is skipped by an earlier combo's
    // failure.
    const comboResults = await deps.runCombos(runbook, combos, {
      cli: args.cli,
      workspaceBase,
      configurationSkillDirs,
      timeout: args.timeout,
      repoRoot,
      workers: args.workers,
      selfCommand: selfInvocation(process.execPath, Bun.main),
      stream: args.stream,
    });

    const totals: Record<string, number> = { ok: 0, harness_failure: 0 };
    for (const result of comboResults) {
      for (const [status, count] of Object.entries(result.totals as Record<string, number>)) {
        totals[status] = (totals[status] ?? 0) + count;
      }
    }

    const output = {
      runbook: runbook["runbook"] ?? null,
      cli: args.cli,
      workspace_base: workspaceBase,
      combos: comboResults,
      totals,
    };
    console.log(pyJsonDumps(output));

    return (totals["harness_failure"] ?? 0) === 0 ? 0 : 2;
  };
}
