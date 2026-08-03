/** Use-case: `generate_report`'s two side-effecting operations — reading
 * and JSON-parsing the run_loop output (`loadReportData`) and writing the
 * rendered HTML to a file (`writeReport`). Ported from the flat
 * `generate_report.ts`'s `main` (behavior-pinned; do not "improve"),
 * rewired onto `FileSystemPort` so this module never touches `node:fs`
 * directly — `composition/generate_report.ts` binds the real adapter.
 *
 * `loadReportData`'s `input === "-"` branch (read fd 0 for stdin instead of
 * the given path) is moved verbatim from `main`'s own ternary; the
 * `FileSystemPort.readFileSync` overload accepting `string | number` exists
 * specifically for this call (see the port's own doc comment). No
 * try/catch here: a missing file or malformed JSON must keep throwing
 * unwrapped, exactly like the original's uncaught
 * `FileNotFoundError`/`json.JSONDecodeError` (exit 1 via `process.exit`
 * on the CLI entry's unhandled rejection) — wrapping it would change
 * behavior.
 *
 * Purely a port-parameterized factory — no assignable/mutable slot lives
 * here. `adapters/primary/cli/commands/generate_report.ts` needs this
 * shape as a *type* (`GenerateReportUseCase`, defined here alongside the
 * factory) but receives the actual wired *instance* as an explicit
 * parameter to its own `createMain(deps)` factory — composition builds the
 * instance and passes it in; core never gets written into from outside. */

import type { FileSystemPort } from "../ports/file-system";
import type { ReportData } from "../../domain/generate_report";

export interface GenerateReportUseCaseDeps {
  fs: FileSystemPort;
}

export interface GenerateReportUseCase {
  /** Read `inputPath` (or stdin, when `inputPath === "-"`) and parse it as
   * JSON. Mirrors `main`'s
   * `input === "-" ? readFileSync(0, "utf-8") : readFileSync(input, "utf-8")`
   * followed by `JSON.parse(text) as ReportData`. */
  loadReportData(inputPath: string): ReportData;
  /** Write the rendered HTML to `outputPath`. Mirrors `main`'s
   * `writeFileSync(output, htmlOutput)` (default utf-8 encoding). */
  writeReport(outputPath: string, html: string): void;
}

/** Build a `GenerateReportUseCase` bound to the given ports. */
export function createGenerateReportUseCase(deps: GenerateReportUseCaseDeps): GenerateReportUseCase {
  function loadReportData(inputPath: string): ReportData {
    const text = inputPath === "-" ? deps.fs.readFileSync(0, "utf-8") : deps.fs.readFileSync(inputPath, "utf-8");
    return JSON.parse(text) as ReportData;
  }

  function writeReport(outputPath: string, html: string): void {
    deps.fs.writeFileSync(outputPath, html);
  }

  return { loadReportData, writeReport };
}
