# Testing Checklists

Self-check checklists for both TDD and Retrofit modes. Verify every item before considering the task complete.

---

## TDD Mode Checklist

Use when developing new functionality test-first.

### Before Writing Code

- [ ] **Scenarios documented**: 1–3 success scenarios and 1–3 failure/edge scenarios written in Given-When-Then or AAA natural language
- [ ] **Pyramid layer decided**: Each scenario mapped to Unit, Integration, or E2E — with preference for the lowest feasible level

### During Development

- [ ] **Three Laws obeyed**: No production code written without a failing test first; only enough test to fail; only enough code to pass
- [ ] **Cycle rhythm maintained**: Each Red-Green-Refactor cycle completed in 2–5 minutes, not 30+ minutes
- [ ] **Green strategies applied**: Used Fake It, Triangulation, or Obvious Implementation consciously — not guessing

### Test Quality

- [ ] **AAA structure**: Every test has distinct Arrange, Act, Assert sections
- [ ] **Descriptive names**: Test names read like requirement statements — scenario + expected result
- [ ] **One behavior per test**: Each test verifies one specific behavior with one primary assertion
- [ ] **No test logic**: No `if`, `for`, `switch`, or `try/catch` inside test methods

### After Development

- [ ] **Integration tests added**: Cross-module paths verified where needed
- [ ] **E2E tests minimal**: Only 2–3 critical user journeys covered at E2E level
- [ ] **Code and tests cleaned**: Duplication removed, naming improved, helpers extracted
- [ ] **Full suite green**: Single command, all tests pass, locally and in CI
- [ ] **Coverage matches change**: No new functionality without corresponding tests

---

## Retrofit Mode Checklist

Use when adding tests to existing code that has no tests or insufficient coverage.

### Before Writing Tests

- [ ] **Risk inventory complete**: Untested modules scored by change frequency, business criticality, and planned changes
- [ ] **Priority list created**: Top 1–3 highest-risk modules identified as targets

### Characterization Tests

- [ ] **Current behavior recorded**: Tests document what the code actually does, not what it should do
- [ ] **Suspicious behavior annotated**: Wrong-looking outputs noted in comments but NOT fixed during characterization
- [ ] **Main paths covered**: Happy path and primary error paths have characterization tests
- [ ] **Tests pass**: All characterization tests green against current code (by definition)

### Dependency Management

- [ ] **Seams identified**: Hard dependencies (database, HTTP, file system) identified in target code
- [ ] **Seams introduced incrementally**: One dependency at a time made injectable
- [ ] **Characterization tests still pass**: Verified after each seam introduction

### Coverage Ramp-Up

- [ ] **Direction chosen**: Inside-out or outside-in approach selected and applied consistently
- [ ] **New tests follow AAA**: All non-characterization tests use Arrange-Act-Assert structure
- [ ] **Tests named for intent**: New tests describe intended behavior (unlike characterization tests which describe observed behavior)
- [ ] **Bugs documented, not fixed**: If tests reveal bugs, the bug is recorded for later TDD-style fixing

### Completion

- [ ] **Self-Testing Code achieved**: Single-command full suite, all green
- [ ] **CI enforced**: Test suite runs on every push/PR, blocks merge on failure
- [ ] **Coverage floor set**: CI prevents coverage from decreasing with new commits
- [ ] **Team informed**: New tests and testing patterns documented or communicated

---

## Quick Decision Guide

When receiving a testing task, answer these questions in order:

```
1. Is this new code or existing code?
   → New code: Use TDD Mode
   → Existing code: Use Retrofit Mode

2. (TDD) What is the first scenario to test?
   → Write Given-When-Then, then go Red

3. (Retrofit) What is the highest-risk untested area?
   → Score by frequency × criticality × planned changes

4. (Retrofit) Can the code be tested in isolation?
   → Yes: Write characterization tests directly
   → No: Introduce seams first, then characterization tests

5. (Both) Is the full suite green with one command?
   → Yes: Task complete
   → No: Fix failing tests or add missing coverage
```
