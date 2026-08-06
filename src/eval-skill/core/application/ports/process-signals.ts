/** Driven port: terminating-signal cleanup (followups spec §1). Lets a
 * use-case register best-effort cleanup for resources that would otherwise
 * leak on SIGTERM/SIGINT (hermetic run sandboxes under $TMPDIR/skf-*).
 *
 * Contract the adapter must honor (spec §1's three musts):
 * - a SINGLE registry behind at most one process listener per signal, no
 *   matter how many concurrent runs register (Node warns at 10 listeners;
 *   `run-iteration` runs up to `--workers` executeRun calls in-process);
 * - after running the cleanups the process exits NON-ZERO (128+signal) —
 *   an interrupted eval must never report success;
 * - callbacks are best-effort: one throwing must not stop the others. */
export interface ProcessSignalsPort {
  /** Register `fn` to run when the process receives a terminating signal.
   * Returns an unregister function — call it once the resource is cleaned
   * up normally, so the handler never touches a path some later run may
   * legitimately reuse. */
  onTerminate(fn: () => void): () => void;
}
