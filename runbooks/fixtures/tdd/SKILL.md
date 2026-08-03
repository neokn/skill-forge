---
name: tdd
description: |
  This skill should be used when the user asks to write tests, practice TDD,
  add test coverage, or work with untested code. It operates in two modes:
  TDD mode for test-first development of new features, and Retrofit mode for
  adding tests to existing code. Trigger phrases include "TDD", "test-driven",
  "write tests", "add tests", "test coverage", "red-green-refactor", "test first",
  "characterization test", "legacy code needs tests", "no tests", "untested code",
  "supplement tests", "補測試", or when the code-review-standards or
  refactoring-techniques skills identify missing test coverage. Also trigger when the user describes scenarios like
  "this code has no tests", "I need to refactor but there are no tests",
  "how should I test this", or "write unit tests for this function".
---

# TDD Skill

This skill integrates Kent Beck's TDD rhythm, Martin Fowler's Test Pyramid and Self-Testing Code, and Uncle Bob's Three Laws and Clean Code discipline into a unified testing workflow.

## When to use this skill
- Writing new code test-first (**TDD mode**) — "TDD", "test-driven", "test first", "red-green-refactor", "implement X test-first".
- Adding tests to existing or legacy code (**Retrofit mode**) — "add tests", "test coverage", "characterization test", "this code has no tests", "補測試".
- About to refactor untested code — Retrofit first for the safety net, then refactor.
- When the `code-review-standards` or `refactoring-techniques` skills identify missing test coverage on existing code.

---

## Micro-Cycle Contract — 2 commits per task

**This is the headline contract of TDD mode.** Every task (one scenario from the test list) produces exactly **two** commits, in this order:

| # | Phase | What is committed | Build | Tests |
|---|-------|--------------------|-------|-------|
| 1 | 🔴 **Red** | One failing test + the minimal production scaffolding that **declares the interface** (`throw new NotImplementedException()` or language equivalent) | ✅ pass | ❌ fail **at an assertion**, for the right reason |
| 2 | 🟢🔵 **Green + Refactor** | The minimum production code to pass, **with any `code-review-standards`-driven refactoring folded into the same commit** | ✅ pass | ✅ pass |

**Commit message templates:**

```
test: <scenario in user-manual language>
feat: <what the production code now does>   # refactoring, if any, listed in the commit body
```

**Green, review, and refactor all happen in the working tree between the two commits — you commit only twice.** When `code-review-standards` finds no actionable smell, commit 2 is simply the clean green implementation (still a single `feat:` commit). The refactoring is never a separate commit.

**Why two commits, not three:** the goal is **minimal review and delivery volume**. The reviewer reads commit 1 (the failing test = the *interface/contract*, the "what") and commit 2 (the implementation = the "how"). Folding Green+Refactor keeps every task to two reviewable commits and keeps `git log --oneline` to clean `test:`/`feat:` pairs.

### The contract under pressure — rationalizations, pre-answered

**Violating the letter of the contract is violating its spirit.** Every excuse
below reduces to the same act — production code without a genuinely-red test
first:

| Excuse | Reality |
|---|---|
| "Too simple to test" | Simple code breaks too, and the test costs 30 seconds. Whether a candidate deserves a test is `test-design`'s worth-it call — never this excuse's. |
| "I'll write the tests after — same coverage" | Tests written after pass immediately, which proves nothing. Tests-first ask *what SHOULD this do*; tests-after ask *what DOES this do* — and inherit your implementation's blind spots. |
| "I already manually tested it" | Ad-hoc, unrecorded, not re-runnable. Not evidence (see `verification-before-completion`). |
| "Deleting X hours of work is wasteful" | Sunk cost. The waste is keeping code you can't trust — delete it and re-drive it test-first. |
| "I'll keep it as reference while writing the test first" | You'll adapt it — that's testing after, with extra steps. Delete means delete. |
| "Being pragmatic, not dogmatic" / "just this once" | The rationalization itself is the red flag. Pragmatic = not debugging unverified code in production. |

