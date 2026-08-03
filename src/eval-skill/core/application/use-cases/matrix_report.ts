/** Use-case: `matrix_report`'s I/O orchestration -- discovering combo
 * directories inside a workspace base (`discoverComboDirs`), resolving one
 * combo dir's row from its `benchmark.json`/`review.json` (`buildRow`), and
 * writing the rendered report to disk (`writeReport`). Originally ported
 * from the flat `matrix_report.ts`'s `discoverComboDirs`/`_load_json`/
 * `buildRow`/`main`'s mkdir+write tail; `discoverComboDirs` has since
 * moved past that port to the clean-break child-directory layout (see its
 * own doc comment below), rewired onto `FileSystemPort` so this module
 * never touches `node:fs` directly -- `composition/matrix_report.ts` binds
 * the real adapter.
 *
 * Purely a port-parameterized factory -- no assignable/mutable slot lives
 * here (same shape as T4's `check_trace`/T5's `freeze_inputs` use-cases).
 * `adapters/primary/cli/commands/matrix_report.ts` needs this shape as a
 * *type* (`MatrixReportUseCase`, defined here alongside the factory) but
 * receives the actual wired *instance* as an explicit parameter to its own
 * `createMain(deps)` factory -- composition builds the instance and passes
 * it in; core never gets written into from outside. */

import { basename, dirname, join } from "node:path";
import type { FileSystemPort } from "../ports/file-system";
import type { MatrixRow } from "../../domain/matrix_report";

export interface MatrixReportUseCaseDeps {
  fs: FileSystemPort;
}

export interface MatrixReportUseCase {
  /** `workspaceBase` (B) itself, if `B/benchmark.json` exists, then every
   * CHILD directory of B that has its own `benchmark.json`, sorted by
   * child name. B's inclusion is independent of whether it has any
   * qualifying children -- a pure-matrix run's base dir has no
   * benchmark.json of its own (every combo lives one level down as a
   * child), so it is simply skipped, not required to be absent.
   * Deterministic regardless of directory-walk order. */
  discoverComboDirs(workspaceBase: string): string[];
  /** Port of `build_row`: one row's worth of cell values for `comboDir`.
   * review.json's verdict is read independently of benchmark.json's
   * presence -- the two files are unrelated availability signals, even
   * though in practice review.json never exists without a benchmark.json
   * next to it (grade_result.ts's review command requires one). */
  buildRow(comboDir: string): MatrixRow;
  /** Port of `main`'s mkdir+write tail: ensure the output directory exists,
   * then write the rendered markdown to `outPath`. */
  writeReport(outPath: string, markdown: string): void;
}

/** Build a `MatrixReportUseCase` bound to the given ports. */
export function createMatrixReportUseCase(deps: MatrixReportUseCaseDeps): MatrixReportUseCase {
  function isDirectory(path: string): boolean {
    try {
      return deps.fs.statSync(path).isDirectory();
    } catch {
      return false;
    }
  }

  function isFile(path: string): boolean {
    try {
      return deps.fs.statSync(path).isFile();
    } catch {
      return false;
    }
  }

  function discoverComboDirs(workspaceBase: string): string[] {
    const dirs: string[] = [];
    if (isFile(join(workspaceBase, "benchmark.json"))) {
      dirs.push(workspaceBase);
    }

    if (isDirectory(workspaceBase)) {
      const children = deps.fs
        .readdirSync(workspaceBase)
        .filter((name) => isDirectory(join(workspaceBase, name)) && isFile(join(workspaceBase, name, "benchmark.json")))
        .sort();
      for (const name of children) {
        dirs.push(join(workspaceBase, name));
      }
    }

    return dirs;
  }

  /** Parsed JSON value, or null when the file is absent/unparseable --
   * callers treat both the same way (a missing dependency, not an error).
   * Port of `_load_json`. */
  function loadJson(path: string): unknown {
    if (!isFile(path)) {
      return null;
    }
    // Only JSON.parse's failure is swallowed to null (matching Python's
    // `except json.JSONDecodeError`) -- readFileSync itself stays outside
    // the try/catch so a read failure (e.g. EACCES/EISDIR) propagates
    // instead of being misreported as "missing benchmark". Residual gap:
    // Node's readFileSync(path, "utf-8") lossily decodes invalid UTF-8
    // instead of throwing, unlike Python's read_text(encoding="utf-8")
    // which raises UnicodeDecodeError -- a platform/runtime difference,
    // accepted as-is.
    const text = deps.fs.readFileSync(path, "utf-8");
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  /** A plain JSON object, or null for anything else (Python's
   * `isinstance(x, dict)`, which is false for lists/strings/numbers/etc.). */
  function asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  }

  function buildRow(comboDir: string): MatrixRow {
    const benchmark = asRecord(loadJson(join(comboDir, "benchmark.json")));
    const review = asRecord(loadJson(join(comboDir, "review.json")));
    const verdict = review === null ? null : (review["verdict"] ?? null);

    if (benchmark === null) {
      return {
        combo: basename(comboDir),
        missingBenchmark: true,
        model: null,
        effort: null,
        primaryPasses: "benchmark missing",
        baselinePasses: "benchmark missing",
        deltaPassRate: null,
        deltaTimeSeconds: null,
        deltaTokens: null,
        deltaCostUsd: null,
        verdict,
      };
    }

    const metadata = asRecord(benchmark["metadata"]) ?? {};
    const runSummary = asRecord(benchmark["run_summary"]) ?? {};
    const delta = asRecord(runSummary["delta"]) ?? {};
    const primaryName = delta["primary"];
    const baselineName = delta["baseline"];
    const primarySummary =
      typeof primaryName === "string" && primaryName !== "" ? (asRecord(runSummary[primaryName]) ?? {}) : {};
    const baselineSummary =
      typeof baselineName === "string" && baselineName !== "" ? (asRecord(runSummary[baselineName]) ?? {}) : {};

    return {
      combo: basename(comboDir),
      missingBenchmark: false,
      model: metadata["executor_model"] ?? null,
      effort: metadata["executor_effort"] ?? null,
      primaryPasses: primarySummary["passes"] ?? null,
      baselinePasses: baselineSummary["passes"] ?? null,
      deltaPassRate: delta["pass_rate"] ?? null,
      deltaTimeSeconds: delta["time_seconds"] ?? null,
      deltaTokens: delta["tokens"] ?? null,
      deltaCostUsd: delta["cost_usd"] ?? null,
      verdict,
    };
  }

  function writeReport(outPath: string, markdown: string): void {
    deps.fs.mkdirSync(dirname(outPath), { recursive: true });
    deps.fs.writeFileSync(outPath, markdown, "utf-8");
  }

  return { discoverComboDirs, buildRow, writeReport };
}
