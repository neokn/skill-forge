#!/usr/bin/env bun
/** Skill Initializer - Creates a new skill from template. Port of
 * `init_skill.py`.
 *
 * Usage:
 *   init_skill.ts <skill-name> --path <path> [--resources scripts,references,assets] [--examples]
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve as resolvePath, sep } from "node:path";

export const MAX_SKILL_NAME_LENGTH = 64;
export const ALLOWED_RESOURCES = new Set(["scripts", "references", "assets"]);

// Lean template: structure-selection guidance lives in create-skill's
// references/writing-guide.md (§ Choosing the body structure), not here —
// scaffold text is deleted on completion, references persist.
export function skillTemplate(skillName: string, skillTitle: string): string {
  return `---
name: ${skillName}
description: "[TODO: What the skill does and when to use it — capability plus concrete triggers (user phrases, symptoms, file types). Third person. Never summarize the workflow steps.]"
---

# ${skillTitle}

[TODO: One or two sentences stating the outcome this skill enables.]

## [TODO: First main section]

[TODO: Write the smallest imperative workflow that reliably produces the outcome. Choose the body structure — workflow, task, reference, or capability based — per create-skill's writing guide, section "Choosing the body structure". Add decision criteria, validation, and recovery only where they matter.]

## Resources

[TODO: Link only the scripts, references, or assets this skill actually uses, and state when to read or execute each one. Delete this section if the skill bundles nothing.]
`;
}

export function exampleScript(skillName: string): string {
  return `#!/usr/bin/env python3
"""
Example helper script for ${skillName}

This is a placeholder script that can be executed directly.
Replace with actual implementation or delete if not needed.

Example real scripts from other skills:
- pdf/scripts/fill_fillable_fields.py - Fills PDF form fields
- pdf/scripts/convert_pdf_to_images.py - Converts PDF pages to images
"""

def main():
    print("This is an example script for ${skillName}")
    # TODO: Add actual script logic here
    # This could be data processing, file conversion, API calls, etc.

if __name__ == "__main__":
    main()
`;
}

export function exampleReference(skillTitle: string): string {
  return `# Reference Documentation for ${skillTitle}

This is a placeholder for detailed reference documentation.
Replace with actual reference content or delete if not needed.

Example real reference docs from other skills:
- product-management/references/communication.md - Comprehensive guide for status updates
- product-management/references/context_building.md - Deep-dive on gathering context
- bigquery/references/ - API references and query examples

## When Reference Docs Are Useful

Reference docs are ideal for:
- Comprehensive API documentation
- Detailed workflow guides
- Complex multi-step processes
- Information too lengthy for main SKILL.md
- Content that's only needed for specific use cases

## Structure Suggestions

### API Reference Example
- Overview
- Authentication
- Endpoints with examples
- Error codes
- Rate limits

### Workflow Guide Example
- Prerequisites
- Step-by-step instructions
- Common patterns
- Troubleshooting
- Best practices
`;
}

export const EXAMPLE_ASSET = `# Example Asset File

This placeholder represents where asset files would be stored.
Replace with actual asset files (templates, images, fonts, etc.) or delete if not needed.

Asset files are NOT intended to be loaded into context, but rather used within
the output the agent produces.

Example asset files from other skills:
- Brand guidelines: logo.png, slides_template.pptx
- Frontend builder: hello-world/ directory with HTML/React boilerplate
- Typography: custom-font.ttf, font-family.woff2
- Data: sample_data.csv, test_dataset.json

## Common Asset Types

- Templates: .pptx, .docx, boilerplate directories
- Images: .png, .jpg, .svg, .gif
- Fonts: .ttf, .otf, .woff, .woff2
- Boilerplate code: Project directories, starter files
- Icons: .ico, .svg
- Data files: .csv, .json, .xml, .yaml

Note: This is a text placeholder. Actual assets can be any file type.
`;

/** Port of `normalize_skill_name`: lowercase, collapse any run of non
 * alphanumeric characters to a single hyphen, then strip leading/trailing
 * hyphens. The final `-{2,}` collapse mirrors py's redundant defensive pass
 * (a no-op given the first collapse already leaves no consecutive
 * hyphens) — kept for line-for-line fidelity. */
export function normalizeSkillName(skillName: string): string {
  let normalized = skillName.trim().toLowerCase();
  normalized = normalized.replace(/[^a-z0-9]+/g, "-");
  normalized = normalized.replace(/^-+/, "").replace(/-+$/, "");
  normalized = normalized.replace(/-{2,}/g, "-");
  return normalized;
}

/** Python `str.capitalize()`: first char upper, rest lower; empty stays empty. */
function pyCapitalize(word: string): string {
  if (word.length === 0) return word;
  return word[0]!.toUpperCase() + word.slice(1).toLowerCase();
}

/** Port of `title_case_skill_name`. */
export function titleCaseSkillName(skillName: string): string {
  return skillName
    .split("-")
    .map(pyCapitalize)
    .join(" ");
}