**Red flags — stop and restart the micro-cycle:**
- Production code exists and no test failed at an assertion first
- The new test passed on its first run — either it pins existing behaviour (fix
  the test) or an earlier cycle already generalised the code (record the
  **scenario drop honestly**; never fake a Red)
- You can't explain *why* the Red failed at that exact assertion
- A standalone `refactor:` commit is about to be created (fold it into `feat:`)
- You're arguing "spirit not letter"

### Hand-off chain inside one micro-cycle

```
[ requirement / story ]
        │
        ▼  (optional, if the story spans multiple shippable increments)
   user-story-splitting ──▶ smaller vertical stories
        │
        ▼
       bdd  ──▶ ordered scenario/task list (Beck's "test list")
        │
        ▼  pick exactly one scenario
       tdd  ──▶ 🔴 commit 1 `test:`   (build passes, test fails by assertion — interface declared)
        │
        ▼  write minimum code (working tree, not committed)
       tdd  ──▶ 🟢 green              (all tests pass)
        │
        ▼  hand the green working-tree diff to review
   code-review-standards ──▶ SMELLS list   (machine-actionable, scoped to the diff)
        │
        ▼  if smells list is non-empty (working tree, not committed)
   refactoring-techniques ──▶ apply techniques   (may consult design-patterns)
        │
        ▼
       tdd  ──▶ 🟢🔵 commit 2 `feat:`  (green + refactor folded into ONE commit)
        │
        ▼
  repeat for next scenario, or stop when the list is empty
```

See `references/tdd-cycle.md` for the detailed Micro-Cycle steps, three Green strategies, and the Transformation Priority Premise.

---

## Mode Detection

Determine which mode to use based on the user's intent:

| Signal | Mode | Rationale |
|--------|------|-----------|
| "Write a new feature", "implement X", "TDD", "test-first" | **TDD** | New code — tests drive the design |
| "Add tests", "cover this code", "no tests exist", "legacy", "補測試" | **Retrofit** | Existing code — tests protect current behavior |
| "Refactor this but it has no tests" | **Retrofit first**, then refactor | Must have safety net before changing structure |

If unclear, ask the user: *"Is this new functionality to be written test-first, or existing code that needs test coverage?"*

---

## TDD Mode — Test-First Development

Use when writing new code. Tests drive the design and verify behavior simultaneously.

### Workflow (7 Steps)

**Step 1: Produce the scenario list (delegate to bdd)**

Invoke the **bdd** skill in "Decomposition for TDD" mode to turn the requirement into an ordered scenario list. The list is Kent Beck's "test list" and is the only input this skill needs from upstream. Do not write production code in this step.

**Step 2: Place each scenario in the test layering (double-loop)**

This kit uses a **double-loop** model: the bdd-decomposed scenario list from Step 1 is the **inner-loop unit test list** that drives the Application Core through Red→Green→Refactor, while the story's **Gherkin acceptance criteria are the outer-loop goal** ("done" = they pass — never invented at coding time), plus a few sparse E2E journeys. The authoritative test-layering decision table — the unit vs Gherkin-integration routing rules and the adapter carve-out — lives in the `bdd` skill → "Test layering (where BDD sits)"; `references/test-structure.md` covers the unit↔integration boundary tied to ports & adapters.

**Step 3: Run one Micro-Cycle per task (2 commits)**

For each scenario, in the order produced by bdd, execute one micro-cycle. Strict rules:

