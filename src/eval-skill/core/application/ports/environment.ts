/** Driven port: ambient process context. Mirrors the `process.cwd()` /
 * `process.platform` reads scattered across the flat scripts (e.g.
 * `run_eval.ts`'s path resolution, `run_loop.ts`'s platform-conditional
 * browser-open command). Environment *variables* are the
 * `ProcessRunnerPort.currentEnvironment()` capability instead — this port
 * is only ambient identity/location, not the full environment snapshot. */
export interface EnvironmentPort {
  currentWorkingDirectory(): string;
  /** `"darwin" | "win32" | "linux"` — used only for platform-conditional
   * behavior the scripts already key on. */
  platform(): string;
  /** `"arm64" | "x64" | ...` (`process.arch`) — paired with `platform()` by
   * `run_behavioral.ts`'s sandbox-population filter to identify the CURRENT
   * host's packaged binary (Task 2/5's `bin/<name>-<platform>-<arch>`
   * convention) among a skill's per-platform binaries. */
  arch(): string;
}
