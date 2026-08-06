/** Primary adapter: `run-runbook`'s CLI entry point (followups spec §9-3).
 * Pure argv parsing in the house style (`run_iteration.ts`'s hand-rolled
 * parser idiom: `--flag value` and `--flag=value`, `-h`/`--help` as its own
 * token, no abbreviations); the pipeline itself lives in
 * `core/application/use-cases/run_runbook.ts`, and composition binds the
 * step seams to the sibling commands' wired `main`s. */

import { DEFAULT_TIMEOUT } from "../../../../core/domain/run_behavioral";
import type { RunRunbookDeps, RunRunbookOptions } from "../../../../core/application/use-cases/run_runbook";
import { runRunbook } from "../../../../core/application/use-cases/run_runbook";

class CliUsageError extends Error {}
class HelpRequested extends Error {}

const PROG = "run_runbook.ts";

const USAGE = `usage: ${PROG} [-h] --cli {claude,codex} --runbook RUNBOOK --workspace
                       WORKSPACE [--model MODEL] [--effort EFFORT]
                       [--timeout TIMEOUT] [--workers WORKERS]
                       [--old-skill-dir OLD_SKILL_DIR] [--repo-root REPO_ROOT]
                       [--grader-model GRADER_MODEL]
                       [--grader-effort GRADER_EFFORT] [--stream]
                       [--override-executor]`;

const HELP_TEXT = `${USAGE}

Mechanical pipeline orchestrator for one runbook iteration (SKILL.md
§ Runbooks steps 2-5): freeze-inputs -> run-iteration -> grade-result run ->
per-combo aggregate-benchmark + grade-result review -> (matrix-report) ->
render-report. A step failure halts the chain with exit 2; a review FAIL
still renders the report and exits 1; 0 means every combo's verdict passed.

options:
  -h, --help            show this help message and exit
  --cli {claude,codex}  headless CLI for every model-calling step
  --runbook RUNBOOK     runbook YAML path (passed to every step that takes it)
  --workspace WORKSPACE
                        iteration directory, e.g. result/<id>/iteration-1
                        (workspace base when the runbook declares a matrix)
  --model MODEL         model id for every run; conflicts with a runbook matrix
  --effort EFFORT       reasoning-effort passthrough for the executor CLI
  --timeout TIMEOUT     per-run executor timeout in seconds (default ${DEFAULT_TIMEOUT})
  --workers WORKERS     parallel workers for run-iteration and grade-result run
  --old-skill-dir OLD_SKILL_DIR
                        skill dir for the old_skill configuration
  --repo-root REPO_ROOT
                        repo root for resolving target_skill (default: cwd)
  --grader-model GRADER_MODEL
                        grader/reviewer model for both grade-result calls
                        (quality-standards E11 prefers it different from the
                        executor model)
  --grader-effort GRADER_EFFORT
                        grader/reviewer reasoning-effort for both grade-result
                        calls
  --stream              live observability passthrough to run-iteration
  --override-executor   run the pipeline even though the runbook declares
                        executor: subagent (this orchestrator is the cli
                        carrier; results belong to the cli stratum)`;

interface ParsedArgs {
  cli: string;
  runbook: string;
  workspace: string;
  model: string | null;
  effort: string | null;
  timeout: number | null;
  workers: number | null;
  oldSkillDir: string | null;
  repoRoot: string | null;
  graderModel: string | null;
  graderEffort: string | null;
  stream: boolean;
  overrideExecutor: boolean;
}

const INT_PATTERN = /^\s*[+-]?\d+\s*$/;

function parseCliArgs(argv: string[]): ParsedArgs {
  let cli: string | null = null;
  let runbook: string | null = null;
  let workspace: string | null = null;
  let model: string | null = null;
  let effort: string | null = null;
  let timeout: number | null = null;
  let workers: number | null = null;
  let oldSkillDir: string | null = null;
  let repoRoot: string | null = null;
  let graderModel: string | null = null;
  let graderEffort: string | null = null;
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

    const takeInt = (): number => {
      const value = takeValue();
      if (!INT_PATTERN.test(value)) {
        throw new CliUsageError(`argument ${name}: invalid int value: '${value}'`);
      }
      return Number(value);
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
      case "--model":
        model = takeValue();
        break;
      case "--effort":
        effort = takeValue();
        break;
      case "--timeout":
        timeout = takeInt();
        break;
      case "--workers":
        workers = takeInt();
        break;
      case "--old-skill-dir":
        oldSkillDir = takeValue();
        break;
      case "--repo-root":
        repoRoot = takeValue();
        break;
      case "--grader-model":
        graderModel = takeValue();
        break;
      case "--grader-effort":
        graderEffort = takeValue();
        break;
      case "--stream":
        if (inlineValue !== null) {
          throw new CliUsageError(`argument --stream: ignored explicit argument '${inlineValue}'`);
        }
        stream = true;
        i += 1;
        break;
      case "--override-executor":
        if (inlineValue !== null) {
          throw new CliUsageError(`argument --override-executor: ignored explicit argument '${inlineValue}'`);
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
    model,
    effort,
    timeout,
    workers,
    oldSkillDir,
    repoRoot,
    graderModel,
    graderEffort,
    stream,
    overrideExecutor,
  };
}

export function createMain(deps: RunRunbookDeps): (argv: string[]) => Promise<number> {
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

    const options: RunRunbookOptions = {
      cli: args.cli,
      runbook: args.runbook,
      workspace: args.workspace,
      model: args.model,
      effort: args.effort,
      timeout: args.timeout,
      workers: args.workers,
      oldSkillDir: args.oldSkillDir,
      repoRoot: args.repoRoot,
      stream: args.stream,
      graderModel: args.graderModel,
      graderEffort: args.graderEffort,
      overrideExecutor: args.overrideExecutor,
    };
    return runRunbook(deps, options);
  };
}