- **Design the case before you write it (`test-design`).** Apply the worth-it filter (a *decision* the code makes — rule/calculation/boundary/state/error — never a getter/setter/DTO/constant) and pick the specific case (EP/BVA/decision-table/state) this cycle pins. Skip the candidate entirely if it only tests storage.
- **Pick exactly one scenario.** Do not start the next task until the current one's two commits exist.
- **Each commit must be reviewable on its own.** `git show HEAD` after the `test:` commit must show a meaningful failing test plus the minimum scaffolding that declares the interface and compiles.
- **Hand off, do not duplicate.** After Green (in the working tree, before committing), invoke the **code-review-standards** skill in Micro-Cycle Mode on the green diff. Feed its smells list to the **refactoring-techniques** skill in Micro-Cycle Mode, applying the refactoring in the working tree. Then make the single `feat:` commit (green + refactor folded). If `code-review-standards` returns `SMELLS: (none)`, the `feat:` commit is just the clean green code — there is never a separate `refactor:` commit.

Consult `references/tdd-cycle.md` for the detailed Micro-Cycle steps, three Green strategies (Fake It, Triangulation, Obvious Implementation), and the Transformation Priority Premise.

Obey Uncle Bob's Three Laws at all times:
1. No production code without a failing test
2. Write only enough test to fail
3. Write only enough production code to pass

**Step 4: Write well-structured tests (AAA)**

Every test follows Arrange-Act-Assert. One behavior per test. Descriptive naming. Consult `references/test-structure.md` for conventions.

**Step 5: Wire the integration / acceptance tests (Gherkin, from the story)**

The **outer loop**: take the story's **acceptance criteria** (Given/When/Then, authored by `story-writer`) and run them as **Gherkin integration / acceptance tests** against the wired system (real or near-real driven adapters). Do **not** invent acceptance scenarios here — they come from the story. Add **minimal E2E** tests only for critical user journeys. The acceptance Gherkin passing is the definition of "the story is done".

**Step 6: Clean up code and tests**

Apply Clean Code discipline to both production and test code:
- Test names read like requirement statements
- Extract repeated Arrange into helpers or builders
- TDD naturally produces decoupled, mockable designs — verify this happened

**Step 7: Verify Self-Testing Code**

Run the full test suite locally with a single command. All green. CI must also pass before merge. If functionality changed but no test changed, something is missing.

Before completing, verify all items in `references/checklist.md` (TDD Mode section).

---

## Retrofit Mode — Adding Tests to Existing Code

Use when working with code that has no tests or insufficient coverage. The goal is to understand and protect existing behavior before making any changes.

### Workflow (5 Steps)

Consult `references/retrofit-workflow.md` for the complete guide.

**Step 1: Inventory — Identify highest-risk untested areas**

Scan the codebase for code with no tests. Prioritize by:
- Change frequency (files modified most often need tests most urgently)
- Business criticality (revenue paths, auth, data integrity)
- Upcoming planned changes (code about to be refactored or extended)

**Step 2: Characterization Tests — Record existing behavior**

Write tests that document what the code *actually does*, not what it *should do*. These tests capture current behavior as a safety net:
1. Call the code with known inputs
2. Observe actual outputs
3. Write assertions matching observed behavior
4. If behavior seems wrong, annotate (do not fix yet — that comes after tests exist)

Apply **test-design**'s worth-it filter here too: characterize the **decisions** the legacy code makes (branches, calculations, state, error paths) — do **not** spend the safety net on getters/setters/DTO round-trips, which only a rename could break. A characterization suite of trivial tests gives false confidence to refactor.

**Step 3: Legacy Seams — Break dependencies for testability**

