# TDD Cycle — Detailed Reference

This reference covers the complete TDD process from three complementary perspectives: Kent Beck's Canon TDD, Uncle Bob's Four Cycles, and the strategies and tools that make the cycle practical.

---

## Beck's Canon TDD (5 Steps)

Kent Beck defines the canonical TDD process as:

1. **Write a test list** — Brainstorm all the test scenarios needed. This list is the starting point, not the code.
2. **Turn exactly one item into a runnable test** — Pick the next test that teaches something and feels achievable. Test selection order matters: choosing poorly causes frustration; choosing well creates momentum.
3. **Change the code to make the test pass** — Use the simplest approach. Add new scenarios to the list as they emerge.
4. **Optionally refactor** — Improve design while all tests remain green. "Duplication is a hint, not a command" — abstract only when the pattern is clear.
5. **Repeat until the list is empty.**

### Critical Mistakes to Avoid

**During test writing:**
- Mixing implementation decisions into tests — focus on behavior variants, not internal structure
- Converting the entire list to tests before making any pass
- Writing tests without assertions

**During the green phase:**
- Copying computed values into expected assertions (testing that code equals itself)
- Mixing refactoring with making tests pass — "wear one hat at a time"

**During refactoring:**
- Abstracting prematurely; wait for clear duplication patterns
- Over-tidying when good-enough suffices

---

## Uncle Bob's Four Cycles of TDD

TDD operates at four nested time scales. Each cycle has a distinct focus:

### 1. Nano-Cycle (Second-by-Second) — The Three Laws

The finest grain of TDD. Follow these on almost a line-by-line basis:

1. **No production code without a failing test.** A test that fails to compile counts as failing.
2. **Write only enough test to fail.** Stop as soon as one assertion would fail or code would not compile.
3. **Write only enough production code to pass.** Not one line more.

Iterate these roughly a dozen times per single test method. This creates extremely small steps that keep the code always close to working.

### 2. Micro-Cycle (Minute-by-Minute) — Red-Green-Refactor

One full iteration per test produces **exactly two commits**: a `test:` commit (commit 1) and a `feat:` commit (commit 2). Green, code-review, and refactor all happen in the **working tree** between the two commits — you commit only twice. Refactoring is folded into commit 2, never a separate `refactor:` commit.

1. **Red**: Write a failing test — the test assertion must fail, but the **build must pass** (compile succeeds). This may require minimal scaffolding in production code:
   - Create empty interfaces or abstract classes referenced by the test
   - Create method stubs that `throw new NotImplementedException()` (or language equivalent)
   - Use test doubles (mocks, stubs) for dependencies
   - The point: the test file compiles and runs, but the assertion fails because the real logic is not yet written
   - **Commit** at this point: `test: <description>` — this is **commit 1** of the cycle

2. **Green (first green light)**: Write the minimum production code to make the test pass. Replace stubs and `NotImplementedException` with real logic — but only enough to satisfy the assertion.
   - Run tests — all green. This proves the implementation is correct.
   - **Do NOT commit yet** — Green, review, and refactor are folded into the single commit 2. The code stays in the working tree.

3. **Refactor (second green light)**: Improve the structure while preserving behaviour, all in the **working tree** (still uncommitted). Tests must remain green throughout. This phase is a hand-off across three skills:

   **Step 3a — Invoke the `code-review` skill in Micro-Cycle Mode.**
   - Input: the green **working-tree diff** since the `test:` commit (`git diff HEAD`).
   - Output: a machine-readable smells list, scoped strictly to the new code.
   - If the output is `SMELLS: (none)`, **skip the refactoring**. Commit 2 will be the clean green code — do not invent a refactor.

   **Step 3b — Invoke the `refactor` skill in Micro-Cycle Mode.**
   - Input: the smells list from Step 3a.
   - The skill applies one atomic refactoring at a time, running tests between each, all in the working tree.
   - If a smell points to a structural pattern need (growing switches, parallel hierarchies, etc.), the refactor skill may consult the **`design-pattern`** skill — but only when a pattern solves a real smell, never speculatively.

   **Step 3c — Verify.** Run the full test suite — all green. This is the second green light.
   - **Make the single commit 2 now**: `feat: <description>` — containing the green code plus any refactoring folded together (list the refactorings in the commit body). If code-review returned `SMELLS: (none)`, commit 2 is just the clean green code. There is never a separate `refactor:` commit.

