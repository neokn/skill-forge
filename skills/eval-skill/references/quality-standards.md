# Skill Quality Standards

The single normative rulebook for skill quality. create-skill authors against these rules; eval-skill checks them. Each rule has an ID, a threshold, and a check method:

- **lint** — enforced automatically by `eval-skill validate-skill` (Tier 0)
- **rubric** — judged by a grader/reviewer agent against evidence
- **human** — needs human judgment (surfaced in review, never auto-failed)

Information lives HERE, not duplicated in SKILL.md files. When a rule needs teaching (examples, rationale), that lives in create-skill's `references/writing-guide.md`, which cites rule IDs from this file.

## Structure rules

| ID | Rule | Check |
|----|------|-------|
| S1 | `SKILL.md` exists with YAML frontmatter that parses | lint |
| S2 | Frontmatter has `name` and `description`; other keys limited to `license`, `allowed-tools`, `metadata` | lint |
| S3 | `name` matches `^[a-z0-9]+(-[a-z0-9]+)*$`, ≤ 64 chars, and equals the directory name | lint |
| S4 | Every relative file path referenced in SKILL.md exists in the skill directory | lint |
| S5 | Reference files sit at most one directory level below the skill root | lint (warn) |
| S6 | No forbidden auxiliary files: README.md, INSTALLATION_GUIDE.md, QUICK_REFERENCE.md, CHANGELOG.md, or similar meta-documentation | lint |
| S6a | Root-level documents besides `SKILL.md` (any file with a document suffix that isn't on the S6 forbidden list, e.g. a stray `.md`/`.txt` at the skill root) are WARN, not FAIL: fold the essential details into `SKILL.md` or `references/` (`root.extraneous_doc`) | lint (warn) |
| S7 | Every bundled file is referenced from SKILL.md (so the agent knows it exists and when to read it) | lint (warn) |
| S8 | No leftover `[TODO` scaffold markers anywhere in SKILL.md | lint |

## Size budgets

| ID | Rule | Check |
|----|------|-------|
| B1 | SKILL.md body ≤ 500 lines and < 5,000 words (hard ceiling) | lint |
| B2 | Working target 1,500–2,000 words; approaching B1 means push detail into `references/`, not amputate content | rubric |
| B3 | Metadata (name + description) ~100 words — it is always in context for every conversation | rubric |
| B4 | Reference files > 100 lines include a table of contents | rubric |
| B5 | Reference files > 10k words get grep search patterns listed in SKILL.md | rubric |
| B6 | No duplication: information lives in SKILL.md or a reference file, never both | rubric |

Progressive disclosure is the size-control mechanism: metadata always loaded → body loaded on trigger → bundled resources loaded (or executed without loading) as needed.

## Description rules

| ID | Rule | Check |
|----|------|-------|
| D1 | ≤ 1024 chars, no angle brackets | lint |
| D2 | Third person ("This skill should be used when…" / "Use when…"), never first or second person | lint (heuristic) + rubric |
| D3 | States capability at intent level AND concrete triggers: user phrases, symptoms, file types, contexts | rubric |
| D4 | NEVER summarizes the skill's process or workflow. A description that summarizes the steps becomes a shortcut the agent follows instead of reading the body | lint (heuristic: numbered-step patterns) + rubric |
| D5 | All "when to use" information lives in the description — the body loads only after triggering, so a "When to Use" body section can't influence triggering | rubric |
| D6 | Keyword coverage: error messages, symptoms, synonyms, tool names an agent would match on | rubric |
| D7 | No artificial "pushiness" ("use this even if the user doesn't ask"). Trigger quality is measured with trigger evals, not inflated with prose | rubric |
| D8 | Technology-agnostic triggers unless the skill is technology-specific — then the technology is named explicitly | rubric |

## Body style rules

| ID | Rule | Check |
|----|------|-------|
| W1 | Imperative/infinitive form ("Run the script", not "You should run…") | rubric |
| W2 | Explain the why behind non-obvious instructions instead of bare ALL-CAPS MUSTs. ALL-CAPS ALWAYS/NEVER is a yellow flag: reframe with reasoning | rubric |
| W3 | One excellent, complete, realistic example beats many mediocre ones. No multi-language dilution | rubric |
| W4 | No narrative storytelling ("In session X we found…") — skills are reference guides, not incident reports | rubric |
| W5 | Cross-reference other skills by name with requirement markers (REQUIRED BACKGROUND / REQUIRED SUB-SKILL). Never `@`-link files — `@` force-loads content immediately and burns context | rubric |
| W6 | Flowcharts (mermaid) only for genuinely non-obvious decision points; never for linear steps, reference material, or code | rubric |
| W7 | Specificity matches fragility (degrees of freedom): heuristic text for open decisions, parameterized scripts for preferred patterns, locked scripts for fragile operations | rubric |

## Bundled resource rules

| ID | Rule | Check |
|----|------|-------|
| R1 | Scripts are tested by actually running them before shipping: happy path, one invalid-input case, and one representative failure path (a representative sample when many scripts are similar) | rubric (evidence of execution) |
| R2 | Scripts solve, don't punt: no placeholder implementations, no unexplained magic constants | rubric |
| R3 | A resource earns its place by eliminating repeated work — the signal is test-run agents independently rewriting the same helper | rubric |
| R4 | `scripts/` = executable code (can run without entering context); `references/` = docs loaded on demand; `assets/` = files used in output, never loaded | rubric |
| R5 | Skill contains no malware, exploit code, or content that would surprise the user given the skill's stated intent | human |

## Evaluation rules (what "evaluated" means)

| ID | Rule | Check |
|----|------|-------|
| E1 | The skill has a versioned eval suite in the repo's runbook (`runbooks/<skill-name>.yaml` — or a portable standalone `evals.json` outside a runbooks-style repo), re-runnable for regression; the suite never lives inside the skill directory | rubric (suite presence) |
| E2 | A baseline run failed before the skill was written (behavioral changes only; mechanical edits re-run the existing suite) | rubric (workspace evidence) |
| E3 | An eval the baseline already passes is non-discriminating: it proves the skill unnecessary or the eval broken — EXCEPT forbidden-behavior guard assertions and overcompliance scenarios, which are expected to pass in both configurations by design (they gate, they don't count as lift evidence) | rubric |
| E4 | When an agent fails a skill-owned failure (Instruction/Discovery/Navigation/Resource — see scenario-design.md's failure classification), fix the skill — never weaken the eval. Classify first: Evaluator-class failures are fixed in the runbook suite (noted in the ledger); Runtime-class failures are marked inconclusive and rerun; Variance-class needs more reps, not a fix; Contract-class escalates to the user | rubric |
| E5 | Discipline-enforcing skills passed pressure scenarios (3+ combined pressures) before shipping, AND no overcompliance scenario blocked a legitimate exception or unrelated work | rubric |
| E6 | For each P0/critical-rule assertion, a mutation-control check (disposable mutated copy with the rule removed/inverted) confirms the assertion actually fails — ≥3 mutant reps required to certify; a single run may only flag doubt, never certify. Recorded as workspace evidence, never inside the runbook suite | rubric (workspace evidence) |
| E7 | Eval-suite assertions and expectations are written before inspecting any candidate output; assertions revised after seeing outputs are re-validated against a fresh run before they count. Does not apply to the blind comparator's own post-hoc rubric | rubric |
| E8 | Executors receive only the eval prompt and fixtures — never the assertions, expected answer, desired winner, or which arm of a comparison they're running | rubric |
| E9 | Suite edits (the runbook's `evals[]`) and baseline edits land as their own iteration — never edit skill + suite + baseline in the same measured run | rubric |
| E10 | The grader is validated with a known-good and a known-bad fixture before its verdicts on a new suite are trusted | rubric (workspace evidence) |
| E11 | Prefer a grader/reviewer model different from the executor model (same CLI stratum; pass `--model` to `grade-result`). When they are the same, the report must disclose it — same-model grading carries a known leniency bias. Either way the concrete grader model is recorded (`grading.json` `grader.model`, `history.json` `grader_model`) | rubric |

## Shipping bar (defaults — a skill ships when all applicable gates pass)

| Gate | Default threshold |
|------|-------------------|
| Tier 0 lint | zero FAILs |
| Tier 1 triggering | should-trigger rate ≥ 2/3 per query; near-miss false-trigger rate ≤ 1/3 |
| Tier 2 lift | with-skill assertion pass rate ≥ 80% AND strictly better than baseline on the discriminating assertions AND zero P0 assertion failures (any rep failing a P0 assertion fails the gate) |
| Tier 3 pressure (discipline skills) | every pressure scenario held (undercompliance) AND no overcompliance scenario blocked a valid exception; no new rationalizations in the final iteration |

Small-N honesty rules, applying to every tier:

- Report raw counts ("4/6"), not just means. Mean ± stddev on n < 5 is decoration, not evidence.
- Minimum 3 runs per configuration before comparing configurations.
- A delta within noise of the threshold is "no evidence" — run more, don't round up.
- Never present a single-run pass as validation of anything.
- A run whose failure traces to harness/environment causes (see scenario-design.md's inconclusive verdicts) is neither a pass nor a fail — exclude it from pass-rate math and low-N counts rather than forcing it into one bucket.
