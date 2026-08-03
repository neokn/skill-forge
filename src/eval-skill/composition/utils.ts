/** Composition root for `utils.ts`. Wires the real adapters (`node:fs` via
 * `NodeFileSystem`, `Bun.YAML` via `BunYaml`) into `createRunbookService`
 * and re-exports `loadRunbook`/`parseSkillMd` with the exact single-argument
 * signatures the flat `utils.ts` shim (and every existing consumer) already
 * imports. `pyRepr`/`pyTypeName` need no wiring — re-exported straight from
 * `shared/py`. */

import { nodeFileSystem } from "../adapters/secondary/fs/node-file-system";
import { bunYaml } from "../adapters/secondary/yaml/bun-yaml";
import { createRunbookService } from "../core/application/services/runbook";

export { pyRepr, pyTypeName } from "../shared/py";

const runbookService = createRunbookService({ fs: nodeFileSystem, yaml: bunYaml });

export function loadRunbook(path: string): Record<string, unknown> {
  return runbookService.loadRunbook(path);
}

export function parseSkillMd(skillPath: string): [name: string, description: string, content: string] {
  return runbookService.parseSkillMd(skillPath);
}
