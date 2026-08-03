#!/usr/bin/env bun
/** Platform adapter: generate agents/openai.yaml (Codex UI metadata) for a
 * skill. Port of `generate_openai_yaml.py`.
 *
 * The sidecar ships inside the skill so one directory serves both Claude
 * Code and Codex; the SKILL.md body stays platform-neutral. Field rules and
 * constraints: references/openai-yaml.md.
 *
 * Usage:
 *   generate_openai_yaml.ts <skill_dir> [--name <skill_name>]
 *     [--interface key=value] [--mcp-tool value=...,transport=...,url=...,description=...]
 *
 * The emitted YAML body is hand-built (this script never calls a generic
 * YAML dumper for writing) — only reading existing/frontmatter YAML goes
 * through a parser (`Bun.YAML.parse`), matching py's `yaml.safe_load` used
 * exclusively for reads.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve as resolvePath, sep } from "node:path";

export const ACRONYMS = new Set(["GH", "MCP", "API", "CI", "CLI", "LLM", "PDF", "PR", "UI", "URL", "SQL"]);

export const BRANDS: Record<string, string> = {
  openai: "OpenAI",
  openapi: "OpenAPI",
  github: "GitHub",
  pagerduty: "PagerDuty",
  datadog: "DataDog",
  sqlite: "SQLite",
  fastapi: "FastAPI",
};

export const SMALL_WORDS = new Set(["and", "or", "to", "up", "with"]);

export const ALLOWED_INTERFACE_KEYS = new Set([
  "display_name",
  "short_description",
  "icon_small",
  "icon_large",
  "brand_color",
  "default_prompt",
]);

export const ALLOWED_TOOL_KEYS = new Set(["value", "description", "transport", "url"]);

/** A plain YAML/JSON mapping (JS object, not an array, not null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python `bool(x)` truthiness for the value shapes `dict.get()` can surface
 * here (str, None/undefined, and whatever round-trips through YAML). */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.length > 0;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** Path.resolve(strict=False) equivalent: fully resolve every symlink that
 * actually exists, then lexically append whatever tail doesn't. Node's
 * `fs.realpathSync` throws the moment any component is missing (ENOENT),
 * unlike Python's `Path.resolve()`, which keeps resolving as far as it can
 * and leaves the rest untouched. Walking one path component at a time
 * reproduces that: once a component's `lstat` fails, every remaining
 * component (including symlink targets already queued from an earlier
 * component) is appended literally with no further existence checks. */
function resolvePathLoose(inputPath: string): string {
  const abs = resolvePath(inputPath);
  const rootLen = abs.indexOf(sep) === 0 ? 1 : 0; // POSIX root "/"; Windows drive roots aren't a target platform here
  const root = abs.slice(0, rootLen) || sep;
  const remaining = abs
    .slice(root.length)
    .split(sep)
    .filter((part) => part !== "");
  let current = root;
  let linkHops = 0;
  while (remaining.length > 0) {
    const next = remaining.shift()!;
    const candidate = current === root ? root + next : join(current, next);
    let isSymlink = false;
    try {
      isSymlink = lstatSync(candidate).isSymbolicLink();
    } catch {
      current = candidate;
      continue;
    }
    if (isSymlink) {
      linkHops++;
      if (linkHops > 100) {
        throw new Error(`ELOOP: too many symbolic links resolving '${inputPath}'`);
      }
      const target = readlinkSync(candidate);
      if (isAbsolute(target)) {
        const targetRootLen = target.indexOf(sep) === 0 ? 1 : 0;
        const targetRoot = target.slice(0, targetRootLen) || sep;
        const targetParts = target
          .slice(targetRoot.length)
          .split(sep)
          .filter((part) => part !== "");
        remaining.unshift(...targetParts);
        current = targetRoot;
      } else {
        remaining.unshift(...target.split(sep).filter((part) => part !== ""));
      }
      continue;
    }
    current = candidate;
  }
  return current;
}

export function yamlQuote(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
  return `"${escaped}"`;
}

/** Python `str.capitalize()`: first char upper, rest lower. */
function pyCapitalize(word: string): string {
  if (word.length === 0) return word;
  return word[0]!.toUpperCase() + word.slice(1).toLowerCase();
}

