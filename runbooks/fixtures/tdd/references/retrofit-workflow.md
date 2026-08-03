# Retrofit Workflow — Adding Tests to Existing Code

This reference provides a complete workflow for adding tests to code that currently has no tests or insufficient coverage. The approach draws from Martin Fowler's Self-Testing Code and Legacy Seam concepts, and the Characterization Testing technique.

The fundamental principle: **Understand existing behavior before protecting it. Protect behavior before changing it.**

---

## Step 1: Inventory — Identify Highest-Risk Untested Areas

Before writing any tests, survey the codebase to prioritize effort where it matters most.

### Risk Assessment Matrix

Score each untested module on three dimensions:

| Dimension | High (3) | Medium (2) | Low (1) |
|-----------|----------|-----------|---------|
| **Change frequency** | Modified weekly | Modified monthly | Rarely changes |
| **Business criticality** | Revenue, auth, data integrity | User-facing features | Internal tooling |
| **Planned changes** | Refactoring scheduled | Enhancement planned | No changes planned |

Sum the scores. Start with the highest-scoring modules.

### Quick Survey Techniques

- Check git log for most-frequently-changed files: these are highest-risk without tests
- Look for files with complex conditional logic, multiple dependencies, or error handling
- Identify code that developers are afraid to change — fear indicates missing test coverage

### Output of This Step

A prioritized list of modules/files to cover, ordered by risk score. Begin with the top 1–3 items.

---

## Step 2: Characterization Tests — Record Existing Behavior

Characterization tests answer the question: **"What does this code actually do right now?"**

These are NOT tests of what the code *should* do. They document current behavior as a safety net. Even if the behavior is wrong, the test captures it — fixing comes later.

### The Characterization Testing Process

1. **Choose a function or method** from the prioritized list
2. **Call it with representative inputs** — start with the most common usage
3. **Observe the actual output** — log it, print it, inspect it
4. **Write an assertion matching the observed output**
5. **Verify the test passes** — if it does not, the understanding of the input/output is wrong; adjust
6. **Add edge cases** — repeat with boundary values, null/empty inputs, error conditions
7. **Annotate suspicious behavior** — if the output seems wrong, add a comment like `// NOTE: appears incorrect, revisit after test coverage exists` but do NOT fix it yet

### Characterization Test Naming

Name tests to describe what was observed, not what was intended:

```
// Good — describes observed behavior
test_calculateTotal_returns_negative_when_discount_exceeds_subtotal

// Bad — asserts intended behavior that may not match reality
test_calculateTotal_should_return_zero_minimum
```

### When to Stop Writing Characterization Tests

Apply the 80/20 rule:
- Cover the main execution paths (happy path + primary error paths)
- Cover inputs that appear in production (check logs or analytics if available)
- Stop when there is enough confidence to detect breakage during future changes

Perfection is not the goal. The goal is a safety net sufficient for the next change.

---

## Step 3: Legacy Seams — Break Dependencies for Testability

A **seam** is a place where behavior can be altered without editing the code under test. Seams make untestable code testable by allowing dependency injection during tests.

### Why Seams Are Needed

Existing code often has hard dependencies that make unit testing impossible:
- Direct database calls inside business logic
- HTTP requests embedded in methods
- File system operations mixed with computation
- Singleton or global state access

### Three Seam Techniques

#### 1. Function Parameters (Most Common)

Pass dependencies as arguments instead of creating them internally.

**Before** (untestable):
```
function processOrder(orderId) {
  const order = database.getOrder(orderId)  // hard dependency
  // ... logic
}
```

**After** (testable via seam):
```
function processOrder(orderId, repository = database) {
  const order = repository.getOrder(orderId)  // injectable
  // ... logic
}
```

Tests pass a fake repository. Production code uses the default.

#### 2. Service Locator / Registry

Override looked-up implementations in test setup. Useful in OOP with dependency injection containers.