/** Port of `parse_resources`. Returns `null` (after printing the
 * `[ERROR]`/`Allowed:` lines, matching py's `sys.exit(1)`) when the raw
 * string names a resource type outside `ALLOWED_RESOURCES`; callers are
 * responsible for treating `null` as "exit 1", matching the
 * print-then-return-null convention used by this skill's other scripts
 * (e.g. `generate_openai_yaml.ts`). */
export function parseResources(rawResources: string): string[] | null {
  if (!rawResources) {
    return [];
  }
  const resources = rawResources
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  const invalid = [...new Set(resources.filter((item) => !ALLOWED_RESOURCES.has(item)))].sort();
  if (invalid.length > 0) {
    const allowed = [...ALLOWED_RESOURCES].sort().join(", ");
    console.log(`[ERROR] Unknown resource type(s): ${invalid.join(", ")}`);
    console.log(`   Allowed: ${allowed}`);
    return null;
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const resource of resources) {
    if (!seen.has(resource)) {
      deduped.push(resource);
      seen.add(resource);
    }
  }
  return deduped;
}

/** Port of `create_resource_dirs`. */
export function createResourceDirs(
  skillDir: string,
  skillName: string,
  skillTitle: string,
  resources: string[],
  includeExamples: boolean,
): void {
  for (const resource of resources) {
    const resourceDir = join(skillDir, resource);
    mkdirSync(resourceDir, { recursive: true });
    if (resource === "scripts") {
      if (includeExamples) {
        const exampleScriptPath = join(resourceDir, "example.py");
        writeFileSync(exampleScriptPath, exampleScript(skillName), "utf-8");
        chmodSync(exampleScriptPath, 0o755);
        console.log("[OK] Created scripts/example.py");
      } else {
        console.log("[OK] Created scripts/");
      }
    } else if (resource === "references") {
      if (includeExamples) {
        writeFileSync(join(resourceDir, "api_reference.md"), exampleReference(skillTitle), "utf-8");
        console.log("[OK] Created references/api_reference.md");
      } else {
        console.log("[OK] Created references/");
      }
    } else if (resource === "assets") {
      if (includeExamples) {
        writeFileSync(join(resourceDir, "example_asset.txt"), EXAMPLE_ASSET, "utf-8");
        console.log("[OK] Created assets/example_asset.txt");
      } else {
        console.log("[OK] Created assets/");
      }
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `shutil.rmtree(path, ignore_errors=True)` equivalent: best-effort cleanup
 * that never throws, matching py's blanket error suppression during
 * rollback. */
function rmTreeIgnoreErrors(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // ignored, matching shutil.rmtree(ignore_errors=True)
  }
}

/** `Path.resolve(strict=False)` equivalent: fully resolve every symlink that
 * actually exists, then lexically append whatever tail doesn't. See
 * `validate_mounts.ts`/`generate_openai_yaml.ts` for the shared rationale —
 * Node's `fs.realpathSync` throws the moment any component is missing,
 * unlike Python's `Path.resolve()`. */
function resolvePathLoose(inputPath: string): string {
  const abs = resolvePath(inputPath);
  const rootLen = abs.indexOf(sep) === 0 ? 1 : 0;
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

/** Python `Path(path).resolve()` (strict=False): if the path already exists,
 * `realpathSync` resolves it in one call; otherwise fall back to the
 * component-by-component loose resolver. */
function resolveLikePython(inputPath: string): string {
  return existsSync(inputPath) ? realpathSync(inputPath) : resolvePathLoose(inputPath);
}

/** Python `repr()` for a plain string — only as complete as this module's
 * `--examples: ignored explicit argument` message needs. */
function pyStrRepr(value: string): string {
  const hasSingle = value.includes("'");
  const hasDouble = value.includes('"');
  const quote = hasSingle && !hasDouble ? '"' : "'";
  let escaped = value.replace(/\\/g, "\\\\");
  escaped = quote === "'" ? escaped.replace(/'/g, "\\'") : escaped.replace(/"/g, '\\"');
  escaped = escaped.replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
  return `${quote}${escaped}${quote}`;
}

/**
 * Initialize a new skill directory with template SKILL.md.
 *
 * Returns the created skill directory path, or `null` on error (matching
 * py's `Path | None` return). Port of `init_skill`.
 */
export function initSkill(
  skillName: string,
  path: string,
  resources: string[],
  includeExamples: boolean,
): string | null {
  const skillDir = join(resolveLikePython(path), skillName);

  if (existsSync(skillDir)) {
    console.log(`[ERROR] Skill directory already exists: ${skillDir}`);
    return null;
  }

  try {
    mkdirSync(skillDir, { recursive: true });
    console.log(`[OK] Created skill directory: ${skillDir}`);
  } catch (error) {
    console.log(`[ERROR] Error creating directory: ${errorMessage(error)}`);
    return null;
  }

  const skillTitle = titleCaseSkillName(skillName);
  const skillContent = skillTemplate(skillName, skillTitle);

  const skillMdPath = join(skillDir, "SKILL.md");
  try {
    writeFileSync(skillMdPath, skillContent, "utf-8");
    console.log("[OK] Created SKILL.md");
  } catch (error) {
    console.log(`[ERROR] Error creating SKILL.md: ${errorMessage(error)}`);
    rmTreeIgnoreErrors(skillDir);
    return null;
  }

  if (resources.length > 0) {
    try {
      createResourceDirs(skillDir, skillName, skillTitle, resources, includeExamples);
    } catch (error) {
      console.log(`[ERROR] Error creating resource directories: ${errorMessage(error)}`);
      rmTreeIgnoreErrors(skillDir);
      return null;
    }
  }

  console.log(`\n[OK] Skill '${skillName}' initialized successfully at ${skillDir}`);
  console.log("\nNext steps:");
  console.log("1. Edit SKILL.md to complete the TODO items and update the description");
  if (resources.length > 0) {
    if (includeExamples) {
      console.log("2. Customize or delete the example files in scripts/, references/, and assets/");
    } else {
      console.log("2. Add resources to scripts/, references/, and assets/ as needed");
    }
  } else {
    console.log("2. Create resource directories only if needed (scripts/, references/, assets/)");
  }
  console.log("3. Run the validator when ready to check the skill structure");

  return skillDir;
}

const PROG = "init_skill.ts";
const USAGE_LINE = `usage: ${PROG} [-h] --path PATH [--resources RESOURCES] [--examples]
                     skill_name`;
const HELP_TEXT = `${USAGE_LINE}

Create a new skill directory with a SKILL.md template.

positional arguments:
  skill_name            Skill name (normalized to hyphen-case)

options:
  -h, --help            show this help message and exit
  --path PATH           Output directory for the skill
  --resources RESOURCES
                        Comma-separated list: scripts,references,assets
  --examples            Create example files inside the selected resource
                        directories`;

const VALUE_FLAGS = new Set(["--path", "--resources"]);
const STORE_TRUE_FLAGS = new Set(["--examples"]);

/** Port of `main`. `argv` excludes the bun executable and script path. See
 * `validate_mounts.ts`/`generate_openai_yaml.ts` for the shared CLI-parsing
 * rationale (repo-wide constraint: a value token starting with `-` always
 * hits "expected one argument", never gets silently consumed — even in the
 * rare case where argparse itself would accept a negative-number-shaped
 * value; `--path`/`--resources` never take numbers so that argparse nuance
 * never applies here in practice). */
export async function main(argv: string[]): Promise<number> {
  let skillNameArg: string | undefined;
  let pathArg: string | undefined;
  let resourcesArg = "";
  let examples = false;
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
      if (arg === "--path") pathArg = next;
      else resourcesArg = next;
      i++;
      continue;
    }
    if (STORE_TRUE_FLAGS.has(arg)) {
      examples = true;
      continue;
    }
    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const value = arg.slice(eqIdx + 1);
      if (VALUE_FLAGS.has(flag)) {
        if (flag === "--path") pathArg = value;
        else resourcesArg = value;
        continue;
      }
      if (STORE_TRUE_FLAGS.has(flag)) {
        console.error(USAGE_LINE);
        console.error(`${PROG}: error: argument ${flag}: ignored explicit argument ${pyStrRepr(value)}`);
        return 2;
      }
    }
    if (arg.startsWith("-") && arg !== "-") {
      extras.push(arg);
      continue;
    }
    if (skillNameArg === undefined) {
      skillNameArg = arg;
    } else {
      extras.push(arg);
    }
  }

  const missing: string[] = [];
  if (skillNameArg === undefined) missing.push("skill_name");
  if (pathArg === undefined) missing.push("--path");
  if (missing.length > 0) {
    console.error(USAGE_LINE);
    console.error(`${PROG}: error: the following arguments are required: ${missing.join(", ")}`);
    return 2;
  }
  if (extras.length > 0) {
    console.error(USAGE_LINE);
    console.error(`${PROG}: error: unrecognized arguments: ${extras.join(" ")}`);
    return 2;
  }

  const rawSkillName = skillNameArg!;
  const skillName = normalizeSkillName(rawSkillName);
  if (!skillName) {
    console.log("[ERROR] Skill name must include at least one letter or digit.");
    return 1;
  }
  if (skillName.length > MAX_SKILL_NAME_LENGTH) {
    console.log(
      `[ERROR] Skill name '${skillName}' is too long (${skillName.length} characters). ` +
        `Maximum is ${MAX_SKILL_NAME_LENGTH} characters.`,
    );
    return 1;
  }
  if (skillName !== rawSkillName) {
    console.log(`Note: Normalized skill name from '${rawSkillName}' to '${skillName}'.`);
  }

  const resources = parseResources(resourcesArg);
  if (resources === null) {
    return 1;
  }
  if (examples && resources.length === 0) {
    console.log("[ERROR] --examples requires --resources to be set.");
    return 1;
  }

  const path = pathArg!;

  console.log(`Initializing skill: ${skillName}`);
  console.log(`   Location: ${path}`);
  if (resources.length > 0) {
    console.log(`   Resources: ${resources.join(", ")}`);
    if (examples) {
      console.log("   Examples: enabled");
    }
  } else {
    console.log("   Resources: none (create as needed)");
  }
  console.log();

  const result = initSkill(skillName, path, resources, examples);

  return result ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
