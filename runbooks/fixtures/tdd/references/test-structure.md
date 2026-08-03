# Test Structure — Patterns and Conventions

This reference covers the structural building blocks of well-written tests: the AAA pattern, naming conventions, the Test Pyramid, and Kent Beck's Programmer Test Principles.

---

## Arrange-Act-Assert (AAA)

Martin Fowler advocates this three-part structure for all automated tests:

### 1. Arrange — Set Up the World

Prepare all objects, data, and preconditions needed for the test.

```
// Arrange
const cart = new ShoppingCart()
cart.addItem({ name: "Book", price: 500 })
const discountPolicy = new ThresholdDiscount(500, 50)
```

### 2. Act — Perform the Action

Call the method or function being tested. This should be a single operation.

```
// Act
const total = cart.checkout(discountPolicy)
```

### 3. Assert — Verify the Outcome

Check that the result matches expectations. Prefer one primary assertion per test.

```
// Assert
expect(total).toBe(450)
```

### AAA Guidelines

- **One behavior per test**: Each test verifies one specific behavior. If a test needs multiple assertions, consider whether it is actually testing multiple behaviors.
- **No logic in tests**: Avoid `if`, `for`, `switch`, or `try/catch` inside test methods. If control flow appears in tests, the code under test likely needs to be decomposed further.
- **Distinct sections**: Keep Arrange, Act, and Assert visually separated (blank lines or comments). Readers should identify each section at a glance.
- **Shared Arrange via helpers**: When multiple tests share the same setup, extract to a helper function, builder, or test fixture. But keep test-specific setup inline for clarity.

---

## Test Naming Conventions

Test names serve as living documentation. A well-named test suite reads like a specification.

### Format

Use a consistent pattern that describes the scenario and expected outcome:

```
[unit]_[scenario]_[expected result]
```

Or the behavioral format:

```
should_[expected behavior]_when_[condition]
```

### Examples

```
// Good — reads like a requirement
calculateDiscount_totalReachesThreshold_appliesFiftyOff
should_apply_discount_when_total_reaches_threshold
should_return_zero_when_cart_is_empty
should_throw_when_payment_method_is_invalid

// Bad — tells nothing about behavior
test1
testCalculateDiscount
testHappyPath
```

### Naming Principles

- **Describe the scenario, not the implementation**: Name for WHAT happens, not HOW it works internally
- **Include the boundary or condition**: "when cart is empty", "with invalid input", "given premium user"
- **Use domain language**: Match the terminology used in requirements and user stories
- **Avoid redundant prefixes**: If all methods in a test class start with `test_`, the word "test" adds no information

---

## Test Pyramid

Martin Fowler's Test Pyramid guides how to allocate testing effort across layers:

```
        /  E2E  \          ← Few: slow, expensive, fragile
       /----------\
      / Integration \      ← Some: moderate speed, real-ish dependencies
     /----------------\
    /    Unit Tests     \  ← Many: fast, isolated, reliable
   /--------------------\
```

### Unit Tests (Base — Largest Volume)

- Target the **Application Core's pure logic** (per the `explicit-architecture` skill): Domain entities / value objects / domain services, and Application handlers with **fakes** standing in for ports
- No real I/O: no database, no network, no file system — in-memory and fast
- Execute in milliseconds
- **Drive the Red→Green→Refactor micro-cycle** (the inner loop) — the primary feedback mechanism during development
- Cover: core logic, calculations, validations, transformations, edge cases
- Rule: *no I/O and inside the Core → unit*

### Integration Tests (Middle — Moderate Volume)

- Written in **Gherkin (Given/When/Then)**, exercising behaviour **across port/adapter boundaries** (driving adapter → Core → driven adapters wired together)
- **Their scenarios ARE the story's acceptance criteria**, authored upstream by `story-writer` (`user-story-splitting` + `bdd`) — they are **not** invented ad hoc at coding time
- This is the **BDD layer** and the **outer loop**, deliberately close to user needs and behaviour; the acceptance Gherkin passing is the definition of "the story is done"
- May use real databases (in-memory or test containers), real file systems, or real message queues
- Execute in seconds
- Cover: repository operations, service interactions, event flows, API request/response cycles
- Rule: *crosses a port/adapter boundary or wires components AND represents user/business behaviour → Gherkin integration test, sourced from a story's acceptance criterion*

