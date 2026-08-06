/** Composition wiring for the executor base service: binds the real
 * adapters (NodeFileSystem, CryptoIds, BunProcessRunner) into
 * `core/application/services/executors/base.ts` and exports the wired
 * surface under its original, unprefixed names. This file IS the canonical
 * import path for that surface (`tests/executors_base.test.ts` and every
 * driver test import it directly); `collectEvents` here is the exact
 * function reference `composition/run_behavioral.ts` /
 * `composition/grade_result.ts` bind into their `deps` singletons. */

import { nodeFileSystem } from "../../adapters/secondary/fs/node-file-system";
import { cryptoIds } from "../../adapters/secondary/ids/crypto-ids";
import { bunProcessRunner } from "../../adapters/secondary/process/bun-process-runner";
import {
  createBaseService,
  iterStreamEvents,
  waitForExit,
  type CollectEventsOptions,
  type LaunchedProcess,
  type LaunchOptions,
} from "../../core/application/services/executors/base";

export { FileNotFoundError } from "../../shared/errors";
export type { CollectEventsOptions, LaunchedProcess, LaunchOptions };
export { iterStreamEvents, waitForExit };

const baseService = createBaseService({ fs: nodeFileSystem, ids: cryptoIds, processRunner: bunProcessRunner });

export function injectCandidateSkill<T>(
  mountDirName: string,
  skillName: string,
  skillDescription: string,
  fn: (cleanName: string, sandbox: string) => Promise<T>,
): Promise<T> {
  return baseService.injectCandidateSkill(mountDirName, skillName, skillDescription, fn);
}

export function launch(cmd: string[], options?: LaunchOptions): LaunchedProcess {
  return baseService.launch(cmd, options);
}

export function collectEvents(
  cmd: string[],
  cwd: string,
  timeout: number,
  options?: CollectEventsOptions,
): Promise<[events: unknown[], durationMs: number, exitCode: number | null]> {
  return baseService.collectEvents(cmd, cwd, timeout, options);
}