export function formatDisplayName(skillName: string): string {
  const words = skillName.split("-").filter((word) => word !== "");
  const formatted: string[] = [];
  words.forEach((word, index) => {
    const lower = word.toLowerCase();
    const upper = word.toUpperCase();
    if (ACRONYMS.has(upper)) {
      formatted.push(upper);
      return;
    }
    if (Object.hasOwn(BRANDS, lower)) {
      formatted.push(BRANDS[lower]!);
      return;
    }
    if (index > 0 && SMALL_WORDS.has(lower)) {
      formatted.push(lower);
      return;
    }
    formatted.push(pyCapitalize(word));
  });
  return formatted.join(" ");
}

export function generateShortDescription(displayName: string): string {
  let description = `Help with ${displayName} tasks`;

  if (description.length < 25) {
    description = `Help with ${displayName} tasks and workflows`;
  }
  if (description.length < 25) {
    description = `Help with ${displayName} tasks with guidance`;
  }

  if (description.length > 64) {
    description = `Help with ${displayName}`;
  }
  if (description.length > 64) {
    description = `${displayName} helper`;
  }
  if (description.length > 64) {
    description = `${displayName} tools`;
  }
  if (description.length > 64) {
    const suffix = " helper";
    const maxNameLength = 64 - suffix.length;
    const trimmed = displayName.slice(0, maxNameLength).trimEnd();
    description = `${trimmed}${suffix}`;
  }
  if (description.length > 64) {
    description = description.slice(0, 64).trimEnd();
  }

  if (description.length < 25) {
    description = `${description} workflows`;
    if (description.length > 64) {
      description = description.slice(0, 64).trimEnd();
    }
  }

  return description;
}

const FRONTMATTER_PATTERN = /^---\n([\s\S]*?)\n---/;

/** Read SKILL.md's frontmatter `name` field. Returns null (after printing an
 * `[ERROR]` line, matching py's return-None-on-failure control flow) rather
 * than throwing for every "not a valid skill dir" case; a raw file-read
 * failure (permissions, etc.) still propagates unwrapped, matching py's
 * uncaught `OSError`. Port of `read_frontmatter_name`. */
export function readFrontmatterName(skillDir: string): string | null {
  const skillMdPath = join(skillDir, "SKILL.md");
  if (!existsSync(skillMdPath)) {
    console.log(`[ERROR] SKILL.md not found in ${skillDir}`);
    return null;
  }
  const content = readFileSync(skillMdPath, "utf-8");
  const match = FRONTMATTER_PATTERN.exec(content);
  if (!match) {
    console.log("[ERROR] Invalid SKILL.md frontmatter format.");
    return null;
  }

  let frontmatter: unknown;
  try {
    frontmatter = Bun.YAML.parse(match[1]!);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`[ERROR] Invalid YAML frontmatter: ${message}`);
    return null;
  }
  if (!isPlainObject(frontmatter)) {
    console.log("[ERROR] Frontmatter must be a YAML dictionary.");
    return null;
  }
  const nameRaw = frontmatter["name"];
  if (typeof nameRaw !== "string" || nameRaw.trim() === "") {
    console.log("[ERROR] Frontmatter 'name' is missing or invalid.");
    return null;
  }
  return nameRaw.trim();
}

/** Port of `parse_interface_overrides`. Returns `[null, null]` (after
 * printing an `[ERROR]` line) on any malformed override, matching py's
 * `return None, None`. */
export function parseInterfaceOverrides(rawOverrides: string[]): [Record<string, string> | null, string[] | null] {
  const overrides: Record<string, string> = {};
  const optionalOrder: string[] = [];
  for (const item of rawOverrides) {
    const eqIdx = item.indexOf("=");
    if (eqIdx === -1) {
      console.log(`[ERROR] Invalid interface override '${item}'. Use key=value.`);
      return [null, null];
    }
    const key = item.slice(0, eqIdx).trim();
    const value = item.slice(eqIdx + 1).trim();
    if (!key) {
      console.log(`[ERROR] Invalid interface override '${item}'. Key is empty.`);
      return [null, null];
    }
    if (!ALLOWED_INTERFACE_KEYS.has(key)) {
      const allowed = [...ALLOWED_INTERFACE_KEYS].sort().join(", ");
      console.log(`[ERROR] Unknown interface field '${key}'. Allowed: ${allowed}`);
      return [null, null];
    }
    overrides[key] = value;
    if (key !== "display_name" && key !== "short_description" && !optionalOrder.includes(key)) {
      optionalOrder.push(key);
    }
  }
  return [overrides, optionalOrder];
}

