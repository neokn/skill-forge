/** Composition wiring for the codex executor driver — the codex twin of
 * `./claude_cli.ts`, same canonical-module contract (`getExecutor("codex")`
 * returns THIS namespace; `tests/executors_codex_cli.test.ts` imports this
 * exact path and patches `deps` directly).
 *
 * `TimeoutError` re-exports the SAME class `./claude_cli.ts` also
 * re-exports (both from `shared/errors.ts`) — pre-migration, `codex_cli`
 * re-exported it `from "./claude_cli"`; the shared origin satisfies that
 * identity contract without a dependency between the two drivers.
 * `processEnv` is deps-free in the codex core driver, so it is a direct
 * re-export rather than a wrapper. */

import { injectCandidateSkill, iterStreamEvents, launch } from "./base";
import * as codexCliCore from "../../core/application/services/executors/codex_cli";

export { TimeoutError } from "../../shared/errors";

/** The ONE mutable codex-driver deps instance — see the module doc. No
 * `env` property (the flat script's `deps` never had one either). */
export const deps: codexCliCore.CodexCliDeps = {
  launch,
  iterStreamEvents,
};

export const processEnv = codexCliCore.processEnv;
export const scanEvents = codexCliCore.scanEvents;

export function runTriggerQuery(
  query: string,
  skillName: string,
  skillDescription: string,
  timeout: number,
  projectRoot: string,
  options?: codexCliCore.TriggerQueryOptions,
): Promise<boolean> {
  return codexCliCore.runTriggerQuery(
    deps,
    injectCandidateSkill,
    query,
    skillName,
    skillDescription,
    timeout,
    projectRoot,
    options,
  );
}

export const behavioralCommand = codexCliCore.behavioralCommand;
export const extractUsage = codexCliCore.extractUsage;
export const renderTranscript = codexCliCore.renderTranscript;
export type TriggerQueryOptions = codexCliCore.TriggerQueryOptions;
export type BehavioralCommandOptions = codexCliCore.BehavioralCommandOptions;
export type Usage = codexCliCore.Usage;
