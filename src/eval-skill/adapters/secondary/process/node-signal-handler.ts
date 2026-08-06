/** Secondary adapter: ProcessSignalsPort on `process.on(signal)`.
 *
 * One module-level registry, installed lazily on first registration and at
 * most ONE listener per signal for the process lifetime (spec §1 point 2 —
 * a per-run listener would trip Node's 10-listener warning at the 11th
 * concurrent executeRun). After the cleanups run the process exits
 * `128 + signal number` (SIGTERM→143, SIGINT→130), matching the shell
 * convention for signal deaths — NEVER zero (spec §1 point 3: the repo's
 * one prior handler resolves 0, and copying that would make an interrupted
 * eval report success). */

import type { ProcessSignalsPort } from "../../../core/application/ports/process-signals";

const SIGNAL_EXIT_CODES = { SIGTERM: 143, SIGINT: 130 } as const;

const cleanups = new Set<() => void>();
let installed = false;

function installOnce(): void {
  if (installed) return;
  installed = true;
  for (const signal of Object.keys(SIGNAL_EXIT_CODES) as Array<keyof typeof SIGNAL_EXIT_CODES>) {
    process.on(signal, () => {
      for (const fn of [...cleanups]) {
        try {
          fn();
        } catch {
          // best-effort: one failing cleanup must not stop the others
        }
      }
      process.exit(SIGNAL_EXIT_CODES[signal]);
    });
  }
}

export class NodeSignalHandler implements ProcessSignalsPort {
  onTerminate(fn: () => void): () => void {
    installOnce();
    cleanups.add(fn);
    return () => {
      cleanups.delete(fn);
    };
  }
}

/** Stateless facade over the module-level registry — a single shared
 * instance is the port composition roots wire. */
export const nodeProcessSignals: ProcessSignalsPort = new NodeSignalHandler();
