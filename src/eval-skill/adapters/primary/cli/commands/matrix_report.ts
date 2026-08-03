/** Primary adapter: `matrix_report`'s CLI entry point. Port of
 * `matrix_report.py`'s `main` -- argv parsing, `-h`/`--help`, and the
 * stdout/stderr + exit-code contract. Originally moved verbatim from the
 * flat `matrix_report.ts`; the workspace-base/combo-discovery contract
 * below has since had a clean-break layout change (see HELP_TEXT).
 *
 * Usage:
 *   bun run matrix_report.ts --workspace-base DIR [--out PATH]
 *
 * --out defaults to "<DIR>/matrix.md" (`defaultOutPath`, a pure domain
 * helper -- this adapter may not import `node:path` directly).
 *
 * Exit codes: 0 = report written; 2 = no benchmark.json found in DIR
 * itself or in any child combo directory (nothing to report), or a CLI
 * usage error.
 *
 * The only side effects this command needs -- discovering combo dirs,
 * reading each combo's benchmark.json/review.json, and writing the
 * rendered report -- live in
 * `core/application/use-cases/matrix_report.ts`. This adapter may only
 * import `core/**`/`shared/**` (never `composition/matrix_report.ts`), so
 * it never constructs the real adapter itself: `createMain(deps)` takes
 * the wired `MatrixReportUseCase` as an explicit parameter -- plain
 * dependency injection, no service-locator/mutable-slot indirection.
 * `composition/matrix_report.ts` builds the real instance and calls
 * `createMain(...)` once, at wiring time, exporting the result as
 * `main`. */

import { defaultOutPath, generateMarkdown } from "../../../../core/domain/matrix_report";
import type { MatrixReportUseCase } from "../../../../core/application/use-cases/matrix_report";

const PROG = "matrix_report.ts";
const USAGE_LINE = `usage: ${PROG} [-h] --workspace-base WORKSPACE_BASE [--out OUT]`;
const HELP_TEXT = `${USAGE_LINE}

Model x effort matrix report: one markdown row per combo iteration dir.

options:
  -h, --help            show this help message and exit
  --workspace-base WORKSPACE_BASE
                        base iteration dir, e.g. result/<id>/iteration-1 --
                        counts as a combo itself if it has a benchmark.json,
                        plus every child directory with one (e.g. iteration-
                        1/claude-sonnet-5-low)
  --out OUT             markdown output path (default: <workspace-
                        base>/matrix.md)
`;

/** Builds `main(argv)`, closing over the already-wired `MatrixReportUseCase`
 * (real fs I/O, bound to the real adapter by
 * `composition/matrix_report.ts`). Plain dependency injection: `deps` is an
 * ordinary function parameter, not a service-locator or a slot this module
 * writes into. The composition module calls `createMain(deps)` exactly
 * once, at wiring time, and exports the returned function as `main`. */
export function createMain(deps: MatrixReportUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    let workspaceBase: string | undefined;
    let out: string | undefined;

    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--help" || arg === "-h") {
        console.log(HELP_TEXT);
        return 0;
      }
      if (arg === "--workspace-base") {
        workspaceBase = argv[++i];
        continue;
      }
      if (arg.startsWith("--workspace-base=")) {
        workspaceBase = arg.slice("--workspace-base=".length);
        continue;
      }
      if (arg === "--out") {
        out = argv[++i];
        continue;
      }
      if (arg.startsWith("--out=")) {
        out = arg.slice("--out=".length);
        continue;
      }
      console.error(USAGE_LINE);
      console.error(`${PROG}: error: unrecognized arguments: ${arg}`);
      return 2;
    }

    if (workspaceBase === undefined) {
      console.error(USAGE_LINE);
      console.error(`${PROG}: error: the following arguments are required: --workspace-base`);
      return 2;
    }

    const rows = deps.discoverComboDirs(workspaceBase).map((dir) => deps.buildRow(dir));

    if (rows.length === 0 || rows.every((row) => row.missingBenchmark)) {
      console.error(
        `ERROR: no benchmark.json found in ${workspaceBase} or any child combo directory`,
      );
      return 2;
    }

    const outPath = out ?? defaultOutPath(workspaceBase);
    deps.writeReport(outPath, generateMarkdown(rows));
    console.log(outPath);
    return 0;
  };
}