/** Port of `parse_mcp_tools`. Returns null (after printing an `[ERROR]`
 * line) on any malformed `--mcp-tool` value. */
export function parseMcpTools(rawTools: string[] | undefined): Array<Record<string, string>> | null {
  const tools: Array<Record<string, string>> = [];
  for (const item of rawTools ?? []) {
    const tool: Record<string, string> = { type: "mcp" };
    for (const pair of item.split(",")) {
      const eqIdx = pair.indexOf("=");
      const key = (eqIdx === -1 ? pair : pair.slice(0, eqIdx)).trim();
      const value = (eqIdx === -1 ? "" : pair.slice(eqIdx + 1)).trim();
      if (!ALLOWED_TOOL_KEYS.has(key) || !value) {
        const allowed = [...ALLOWED_TOOL_KEYS].sort().join(", ");
        console.log(`[ERROR] Invalid --mcp-tool part '${pair}'. Allowed keys: ${allowed}`);
        return null;
      }
      tool[key] = value;
    }
    if (!("value" in tool)) {
      console.log("[ERROR] --mcp-tool requires at least value=<name>.");
      return null;
    }
    tools.push(tool);
  }
  return tools;
}

/** Port of `read_existing_dependencies`: read a previously-written
 * agents/openai.yaml's `dependencies.tools` list, if any, so regenerating
 * without `--mcp-tool` doesn't silently drop declared deps. Any read/parse
 * failure is treated the same as "nothing there" (returns null), matching
 * py's bare `except yaml.YAMLError: return None`. */
export function readExistingDependencies(outputPath: string): Array<Record<string, unknown>> | null {
  if (!existsSync(outputPath)) {
    return null;
  }
  let data: unknown;
  try {
    data = Bun.YAML.parse(readFileSync(outputPath, "utf-8"));
  } catch {
    return null;
  }
  if (isPlainObject(data) && isPlainObject(data["dependencies"])) {
    const tools = (data["dependencies"] as Record<string, unknown>)["tools"];
    if (Array.isArray(tools)) {
      return tools.filter(isPlainObject);
    }
  }
  return null;
}

/** Port of `dependency_lines`. */
export function dependencyLines(tools: Array<Record<string, unknown>>): string[] {
  const lines = ["", "dependencies:", "  tools:"];
  for (const tool of tools) {
    const type = pyTruthy(tool["type"]) ? tool["type"] : "mcp";
    lines.push(`    - type: ${yamlQuote(String(type))}`);
    for (const key of ["value", "description", "transport", "url"]) {
      const value = tool[key];
      if (pyTruthy(value)) {
        lines.push(`      ${key}: ${yamlQuote(String(value))}`);
      }
    }
  }
  return lines;
}

/** Port of `write_openai_yaml`. Writes `<skill_dir>/agents/openai.yaml` and
 * returns the written path, or null (after printing an `[ERROR]` line) on
 * any validation failure. */
export function writeOpenaiYaml(
  skillDir: string,
  skillName: string,
  rawOverrides: string[],
  rawTools: string[] = [],
): string | null {
  const [overrides, optionalOrder] = parseInterfaceOverrides(rawOverrides);
  if (overrides === null || optionalOrder === null) {
    return null;
  }

  const displayName = overrides["display_name"] || formatDisplayName(skillName);
  const shortDescription = overrides["short_description"] || generateShortDescription(displayName);

  if (displayName.trim() === "") {
    console.log("[ERROR] display_name cannot be empty.");
    return null;
  }

  if (!(shortDescription.length >= 25 && shortDescription.length <= 64)) {
    console.log(`[ERROR] short_description must be 25-64 characters (got ${shortDescription.length}).`);
    return null;
  }

  const defaultPrompt = overrides["default_prompt"] || `Use $${skillName} to help with ${displayName}.`;
  if (!defaultPrompt.includes(`$${skillName}`)) {
    console.log(`[ERROR] default_prompt must mention $${skillName}.`);
    return null;
  }

  const interfaceLines = [
    "interface:",
    `  display_name: ${yamlQuote(displayName)}`,
    `  short_description: ${yamlQuote(shortDescription)}`,
    `  default_prompt: ${yamlQuote(defaultPrompt)}`,
  ];

  for (const key of optionalOrder) {
    if (key === "default_prompt") continue;
    const value = overrides[key];
    if (value !== undefined) {
      interfaceLines.push(`  ${key}: ${yamlQuote(value)}`);
    }
  }

  const tools = parseMcpTools(rawTools);
  if (tools === null) {
    return null;
  }

  const agentsDir = join(skillDir, "agents");
  const outputPath = join(agentsDir, "openai.yaml");
  let finalTools: Array<Record<string, unknown>> = tools;
  if (finalTools.length === 0) {
    const existing = readExistingDependencies(outputPath);
    if (existing && existing.length > 0) {
      finalTools = existing; // regeneration must not silently drop declared deps
    }
  }
  if (finalTools.length > 0) {
    interfaceLines.push(...dependencyLines(finalTools));
  }

  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(outputPath, interfaceLines.join("\n") + "\n", "utf-8");
  console.log(`[OK] Wrote ${outputPath}`);
  return outputPath;
}