### Unit vs Integration — the boundary

The double-loop model draws the line at the ports & adapters boundary:

- **No I/O and inside the Application Core → unit test.** Domain entities/VOs/domain services and Application handlers (with fakes for ports) drive the inner-loop micro-cycle.
- **Crosses a port/adapter boundary or wires components AND represents user/business behaviour → Gherkin integration/acceptance test, sourced from a story's acceptance criterion** (story-writer), not invented at coding time. This is the outer-loop / BDD layer.

> Carve-out: a purely technical adapter/contract check (e.g. "does `PostgresOrderRepository` persist correctly") is usually verified *through* the Gherkin acceptance scenario that exercises it; only rarely write a thin, non-Gherkin contract test for an adapter in isolation. Everything that represents user/business behaviour is a Gherkin acceptance test from a story.

### E2E Tests (Top — Minimal Volume)

- Test complete user workflows from UI or API entry point to final result
- Use real (or near-real) environment
- Execute in seconds to minutes
- Cover only the 2–3 most critical user journeys: registration, login, primary business transaction

### The Pyramid Rule

> "If a test can be written at a lower level, write it there."

Push verifications down to the lowest level that can detect the failure. A discount calculation bug should be caught by a unit test, not by an E2E test that clicks through checkout.

### When the Pyramid Does Not Apply

- **UI-heavy applications**: May need a "testing trophy" shape with more integration tests
- **Microservices**: Contract tests replace some integration tests
- **Data pipelines**: Property-based tests may replace traditional unit tests

Adapt the shape to the architecture, but preserve the principle: fast tests at the bottom, slow tests only for what lower levels cannot catch.

---

## Programmer Test Principles (Kent Beck)

Beck distinguishes programmer tests from QA tests. Programmer tests are written by and for developers, with different goals:

### What Makes a Good Programmer Test

1. **Isolated**: Tests should not depend on each other's execution order or shared mutable state
2. **Composable**: Any subset of the test suite should be runnable and meaningful
3. **Fast**: Slow tests discourage frequent running. If the suite takes more than a few minutes, developers will stop running it
4. **Deterministic**: Same code, same result. Flaky tests erode trust and get ignored
5. **Predictive**: A passing test suite should give confidence that the system works. If tests pass but production breaks, the tests are not predictive enough
6. **Inspiring**: Tests should inspire confidence to make changes. If developers are afraid to change code despite having tests, the tests are testing the wrong things

### Test Design Implications

- **Test behavior, not implementation**: Tests that break when internal structure changes (but behavior stays the same) are fragile and uninspiring
- **Test the interface, not the internals**: Call public methods, assert on public outputs. Private methods are tested through the public API
- **Each test justifies its existence**: If removing a test would not reduce confidence, the test is redundant. The **`test-design`** skill operationalises this into a *worth-it filter* (test the decisions code makes, not the data it holds — never getters/setters/DTO fields/constants) and the case-design techniques (EP/BVA/decision-table/state, Right-BICEP, CORRECT) for deriving the minimal-sufficient set. Reach for it whenever you're unsure *which* cases to write.

---

## Test Doubles

When dependencies prevent isolated testing, use test doubles:

| Type | Behavior | When to Use |
|------|----------|------------|
| **Stub** | Returns predetermined values | Replace slow/unreliable dependencies with predictable responses |
| **Fake** | Has working implementation (simplified) | In-memory database, local file store |
| **Mock** | Records interactions, verifies calls were made | When the side effect IS the behavior (sending email, publishing event) |
| **Spy** | Records calls without replacing behavior | When observing interactions without changing them |

### Guidelines for Test Doubles

- Prefer fakes over mocks for data stores (in-memory repositories are more realistic)
- Mock external services at the boundary (HTTP clients, message queues)
- Avoid mocking types that are owned by the codebase — test with real implementations where possible
- If extensive mocking is needed, it signals tight coupling — consider redesigning
