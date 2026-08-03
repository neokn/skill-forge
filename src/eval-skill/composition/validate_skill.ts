/** Composition root for `validate_skill.ts`. Wires the real `node:fs`/
 * `Bun.YAML` adapters (`nodeFileSystem`, `bunYaml`) into
 * `createValidateSkillUseCase`, exposing the wired instance three ways:
 *   - `checkForbiddenFiles(skillDir)` / `lintSkill(skillDirInput)` --
 *     standalone bound functions with the exact single-argument signatures
 *     the flat `validate_skill.ts` shim (and every existing consumer/test)
 *     already imports.
 *   - `validateSkillMainDeps` -- the wired `ValidateSkillUseCase` itself,
 *     injected into `createMain(deps)` below (plain constructor-
 *     style injection: the primary adapter takes its dependencies as an
 *     explicit parameter, never by importing this composition module or
 *     reading a mutable slot).
 * The rest of the module's public surface (the `MAX_*`/`ALLOWED_PROPERTIES`/
 * `FORBIDDEN_ROOT_FILES` constants, the `LintLevel`/`LintResult`/
 * `SkillDirListing`/`LintReport` types, and the pure `stripCodeFences`/
 * `normalizeRef`/`extractReferences`/`checkFrontmatter`/`checkBody`/
 * `checkTodos`/`checkReferences`/`checkUnreferencedFiles`/`buildReport`
 * functions) is pure and needs no wiring -- re-exported straight from
 * `core/domain/validate_skill`. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { bunYaml } from "../adapters/secondary/yaml/bun-yaml";
import {
  createValidateSkillUseCase,
  type ValidateSkillUseCase,
} from "../core/application/use-cases/validate_skill";
import type { LintResult } from "../core/domain/validate_skill";

export * from "../core/domain/validate_skill";

const useCase = createValidateSkillUseCase({ fs: nodeFileSystem, yaml: bunYaml });

/** The wired `ValidateSkillUseCase` -- pass this into `createMain(deps)`. */
export const validateSkillMainDeps: ValidateSkillUseCase = useCase;

export function checkForbiddenFiles(skillDir: string): LintResult[] {
  return useCase.checkForbiddenFiles(skillDir);
}

export function lintSkill(skillDirInput: string): LintResult[] {
  return useCase.lintSkill(skillDirInput);
}

// ---------------------------------------------------------------------------
// CLI entry -- the wired `main` (createMain × the deps above); the
// `import.meta.main` footer fires only when this file IS the process entry
// point, never via `cli.ts`'s lazy `import()`. See ARCHITECTURE.md.

import { createMain } from "../adapters/primary/cli/commands/validate_skill";
export const main = createMain(validateSkillMainDeps);

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