const PROG = "generate_openai_yaml.ts";
const USAGE_LINE = `usage: ${PROG} [-h] [--name NAME] [--interface INTERFACE] [--mcp-tool MCP_TOOL] skill_dir`;
const HELP_TEXT = `${USAGE_LINE}

Generate agents/openai.yaml (Codex UI metadata) for a skill directory.

positional arguments:
  skill_dir             Path to the skill directory

options:
  -h, --help            show this help message and exit
  --name NAME           Skill name override (defaults to SKILL.md frontmatter)
  --interface INTERFACE
                        Interface override in key=value format (repeatable)
  --mcp-tool MCP_TOOL   MCP dependency as value=...,transport=...,url=...,description=...
                        (repeatable)
`;

const VALUE_FLAGS = new Set(["--name", "--interface", "--mcp-tool"]);

/** Port of `main`. `argv` excludes the bun executable and script path. CLI
 * parsing intentionally simplifies away from argparse in one documented way
 * (see the repo's TS-port constraints): a token starting with `-` is never
 * silently consumed as an option's value, even where argparse would accept
 * it as a negative-number-shaped value (irrelevant here — none of this
 * script's flags take numbers) -- it always triggers the same "expected one
 * argument" error argparse gives for a genuinely missing value. */
export async function main(argv: string[]): Promise<number> {
  let name: string | undefined;
  const interfaceOverrides: string[] = [];
  const mcpTools: string[] = [];
  let skillDirArg: string | undefined;
  const extras: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      console.log(HELP_TEXT);
      return 0;
    }
    if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        console.error(USAGE_LINE);
        console.error(`${PROG}: error: argument ${arg}: expected one argument`);
        return 2;
      }
      if (arg === "--name") name = next;
      else if (arg === "--interface") interfaceOverrides.push(next);
      else mcpTools.push(next);
      i++;
      continue;
    }
    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eqIdx > 0 && VALUE_FLAGS.has(arg.slice(0, eqIdx))) {
      const flag = arg.slice(0, eqIdx);
      const value = arg.slice(eqIdx + 1);
      if (flag === "--name") name = value;
      else if (flag === "--interface") interfaceOverrides.push(value);
      else mcpTools.push(value);
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      extras.push(arg);
      continue;
    }
    if (skillDirArg === undefined) {
      skillDirArg = arg;
    } else {
      extras.push(arg);
    }
  }

  if (skillDirArg === undefined) {
    console.error(USAGE_LINE);
    console.error(`${PROG}: error: the following arguments are required: skill_dir`);
    return 2;
  }
  if (extras.length > 0) {
    console.error(USAGE_LINE);
    console.error(`${PROG}: error: unrecognized arguments: ${extras.join(" ")}`);
    return 2;
  }

  const skillDir = existsSync(skillDirArg) ? realpathSync(skillDirArg) : resolvePathLoose(skillDirArg);
  if (!existsSync(skillDir)) {
    console.log(`[ERROR] Skill directory not found: ${skillDir}`);
    return 1;
  }
  if (!statSync(skillDir).isDirectory()) {
    console.log(`[ERROR] Path is not a directory: ${skillDir}`);
    return 1;
  }

  const skillName = name || readFrontmatterName(skillDir);
  if (!skillName) {
    return 1;
  }

  const result = writeOpenaiYaml(skillDir, skillName, interfaceOverrides, mcpTools);
  return result ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