Identify seams — places to alter behavior without editing the code under test. Three techniques (from Fowler's Legacy Seam):
- **Function parameters**: Pass dependencies as arguments
- **Service locator**: Override via subclass or instance replacement
- **Module export**: Reassign exported functions in test setup

Introduce seams incrementally. Each seam should make one more unit testable.

**Step 4: Ramp up coverage — Inside-out or outside-in**

Choose a strategy and apply it consistently:
- **Inside-out**: Start with pure-logic functions (easy to test), work outward to integrations
- **Outside-in**: Start with API/endpoint-level tests, then drill down to units

For each new test, follow AAA structure from `references/test-structure.md`.

**Step 5: Verify Self-Testing Code**

Same as TDD Step 7 — single-command full suite, all green, CI enforced.

Before completing, verify all items in `references/checklist.md` (Retrofit Mode section).

---

## Common Principles (Both Modes)

**Test Pyramid** (Fowler): Many unit tests, fewer integration tests, minimal E2E tests. Push checks to the lowest feasible level.

**Self-Testing Code** (Fowler): A mature system runs all automated tests via a single command and confirms safety. "You aren't doing continuous integration unless you have self-testing code."

**Tests as documentation**: Well-named tests with clear AAA structure serve as living specification. Anyone reading the test names should understand what the system does.

**Courage to refactor** (Uncle Bob): With tests as a safety net, ugly code should be cleaned immediately. Not refactoring when tests exist wastes the protection they provide.

---

## Cross-Skill Integration

**Upstream (produce & plan the test list):**
- **user-story-splitting** splits a too-large user story → smaller stories, each becomes a TDD-mode session
- **bdd** in "Decomposition for TDD" mode → ordered scenario list (the input to Step 3)
- **test-design** turns each unit behaviour from that list into a designed, minimal-sufficient **case set** and rejects worthless candidates (getter/setter/DTO/constant/framework/tautology) — so each micro-cycle pins a *decision the code makes*, not data it merely holds. This is the planning step that keeps the inner loop's tests valuable.

**Inside each Micro-Cycle (in the working tree, before the single `feat:` commit):**
- **code-review-standards** in "Micro-Cycle Mode" → emits a smells list scoped to the green working-tree diff (`git diff HEAD`)
- **refactoring-techniques** in "Micro-Cycle Mode" → consumes the smells list, applies the refactoring in the working tree (folded into the `feat:` commit; no separate `refactor:` commit)
- **design-patterns** is consulted by refactoring-techniques when a smell points to a structural pattern need

**Adjacent:**
- **code-review-standards** in standard mode detects missing tests on existing code → triggers **Retrofit mode**
- **refactoring-techniques** in standard mode requires test protection → triggers **Retrofit mode** first
- **exception-handling-design** → triggers **TDD mode** for error path coverage

---

## Reference Files

Consult as needed during workflow execution:

- **`references/tdd-cycle.md`** — Beck's Canon TDD, Uncle Bob's Four Cycles, three Green strategies, Transformation Priority Premise
- **`references/retrofit-workflow.md`** — Complete retrofit guide with Characterization Testing and Legacy Seam techniques
- **`references/test-structure.md`** — AAA pattern, naming conventions, Test Pyramid details, Programmer Test Principles
- **`references/checklist.md`** — Final self-check checklists for both TDD and Retrofit modes

## SubAgent Usage

For large-scale test addition across multiple modules:

```
Main Agent: analyze the codebase, determine mode and create a testing plan
  |-- SubAgent A: "Read the tdd SKILL.md. Apply TDD mode to implement
  |               [new module] with full Red-Green-Refactor cycle"
  |-- SubAgent B: "Read the tdd SKILL.md. Apply Retrofit mode to add
  |               characterization tests to [legacy module]"
  |-- SubAgent C: "Read the tdd SKILL.md. Add integration tests for
                  [module interaction]"
Main Agent: verify full suite passes, check coverage, synthesize report
```

## Source
- Kent Beck — *Test-Driven Development: By Example*; *Canon TDD*.
- Robert C. Martin — the Three Laws of TDD; the Transformation Priority Premise.
- Martin Fowler — Test Pyramid; Self-Testing Code; Legacy Seam.
- The "contract under pressure" rationalization table distills the discipline-enforcement method of the `test-driven-development` skill in [obra/superpowers](https://github.com/obra/superpowers) (Jesse Vincent, MIT License) — no source text cached.
