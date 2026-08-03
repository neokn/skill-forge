/** Driven port: YAML deserialization (runbooks and `SKILL.md` frontmatter
 * are YAML). Mirrors `Bun.YAML.parse` — the only YAML entry point used by
 * `utils.ts` / `validate_skill.ts` today. */
export interface YamlPort {
  /** `Bun.YAML.parse` equivalent. Throws on malformed input. */
  parse(text: string): unknown;
}
