/**
 * eval-skill CLI dispatcher — the single entry point compiled into
 * `dist/eval-skill-<platform>` by `bun build --compile` (see root
 * `package.json`'s `build:eval-skill:*` scripts).
 *
 * This dispatcher is a NEW surface with no Python/argparse contract to
 * mirror, so its own behavior is kept deliberately simple (unlike the
 * per-script `main(argv)` entry points it forwards to, which each reproduce
 * their Python original's CLI contract exactly):
 *
 *   - First argv token is a kebab-case subcommand name (see SUBCOMMANDS
 *     below). Remaining tokens are forwarded verbatim, unparsed, to that
 *     subcommand's own `main(argv)` — each subcommand script still owns its
 *     own `-h`/`--help` handling and argument parsing.
 *   - No subcommand, or an unrecognized one -> usage on stderr, exit 2.
 *   - `-h` / `--help` / `help` as the first token -> usage on stdout, exit 0.
 *
 * Subcommand modules — each command's `composition/<name>.ts`, which
 * carries the fully-wired `main` — are lazy-imported (`await import(...)`)
 * specifically so that invoking one subcommand never pays the load cost —
 * or risks the module-level side effects — of the others.
 *
 * Compiled-binary argv note: `bun build --compile` executables report
 * `process.argv` as `["bun", "/$bunfs/.../<binary-name>", ...args]` (Bun
 * substitutes a synthetic argv[0]/argv[1] pair to keep the shape identical
 * to an interpreted script), verified empirically against this repo's Bun
 * versions (stable 1.3.14, used for `--compile`; canary 1.4.0-canary.1 on
 * PATH for everyday `bun run`). That means `process.argv.slice(2)` below
 * yields the same remaining args whether invoked as
 * `bun cli.ts <subcommand> ...` or as the compiled
 * `./dist/eval-skill-<platform> <subcommand> ...` — no extra normalization
 * is needed here.
 */

interface SubcommandModule {
  main(argv: string[]): Promise<number>;
}

const SUBCOMMANDS: Record<string, () => Promise<SubcommandModule>> = {
  "freeze-inputs": () => import("./composition/freeze_inputs"),
  "validate-skill": () => import("./composition/validate_skill"),
  "init-runbook": () => import("./composition/init_runbook"),
  "run-eval": () => import("./composition/run_eval"),
  "run-iteration": () => import("./composition/run_iteration"),
  "run-runbook": () => import("./composition/run_runbook"),
  "run-behavioral": () => import("./composition/run_behavioral"),
  "grade-result": () => import("./composition/grade_result"),
  "aggregate-benchmark": () => import("./composition/aggregate_benchmark"),
  "matrix-report": () => import("./composition/matrix_report"),
  "render-report": () => import("./composition/render_report"),
  "check-trace": () => import("./composition/check_trace"),
  "improve-description": () => import("./composition/improve_description"),
  "run-loop": () => import("./composition/run_loop"),
  "generate-report": () => import("./composition/generate_report"),
  "generate-review": () => import("./eval-viewer/generate_review"),
};

function usage(): string {
  const lines = ["Usage: eval-skill <subcommand> [args...]", "", "Subcommands:"];
  for (const name of Object.keys(SUBCOMMANDS)) {
    lines.push(`  ${name}`);
  }
  return lines.join("\n");
}

/** Compile-time define injected by `package_skill.ts`'s `--platform`
 * compile-and-inject step (`--define BUILD_INFO=<json-string-literal>`) --
 * present only in a `bun build --compile` binary, never when running from
 * source. `typeof BUILD_INFO` (rather than referencing `BUILD_INFO`
 * directly) is what makes this safe to evaluate in dev mode: JS's `typeof`
 * never throws on an unresolved identifier, it just reports `"undefined"`. */
declare const BUILD_INFO: string;

export async function main(argv: string[]): Promise<number> {
  const [subcommand, ...rest] = argv;

  if (subcommand === "--version" || subcommand === "-v") {
    console.log(typeof BUILD_INFO === "string" ? BUILD_INFO : "dev (running from source)");
    return 0;
  }

  if (!subcommand) {
    console.error(usage());
    return 2;
  }

  if (subcommand === "-h" || subcommand === "--help" || subcommand === "help") {
    console.log(usage());
    return 0;
  }

  const loadSubcommand = SUBCOMMANDS[subcommand];
  if (!loadSubcommand) {
    console.error(`Unknown subcommand: ${subcommand}`);
    console.error("");
    console.error(usage());
    return 2;
  }

  const subcommandModule = await loadSubcommand();
  return subcommandModule.main(rest);
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
