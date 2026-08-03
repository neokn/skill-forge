/** Composition wiring for the claude executor driver: binds the wired base
 * service (`./base`) into `core/application/services/executors/claude_cli.ts`
 * and exports the driver's surface under its original, unprefixed names.
 * This file IS the canonical claude driver module: `getExecutor("claude")`
 * (`./index.ts`) returns THIS module's namespace object, and
 * `tests/executors_claude_cli.test.ts` imports this exact path — so the
 * `.toBe(cc)` module-identity assertion and the production wiring finally
 * point at the same file.
 *
 * **`deps` singleton contract**: `deps` below is THE one mutable
 * claude-driver instance — same property names and default bindings as the
 * pre-migration flat script's own `export const deps`. Tests patch it
 * directly (`cc.deps.launch = fake`, restored in `afterEach`); every call
 * below reads `deps.launch(...)`/`deps.iterStreamEvents(...)` as a
 * late-bound property lookup inside the core driver — never destructured. */

import { injectCandidateSkill, iterStreamEvents, launch } from "./base";
import * as claudeCliCore from "../../core/application/services/executors/claude_cli";

export { TimeoutError } from "../../shared/errors";

/** The ONE mutable claude-driver deps instance — see the module doc. */
export const deps: claudeCliCore.ClaudeCliDeps = {
  launch,
  iterStreamEvents,
  env: process.env,
};

export function processEnv(): Record<string, string> {
  return claudeCliCore.processEnv(deps);
}

export const scanStreamEvents = claudeCliCore.scanStreamEvents;

export function runTriggerQuery(
  query: string,
  skillName: string,
  skillDescription: string,
  timeout: number,
  projectRoot: string,
  options?: claudeCliCore.TriggerQueryOptions,
): Promise<boolean> {
  return claudeCliCore.runTriggerQuery(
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

export const behavioralCommand = claudeCliCore.behavioralCommand;
export const extractUsage = claudeCliCore.extractUsage;
export const renderTranscript = claudeCliCore.renderTranscript;
export type TriggerQueryOptions = claudeCliCore.TriggerQueryOptions;
export type BehavioralCommandOptions = claudeCliCore.BehavioralCommandOptions;
export type Usage = claudeCliCore.Usage;