Key insight: "Our limited minds are not capable of pursuing two simultaneous goals" — correct behavior AND correct structure. The micro-cycle separates these concerns in the working tree: Green makes it work, Refactor makes it right. Both produce a green test suite, but the code quality is different — and both land in the one `feat:` commit.

**The Red commit matters because:** it proves the test is meaningful — it fails for the right reason (missing logic), not for a wrong reason (compilation error or infrastructure problem). A test that never ran red has no proven detection value.

### 3. Milli-Cycle (Every ~10 Minutes) — Specific/Generic Balance

As the test suite grows more specific, production code should grow more generic:

> "Programmers make specific cases work by writing code that makes the general case work."

**Warning sign**: If the next test requires massive code changes outside the TDD process, production code is too specific. Recovery requires backtracking through previous tests and choosing a path with slower specificity growth and faster generality increases.

### 4. Primary Cycle (Hourly) — Architectural Boundaries

Every hour, step back and assess:
- Are tests crossing significant architectural boundaries?
- Is the current direction aligned with the system's architectural intent?
- Where should boundaries be drawn, and which side constrains the current work?

This zoomed-out perspective is impossible to maintain during detailed cycles but essential for preventing architectural drift.

---

## Three Strategies for Green

When a test is red, choose the simplest strategy to make it green:

### 1. Fake It

Return a constant or hard-coded value that passes the test. This is the safest, smallest step. Subsequent tests will force replacing the fake with real logic.

**When to use**: When unsure about the real implementation. Start with the simplest possible thing.

### 2. Triangulation

Only generalize code when two or more examples exist. Write a second test with different values that forces the hard-coded answer to become a computed one.

**When to use**: When the generalization path is unclear. Add another specific example to reveal the pattern.

### 3. Obvious Implementation

Type in the real implementation directly because it is clear and simple.

**When to use**: When the solution is immediately apparent and the risk of error is low. If it turns out to be wrong, fall back to Fake It.

**Rule of thumb**: Start with Fake It or Triangulation. Use Obvious Implementation only when confident. If tests start failing unexpectedly, step size is too large — revert and use smaller steps.

---

## Transformation Priority Premise (Uncle Bob)

During the Green phase, code evolves through behavior-changing transformations. These have a preferred order — simpler transformations first:

| Priority | Transformation | Description |
|----------|---------------|-------------|
| 1 | ({}→nil) | No code to nil/null |
| 2 | (nil→constant) | Nil to a literal value |
| 3 | (constant→constant+) | Simple to more complex constant |
| 4 | (constant→scalar) | Constant to variable/argument |
| 5 | (statement→statements) | Adding unconditional statements |
| 6 | (unconditional→if) | Splitting execution paths |
| 7 | (scalar→array) | Single value to collection |
| 8 | (array→container) | Array to richer container |
| 9 | (statement→recursion) | Linear to recursive |
| 10 | (if→while) | Conditional to loop |
| 11 | (expression→function) | Inline expression to function |
| 12 | (variable→assignment) | Reassigning variable values |

### How to Use

**In the Green phase**: Prefer higher-priority (simpler) transformations. If making a test pass requires a low-priority transformation, consider whether an intermediate test exists that could be passed with a simpler one.

**In the Red phase**: Choose tests that can be passed with higher-priority transformations. This prevents "impasse" situations where a test forces a massive rewrite.

**When stuck**: Backtrack. If the current test requires a complex transformation, insert simpler intermediate tests that build toward it gradually.

---

## Rhythm and Pacing

The ideal TDD rhythm:
- Each Red-Green-Refactor cycle: **2–5 minutes**
- If a cycle takes longer than 10 minutes, the step is too large — break it down
- Beck: TDD transmutes "fear for the behavior of the code" into "boredom" — confidence through repetition
- Commit TWICE per task: (1) Red — test fails, build passes; (2) Green+Refactor — passing and clean, with green and refactor folded into one commit.

## When TDD Feels Wrong

If TDD produces awkward designs, the problem is usually:
1. **Test too large**: Break the scenario into smaller behaviors
2. **Wrong test order**: Consult the test list and pick a simpler next step
3. **Missing abstraction**: The refactoring phase was skipped or too shallow
4. **Architecture boundary**: Step back to the Primary Cycle and reassess

TDD is not design. It is a feedback mechanism that reveals design needs. The design decisions happen in the Refactor phase and during test list creation.