#### 3. Module-Level Export

In JavaScript/TypeScript, reassign or mock exported functions at the module level using test framework capabilities (jest.mock, vi.mock, etc.).

### Seam Introduction Strategy

1. Identify the dependency preventing testability
2. Introduce **one seam at a time** — keep changes minimal
3. Write a test using the new seam to verify the approach works
4. Repeat for the next dependency

**Important**: Introducing a seam is a structural change. Run existing characterization tests after each seam introduction to verify behavior is preserved.

---

## Step 4: Ramp Up Coverage — Choose a Direction

With characterization tests providing a safety net and seams enabling testability, begin systematically adding focused tests.

### Two Approaches

#### Inside-Out (Recommended for Logic-Heavy Code)

Start with pure functions and leaf-level modules that have no dependencies, then work outward:

```
Pure utility functions (no dependencies)
  → Domain logic modules
    → Service layer (with mocked dependencies)
      → API/Controller layer
        → Integration tests
```

**Advantages**: Each test is simple. No mocking needed at the start. Fast feedback.

#### Outside-In (Recommended for API/UI-Heavy Code)

Start with API endpoint or UI-level tests, then drill down:

```
API/endpoint tests (broad behavior verification)
  → Service-level tests (isolate business logic)
    → Domain-level tests (detailed edge cases)
      → Utility-level tests
```

**Advantages**: Validates user-facing behavior first. Catches integration issues early.

### Writing New Tests During Retrofit

When writing tests for existing code (not characterization tests):

1. Follow Arrange-Act-Assert structure — see `test-structure.md`
2. Name tests for intended behavior (unlike characterization tests which name for observed behavior)
3. One assertion per test where practical
4. If a test reveals a bug, write the test first (documenting the incorrect behavior), then fix the code so the test passes with correct behavior — this is applying TDD discipline retroactively

### Coverage Targets

Set realistic incremental targets rather than demanding 100% immediately:
- **Immediate**: Cover all code that is about to change
- **Short-term**: Cover all high-risk modules (from Step 1 inventory)
- **Medium-term**: Cover all business-critical paths
- **Long-term**: Establish a coverage floor that CI enforces (never allow it to decrease)

---

## Step 5: Verify Self-Testing Code

Martin Fowler's definition: a codebase is self-testing when "you can run a series of automated tests and be confident that, should the tests pass, your code is free of any substantial defects."

### Verification Criteria

- [ ] A single command runs the full test suite
- [ ] Suite completes in reasonable time (unit tests: seconds, full suite: minutes, not hours)
- [ ] All tests pass (zero known failures)
- [ ] CI runs the suite on every push/PR
- [ ] CI blocks merging when tests fail
- [ ] New code submissions include corresponding test changes
- [ ] Coverage does not decrease with new commits

### The Positive Spiral

Fowler describes how self-testing code creates a virtuous cycle:
1. Tests exist → developers feel safe changing code
2. Safety → more refactoring happens → code stays clean
3. Clean code → easier to add more tests → even more safety

Without this spiral, the opposite occurs: fear of breaking things → no refactoring → code deteriorates → even more fear.

---

## Retrofit Anti-Patterns

**Testing implementation details**: Characterization tests should test behavior (inputs/outputs), not internal method calls or state. Implementation-coupled tests break during refactoring — the opposite of their purpose.

**Fixing bugs during characterization**: Resist the urge to fix incorrect behavior while writing characterization tests. Document it, move on, fix later with proper TDD (write test for correct behavior, then fix).

**Boiling the ocean**: Trying to reach 100% coverage before any other work. Start with the highest-risk code and expand incrementally.

**Skipping the seam step**: Writing tests that depend on production databases, APIs, or file systems. These tests are slow, flaky, and discourage running the suite frequently.

**Mock everything**: Over-mocking hides integration bugs. Use real implementations where practical (in-memory databases, fake services) and reserve mocks for truly external dependencies.
