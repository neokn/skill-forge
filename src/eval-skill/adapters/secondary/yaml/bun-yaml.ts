/** Secondary adapter: YamlPort on Bun's built-in YAML parser. */

import type { YamlPort } from "../../../core/application/ports/yaml";

export class BunYaml implements YamlPort {
  parse(text: string): unknown {
    return Bun.YAML.parse(text);
  }
}

/** Stateless — a single shared instance is the port composition roots wire. */
export const bunYaml: YamlPort = new BunYaml();
