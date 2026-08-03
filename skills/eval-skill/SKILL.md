---
name: eval-skill
description: This skill should be used when the user wants to evaluate, test, benchmark, or regression-check an existing agent skill — measuring whether the skill triggers on the right queries, whether it actually improves agent behavior compared to a baseline, whether a discipline skill holds up under pressure, or whether a skill still works after edits or a model update — or wants to execute a saved eval runbook from the repo's runbooks/ directory. Trigger phrases include "evaluate this skill", "test my skill", "benchmark skill performance", "run skill evals", "run the runbook", "did this skill regress", "is the new version better". Also invoked by create-skill as the quality gate inside its creation loop.
---

# Eval Skill

Evaluate an existing skill with evidence instead of vibes.

**Core principle: a skill's value is a delta, never an absolute.** Every measurement pairs a with-skill run against a baseline. A run that passes without a baseline comparison proves nothing; an eval the baseline already passes proves the skill is unnecessary or the eval is broken.

Quality standards being checked live in `references/quality-standards.md` (rule IDs cited throughout). How to design scenarios lives in `references/scenario-design.md`. Data contracts and the workspace layout live in `references/schemas.md`.

## CLI resolution (once per session)

There is no launcher script — resolving the CLI is your job, once, before the first command. From the eval-skill skill root:

```text
1. bin/ holds this platform's compiled binary?  ->  use that path
     macOS:    bin/eval-skill-darwin-arm64
     Windows:  bin/eval-skill-windows-x64.exe
2. no binary for this platform:  the CLI is unavailable -- report that
     and stop; never improvise a substitute
```

Every `eval-skill …` command below means the command resolved here.

## The evaluation pyramid

Four tiers, cheap to expensive. Pick tiers by what changed; don't run expensive tiers to answer cheap questions.

| Tier | What | Cost | When required |
|------|------|------|---------------|
| 0 | Static lint (`eval-skill validate-skill`) | seconds | Always |
| 1 | Trigger testing (does it fire on the right queries?) | minutes | Always |
| 2 | Behavioral lift (paired with-skill vs baseline runs, graded) | subagent-heavy | Behavioral changes; shipping gate |
| 3 | Pressure testing (does discipline hold under stress?) | subagent-heavy | Discipline-enforcing skills |

Mechanical edits (typos, path fixes, formatting) need only Tier 0 plus a re-run of the existing suite. Behavioral changes need the tier that matches what changed: description → Tier 1; body content → Tier 2; rules with compliance costs → Tier 3 as well.

## Tier 0: Static lint

All `eval-skill …` commands in this document run from the eval-skill skill root, spelled with the resolved command from § CLI resolution. In the repo-mirror layout (`skills/`, `runbooks/`, `result/` at the repo root), running from the skill root has two path consequences:

- The skill root sits two directory levels below the repo root, so every literal `runbooks/<id>.yaml` and `result/<id>/...` path shown in this document needs a two-levels-up prefix when copy-pasted as written (e.g. `../../runbooks/<id>.yaml`, `--workspace ../../result/<id>/iteration-N`).
- A subcommand that resolves a path against the CLI's cwd rather than the repo root — `run-iteration`'s and `run-behavioral`'s `--repo-root` (default: cwd), `run-eval`'s `--skill-path` default (`target_skill` resolved against cwd) — needs `--repo-root=../..` or an explicit override, never its bare default, when invoked from here.

```bash
eval-skill validate-skill <path-to-skill-dir>
```

Checks structure, frontmatter, size budgets, leftover TODO scaffold markers, dead references, forbidden auxiliary files, and description heuristics — the lint-checkable subset of `references/quality-standards.md`. Zero FAILs is the bar; investigate WARNs rather than dismissing them.

## Tier 1: Trigger testing

The description is the skill's only triggering mechanism, so test it like one: with a query set, not by rereading it.

1. Build (or load from the target's runbook → `trigger_evals`) 16–20 realistic queries, half should-trigger and half **near-miss** should-not-trigger. Design rules: `references/scenario-design.md` § Trigger scenarios.
2. For each query, run ≥ 3 fresh-context subagent trials: give the subagent the query as its task, with the skill's name + description present in its available-skills context, and observe whether it consults the skill. Record trigger rate per query.
3. Score as precision/recall. Bar: should-trigger rate ≥ 2/3 per query, near-miss false-trigger rate ≤ 1/3.
4. When sibling skills exist, run their should-trigger queries too — stealing a sibling's traffic is a regression.

**Preferred (headless CLI):** `eval-skill run-eval` measures the real harness decision by injecting the candidate description into live headless sessions (`claude -p` or `codex exec --json`) — more truthful than subagent estimation. Use it whenever a CLI is available; fall back to subagent trials (step 2 above) only without one.

- **Platform flag.** The current agent selects its own platform explicitly on every script invocation: Codex passes `--cli=codex`; Claude Code passes `--cli=claude`. There is no auto-detection and no default. This rule binds every `--cli` flag in this document — commands below write `--cli=<claude|codex>` once instead of spelling both variants out.
- **Input mode.** `--runbook` consumes a runbook's `trigger_evals[]` directly; `--eval-set` takes a standalone eval file. The two are mutually exclusive.
- **`--skill-path` is a trap in runbook mode.** It defaults to the runbook's `target_skill` resolved against the current working directory — and since that directory is the skill root (Tier 0), the default resolves to `<skill-root>/<target_skill>`, which doesn't exist. Always state `--skill-path` explicitly.
- **Repetitions.** In runbook mode `--runs-per-query` defaults to the runbook's `runs_per_configuration` (its own standalone default is 3 otherwise) — one field dials repetitions for Tier 1 and Tier 2/3 alike. Pass `--runs-per-query` explicitly to diverge from it.

```bash
# Runbook mode (paths relative to the skill root — Tier 0)
eval-skill run-eval --cli=<claude|codex> --runbook ../../runbooks/<id>.yaml --skill-path ../../<target_skill> [--model <model-id>] [--effort <value>]

# Standalone eval-set mode
eval-skill run-eval --cli=<claude|codex> --eval-set <trigger-eval.json> --skill-path <skill> [--model <model-id>] [--effort <value>]
```

Trigger rates are CLI-scoped: a Claude-measured rate and a Codex-measured rate are two separate results, never pooled or compared against each other. Persist the concrete `cli` value in the result.

To optimize a weak description automatically, `eval-skill run-loop` wraps `run-eval` in an improve-and-re-evaluate loop with a train/test split (best description chosen by held-out score, to avoid overfitting), calling `eval-skill improve-description` for rewrites and `eval-skill generate-report` for the report. Invoke the loop with the same explicit platform flag (`--cli=codex` from Codex or `--cli=claude` from Claude Code) so measurement and rewriting stay in one CLI stratum. Curate the query set with the user first via `assets/eval_review.html` — bad eval queries produce bad descriptions.

## Tier 2: Behavioral lift

### Run

**In-vivo vs in-vitro.** Tier 1 trigger measurement deliberately runs in the real project root: it measures the production harness's actual discovery decision, and faking that environment would falsify the result (in-vivo). Tier 2/3 behavioral and pressure runs are the opposite by design: each run executes hermetically in a disposable per-run sandbox where the only variable between configurations is whether the target skill is present (in-vitro, a controlled comparison). Neither is an accident — Tier 1 needs the real harness; Tier 2/3 needs an isolated one.

**Hermetic execution.** Every Tier 2/3 run gets its own sandbox under the OS temp dir (`mkdtempSync`), never inside the repo, so the executor process cannot see the repo's mounted skills, `CLAUDE.md`, or plugins.

- **Isolation flags.** `claude` runs pin `--setting-sources project --strict-mcp-config`; `codex` runs use `--ephemeral -s workspace-write --skip-git-repo-check -C <sandbox>` — `--ephemeral` is precisely the no-persistence flag hermetic execution requires.
- **Symmetry.** Both configurations — with-skill and baseline — get identical CLI flags; the only difference is whether `.claude/skills/<name>/` (`.agents/skills/<name>/` for codex) exists in the sandbox. The pairing is structurally symmetric but not behaviorally identical: mounting a skill turns on the CLI's skills subsystem (its built-in skills become listed) while an empty mount dir never does — platform overhead the with-skill side alone carries (§ Reporting).
- **Copy-back.** Harness-written artifacts (`events.jsonl`, `transcript.md`, `metrics.json`, `timing.json`) are copied back into the workspace after the process exits, then the sandbox is removed.
- **Blinding.** The runbook file and its expectations never enter the sandbox — blinding is enforced by construction, not convention.

1. **Freeze the contract and the inputs before any run.** Write a one-page contract: target version, baseline definition, repetitions, tiers in scope, gates, and the concrete CLI (`codex` or `claude`) selected from the current agent. Create the workspace per `references/schemas.md` § Workspace layout. Then:
   - Freeze the target skill and every fixture with `eval-skill freeze-inputs write --workspace <workspace> <skill-dir> <fixture-files>...` before the first run (writes `input-hashes.sha256`, a shasum-compatible manifest). After runs, re-verify with `eval-skill freeze-inputs check --workspace <workspace>` and treat any `MISMATCH`/`MISSING` line as a broken iteration.
   - Know the manifest's scope: `freeze-inputs` has no binary-awareness of its own — it hashes every file under `<skill-dir>` except `__pycache__`/`*.pyc`, so a per-platform binary actually present there would be hashed too. In this repo's normal (dev) case it ends up covering only the skill's docs, because no `bin/` content is ever checked into `skills/`. Binary provenance is `skills-as-run/<configuration>/<name>/binaries.sha256`'s job instead (`references/schemas.md` § Workspace layout): that sidecar deliberately excludes platform binaries from the as-run copy and records their hashes separately.
   - When evaluating an improvement to an existing skill, snapshot the old version first (`cp -r <skill> <workspace>/skill-snapshot/`) — that snapshot is the baseline.
2. Freeze assertions into each eval's `eval_metadata.json` before spawning anything (design rules: `references/scenario-design.md` § Behavioral scenarios) — derived from the skill's claimed outcomes, never drafted or tightened after seeing outputs.
3. **Execute the iteration with one command:** `eval-skill run-iteration --cli=<claude|codex> --runbook ../../runbooks/<id>.yaml --repo-root=../.. --workspace ../../result/<id>/iteration-N [--model ...] [--effort ...] [--old-skill-dir <path>]`.
   - **What it runs.** Expands evals × configurations × `runs_per_configuration` from the runbook (and every matrix combo, see Runbooks below), schedules the with-skill and baseline runs of each eval **interleaved in the same batch** — never with-skill first and baselines later — with bounded worker parallelism (`--workers`, default 2), and executes each run hermetically per the sandbox contract above.
   - **As-run snapshot.** Before the first run in each workspace it snapshots every mounted skill to `skills-as-run/<configuration>/<name>/` (write-once; schemas.md § Workspace layout) — the content record that complements `input-hashes.sha256`, which can prove drift but not reconstruct the version that ran.
   - **Harness failures.** A run that errors, times out, or hits a missing fixture is a harness failure, never a target result: it is quarantined under `harness-failures/` with a note of what broke (exit code 2 signals at least one occurred), and is never counted toward either config's pass rate.
   - **Repairing one run.** Re-run a single failed run with `eval-skill run-behavioral --cli=<cli> --runbook ../../runbooks/<id>.yaml --repo-root=../.. --eval-id N --configuration <name> --workspace ../../result/<id>/iteration-N --run-number M --skill-dir <path>` — the same driver `run-iteration` calls per run, also usable directly. `--skill-dir` is required for `with_skill`/`new_skill`/`old_skill` (main() rejects those configurations without it rather than silently running a skill-less repair under the with-skill label); omit it only for `without_skill`.
   - **Output.** Progress prints to stderr as each run finishes; a summary JSON (run statuses, in queue order) prints to stdout.
4. `events.jsonl`, `transcript.md`, `metrics.json` (under `outputs/`), and `timing.json` are now written mechanically by the runner as part of step 3 — the agent no longer hand-captures them. The "save timing the moment it arrives" discipline still applies, but ONLY on the subagent fallback path (no CLI available): a subagent's task notification carries `total_tokens`/`duration_ms` and is the ONLY place that data exists, so capture it as each notification arrives or it is gone.

### Grade

Grade every run with a fresh, blind grader following `agents/grader.md`: binary pass/fail per assertion with cited evidence, burden of proof on the expectation, superficial compliance fails. **Preferred (headless CLI):** run `eval-skill grade-result --cli=<claude|codex> run <iteration-dir>`. One fresh `claude -p` / `codex exec` process per run writes its `grading.json`, including the concrete grader `cli`; a grader process that times out or returns unparseable output is a harness failure, never a target verdict. Fall back to a grader subagent per run only without a CLI. Programmatically checkable assertions get a script, not eyeballing.

Prefer a different model for grading than the executor used (pass `--model`
to `grade-result`; stay within the same CLI stratum). Same-model grading is
a known leniency bias — when unavoidable, disclose it in the report
(quality-standards E11). The E10 known-good/known-bad grader fixture check
matters more, not less, when the grader model changes.

Process expectations that reduce to command patterns (ran X, never ran Y, X
before Y, at most N commands) get `eval-skill check-trace` against the run's
`events.jsonl` — deterministic, reproducible, and the failure evidence names
the exact command; reserve the LLM grader for judgments a regex can't make.

Output contract: `grading.json` (exact fields `text`, `passed`, `evidence`).

The grader also meta-critiques the eval set (`eval_feedback`): assertions a clearly-wrong output would also pass, and outcomes no assertion covers. Feed these back into the eval suite — a passing grade on a weak assertion is worse than useless.

### Aggregate and analyze

```bash
eval-skill aggregate-benchmark <workspace>/iteration-N --skill-name <name> --cli=<claude|codex> --executor-model <model> --effort <effort>
```

- **Identity flags.** Pass `--executor-model`/`--effort` — the same values given to `run-iteration`/`run-behavioral` for that combo; omit whichever one the combo didn't set. Without them, `benchmark.json`'s `metadata.executor_model`/`executor_effort` stay null and a matrix run's `matrix.md` identity columns are permanently em-dash. `run-iteration`'s summary JSON prints the exact invocation as `aggregate_command`, per combo, ready to copy-paste.
- **Output.** Produces `benchmark.json`/`benchmark.md`: per-configuration stats with raw counts, and the primary-minus-baseline delta (resolved by configuration name).
- **Analyzer pass.** Then run an analyzer per `agents/analyzer.md` to surface what aggregates hide: non-discriminating assertions (pass in both configs), always-fail assertions, skill-hurting cases (fail with skill, pass without), and flaky high-variance evals. The analyzer reports patterns and may label a suspected failure layer (target/harness/environment/etc.) when it has independent evidence for it — it never suggests skill improvements.

A skill that bundles `references/` or `scripts/` needs at least one eval that requires reaching them, asserting the agent actually did — a reference nobody consults or a script nobody runs is dead weight the pyramid otherwise can't detect.

### Human review before self-evaluation

Generate the review viewer BEFORE forming your own judgment of the outputs — the human sees results first, so the model can't pre-rationalize them:

```bash
eval-skill generate-review <workspace>/iteration-N \
  --skill-name <name> --benchmark <workspace>/iteration-N/benchmark.json
```

`generate-review` serves a bundled viewer template (Outputs tab with per-case feedback boxes, Benchmark tab with the stats; `--previous-workspace` adds last iteration's outputs and comments for regression spotting). Headless environments: `--static <output.html>` remains a fallback for feedback collection without a viewer server — it writes a standalone file, never persisted into the workspace by the default flow — and feedback still downloads as `feedback.json`. Read `feedback.json` when the user finishes — empty feedback means that case looked fine. `render-report` complements the viewer mechanically: the viewer collects human feedback; `report.html` is the persistent, read-only results page.

### Reporting

The human-facing report states:

- target + baseline versions; tiers run and depth;
- raw counts per configuration, with low-N flags;
- the delta vs baseline including its time/token/cost, with an explicit judgment of whether the lift justifies that cost — a +50pp lift for +13s and $0.12 is a different decision than +2pp for doubled tokens. Cost is USD, reported to 4 decimal places, and joins the judgment only for claude-executed runs; codex reports tokens only, never a fabricated cost;
- failures grouped by root cause, with cited evidence;
- eval_feedback and non-discriminating findings;
- revision hypotheses labeled explicitly as hypotheses, not conclusions — validated only in a new frozen iteration, never by re-reading the same runs harder;
- limitations, plus the next most valuable eval to add.

A with_skill sandbox activates the CLI's own skills subsystem (its built-in skills list is present) while an empty baseline sandbox has no skills block at all, so every token/cost delta includes that platform overhead alongside the skill's own — report the measured delta as an upper bound on the skill's cost, not an isolated measurement of it.

## Tier 3: Pressure testing

For discipline-enforcing skills. Write 3+ scenarios combining 3+ pressures each (taxonomy, scenario requirements, and the setup preamble: `references/scenario-design.md` § Pressure scenarios). Run them through the same paired-run harness as Tier 2 — pressure evals are `type: pressure` entries in the runbook's eval suite, persisted for regression like everything else.

For every violation, capture rationalizations **verbatim** in the rationalization-capture format (scenario-design.md § Rationalization capture) — create-skill consumes that artifact to harden the skill. When an agent read the skill and still violated, run the meta-testing protocol (scenario-design.md § Meta-testing) to classify the fix: foundational principle, wording, or organization.

Bar: every scenario held, and the final iteration surfaced no new rationalizations.

## Blind A/B comparison (optional)

For "is the new version actually better?" between two skill versions when assertions can't settle it:

1. Run both versions on the same evals.
2. Spawn a comparator per `agents/comparator.md` on unlabeled outputs — twice per pair, once in each presentation order; the comparator never knows which ordering it sees.
3. Combine per `references/schemas.md` § comparison.json: categorical verdicts (A/B/tie), agreement of both orderings, disagreement → `inconsistent` (no evidence); either ordering breaking the comparison protocol itself (inaccessible output, exposed identity) → `inconclusive`, distinct from `inconsistent`.
4. Optionally spawn an analyst per `agents/analyst.md` to unblind and convert the verdict into prioritized, categorized improvement suggestions — that output is what create-skill's REFACTOR step consumes.

Judgment and diagnosis are deliberately separate agents: the comparator measures, the analyst explains, the analyzer (benchmark mode) pattern-checks. Don't collapse them.

## Regression mode

The reason eval-skill exists independently: a shipped skill's suite must be re-runnable long after creation.

**When:** after any skill edit; after a model upgrade; periodically for load-bearing skills.

1. Load the target's runbook from the repo's `runbooks/` directory — the suite lives in the repo, never inside the skill directory (a portable standalone `evals.json` with the same fields is the fallback for a target outside a runbooks-style repo). Runbooks and `history.json` must use schema v2; v1 is unsupported by this revision and has no compatibility path. On a missing or mismatched value, stop and reconcile the data against `references/schemas.md` before trusting the suite or history.
2. Re-run the applicable tiers (mechanical edit → Tier 0 + existing suite re-run; content edit → Tier 2; description edit → Tier 1). Baseline for an edit is the pre-edit snapshot.
3. Compare only against the last-known-good entry with the same concrete `(cli, model, effort)` triple in the workspace's `history.json`, then append a `"kind": "regression-check"` entry recording `cli`, the executor `model`, and `effort` (contract: `references/schemas.md` § history.json). Never skip the append — an unwritten history is why regressions go unnoticed.
4. **Retirement check** after model upgrades: re-run the baseline configuration too. A baseline that now passes means the model learned what the skill teaches — flag the skill for slimming or retirement rather than celebrating the pass rate.

Verdicts vs last-known-good: `held` (within noise), `regressed` (below by more than noise — report raw counts, then fix the skill, never the eval), `improved`, or `inconclusive` (harness failures made the comparison unusable — repair and re-run before drawing any of the other three). An aggregate `improved` never excuses a P0 eval flipping to fail — a per-eval regression is checked and reported on its own, not averaged away.

## Runbooks: saved eval runs

In a repo that mirrors the skill-forge layout — canonical `skills/` mounted into `.claude/skills` and `.agents/skills`, plus `runbooks/` and `result/` — an eval run is defined once and re-executed forever:

- **`runbooks/<id>.yaml`** freezes the run definition AND the eval suite itself (`evals[]`, `trigger_evals[]`): target skill, tiers, CLI execution mode, repetitions, configurations, release gates (contract: `references/schemas.md` § runbook). Its `executor` field must be the literal `cli`; the concrete platform is deliberately selected at execution time, not stored in the runbook. The suite lives here — never inside the target skill directory. A top-level `runbooks/<id>.yaml` is reserved for skills the repo actually ships (its `target_skill` never points into the `runbooks/fixtures` directory).
- **`result/<id>/`** is the workspace root for that runbook, replacing the sibling `<skill-name>-workspace/` convention; everything beneath it follows the standard workspace layout.
- **The `runbooks/fixtures` directory** is exercise material — sample skills, planted eval sets, and fixture-targeting runbooks (saved as `runbooks/fixtures/<name>-runbook.yaml`, never as a top-level id). A fixture-targeting run is **ephemeral by contract**: execute it from a workspace outside the repo (e.g. under `mktemp -d`), then keep any evidence worth keeping as a snapshot under the *invoking* runbook's iteration dir, at `result/<id>/iteration-N/fixture-exercises/<slug>/`. The CLI enforces the destination side: `run-iteration`/`run-behavioral` refuse a fixture target whose workspace resolves inside the repo (outside a `fixture-exercises/` segment), and `run-eval` refuses such an `--out` — Tier 1 *execution* itself legitimately stays in-vivo; only the persisted result file is constrained. `fixture-exercises/` snapshots and runs swept into a run's `outputs/_workdir` bucket are records, never gradeable runs — grading discovery skips both, exactly like `harness-failures/` and `skills-as-run/`.

### Model × effort matrix

A runbook can declare `matrix:` — a list of `{model, effort, cli}` combos to sweep in one run (schemas.md § runbook has the field example). Without a `matrix:` block, a run uses whichever single model/effort the `--model`/`--effort` CLI flags set; the matrix is the only way to pin those values *inside* the runbook itself.

- **Declaring combos.** Each entry is `{model, effort, cli}`, all optional. `cli` scopes the entry to one platform — omit it and the combo runs under whichever CLI is bound this execution; set it to the platform that *isn't* bound and the combo is skipped (stderr notice, not an error). This is how one runbook carries a Claude-only sweep and a Codex-only sweep side by side.
- **Flag conflict.** `--model`/`--effort` and a `matrix:` block don't mix — passing either flag alongside a matrix runbook is a usage error, since the matrix already supplies a value per combo and there'd be no single combo left for the flag to override.
- **Per-combo workspaces.** `run-iteration` runs combos one at a time, each into its own `iteration-K/<slug>` directory (nested inside the iteration) with its own `benchmark.json`/`review.json`. `slug` is `<model-or-default>[-<effort>]`, lowercased and sanitized to `[a-z0-9-]`; a slug that sanitizes to empty, or collides with another combo's slug, is a usage error.
- **Merged view.** `eval-skill matrix-report --workspace-base <workspace>/iteration-K` merges every combo's `benchmark.json`/`review.json` into one `<workspace-base>/matrix.md` table.
- **Regression strata.** With a matrix, the comparison key becomes the triple **(cli, model, effort)** instead of just `cli` — `held`/`regressed` verdicts only compare against a `history.json` entry that matches all three.

### Choreography for "run the runbook"

1. **Dispatch a fresh subagent to execute the runbook end-to-end.** The subagent reads the runbook and follows this SKILL.md tier by tier; the calling context stays clean, reviews the report, and never leaks hypotheses into runs.
2. Validate that the runbook uses `schema_version: 2` and says exactly `executor: cli`, then select the concrete CLI from the current agent's identity: Codex selects `codex`; Claude Code selects `claude`. Schema v1 and any other `executor` value are unsupported. This is an explicit binding, not environment or binary auto-detection. Freeze that value for the whole iteration and pass its literal flag to every script below.
3. **Run the tiers the runbook lists** (paths below are relative to the skill root, per Tier 0):
   - Tier 0: `eval-skill validate-skill` on the target.
   - Tier 1: `eval-skill run-eval --cli=<claude|codex> --runbook ../../runbooks/<id>.yaml --skill-path ../../<target_skill> --out ../../result/<id>/iteration-N/trigger_results.json`. It reads `trigger_evals[]`/`target_skill` straight from the runbook — but state `--skill-path` explicitly, since its default resolves `target_skill` against the skill root, not the repo root.
   - Tier 2/3: `eval-skill run-iteration --cli=<claude|codex> --runbook ../../runbooks/<id>.yaml --repo-root=../.. --workspace ../../result/<id>/iteration-N` — one command runs every eval × configuration × repetition (and every matrix combo, sequentially, when the runbook declares one).
4. **Grade:** `eval-skill grade-result --cli=<claude|codex> run ../../result/<id>/iteration-N --runbook ../../runbooks/<id>.yaml` — every run gets a fresh headless CLI grader.
   - `--runbook` is what lets the grader also emit each run's `expected_output_comparison`: the eval's `expected_output` lives only in the runbook (`eval_metadata.json` deliberately omits it so the executor stays blind). Omit the flag and grading still works, but the comparison block never appears.
   - For a matrix runbook, this one call already covers every nested combo: `grade-result run`'s directory walk is fully recursive from the given root, so grading `iteration-N` finds every combo's `<slug>/.../run-M` dirs beneath it in the same pass — no per-combo invocation needed.
5. **Aggregate, review, and report:**
   - Aggregate: `eval-skill aggregate-benchmark ../../result/<id>/iteration-N --skill-name <name> --cli=<claude|codex> --executor-model <model> --effort <effort>` (omit `--executor-model`/`--effort` when the combo didn't set one; `run-iteration`'s summary JSON prints the exact per-combo `aggregate_command`, ready to copy-paste).
   - Human review (optional, on demand — not a workspace artifact the default flow writes): `eval-skill generate-review` serves the interactive viewer; read `feedback.json` if the user reviews through it.
   - Verdict: `eval-skill grade-result --cli=<claude|codex> review ../../result/<id>/iteration-N --runbook ../../runbooks/<id>.yaml`. The gate verdict (pass / fail / inconclusive) is computed mechanically from `benchmark.json`; the headless reviewer contributes only the diagnosis and improvement suggestions (hypotheses), written to `review.json` + `review.md`.
   - Matrix runbooks: repeat aggregate + review per combo — each targets its nested `../../result/<id>/iteration-N/<slug>` dir directly, never the bare `iteration-N` root, which would mix every combo's models into one aggregate — then merge with `eval-skill matrix-report --workspace-base ../../result/<id>/iteration-N`; the runbook-level verdict is pass only if every executed combo passes.
   - Report: `eval-skill render-report --workspace-base ../../result/<id>/iteration-N --runbook ../../runbooks/<id>.yaml` writes `<workspace-base>/report.html` — one self-contained page combining the matrix summary (best lift/time/tokens/cost per combo, per-eval × combo lift grid, trigger results) with per-combo detail (runbook prompt + expected_output vs actual outputs, paired runs, per-run expectations, review verdict + suggestions).
6. Append the iteration to the workspace's `history.json`, including the concrete `cli`, `model`, and `effort` — a runbook run is a regression-mode entry like any other.

A Claude CLI run and a Codex CLI run of the same runbook are two separate result strata, never pooled or used as each other's regression baseline. Run the runbook once from each host when the skill ships to both platforms.

## Eval integrity rules

Non-negotiable, in every tier:

- **Agent fails the eval → fix the skill, never weaken the eval.**
- **An eval that passes without the skill measures nothing.** Flag it as non-discriminating; replace it.
- **Grade behavior and artifacts, not recitation.** A transcript that quotes the skill but produces the wrong output is a FAIL. See the grader-context policy in `agents/grader.md`.
- **Report raw counts.** Mean ± stddev on n < 5 is decoration. A delta within noise of the bar is "no evidence", not a pass (full small-N rules: `references/quality-standards.md` § Shipping bar).
- **Fixtures mirror reality.** A minimal input crafted so assertions happen to pass is the eval-side version of testing a mock.
- **Executors are blind.** Never include, or direct the executor toward, assertions/expected outputs/hypotheses/sibling-run artifacts (including the target's runbook — it carries the expectations).
- **A harness/infrastructure error is neither a pass nor a fail.** Repair and re-run; if unrepairable, the verdict is `inconclusive` and is never counted in a pass rate or a delta.
- **Every spawned run counts.** Re-running until an output passes and discarding the rest is fabrication.
- **Read-only default.** Never edit the target skill while an evaluation is in flight — a mid-run edit invalidates every paired comparison already spawned. Revision belongs to create-skill; the only exception is the description-optimization loop, and only when the user asks for it.

## Platform degradation

The primary path on any platform is the headless CLI driver (executor drivers live in the repo's src/eval-skill source tree, wired at src/eval-skill/composition/executors: `claude -p` / `codex exec` — same abstraction, one driver each). Degrade only when a capability is missing:

| Capability | CLI available (Claude Code / Codex) | No CLI, subagents available | No subagents (Claude.ai) | No display/headless |
|---|---|---|---|---|
| Tier 0 | subcommand | subcommand | subcommand | subcommand |
| Tier 1 | run-eval (`--cli=codex` in Codex; `--cli=claude` in Claude Code) | subagent trials | skip measurement; qualitative description review only | run-eval or subagent trials |
| Tier 2/3 | paired fresh CLI processes | paired subagents | run test prompts inline yourself, sequentially; skip baseline/benchmark; rely on human review | paired fresh CLI processes |
| Grading | grade-result (fresh CLI grader per run) | grader subagents | grade inline and disclose the author-as-grader conflict | grade-result |
| Review | viewer server | viewer server | present outputs in conversation | viewer `--static`; `report.html` |

Each degradation step weakens isolation — CLI processes can't see the conversation, subagents inherit the harness's skill registry, and inline self-testing makes the author the executor. Disclose the execution mode when reporting results.

## Bundled files

- `bin/eval-skill-<platform>` — compiled CLI binary, present only in a published package (§ CLI resolution; a dev checkout has no `bin/` and runs the repo's TypeScript source under Bun)
- `agents/grader.md` — assertion grader contract (binary, evidence-cited, meta-critique)
- `agents/comparator.md` — blind A/B judge (categorical verdicts, single-ordering-per-invocation)
- `agents/analyst.md` — post-hoc unblinded improvement analysis
- `agents/analyzer.md` — benchmark pattern analysis (measurement only)
- `references/quality-standards.md` — the normative rulebook with rule IDs and the shipping bar
- `references/scenario-design.md` — scenario doctrine for all tiers
- `references/schemas.md` — JSON contracts and the workspace layout
- `assets/eval_review.html` — trigger-query curation template

### `eval-skill` subcommands

- `validate-skill` — Tier 0 lint
- `init-runbook` — scaffolds a starter `runbooks/<id>.yaml` for an existing skill (mounts are `create-skill validate-mounts --fix`'s job instead; see the `init-eval-infra` skill, which choreographs both)
- `run-eval` — real-harness trigger measurement (headless CLI, explicit `--cli=codex` or `--cli=claude`; consumes `--runbook` or `--eval-set`; `--out PATH` persists the result as `trigger_results.json`)
- `freeze-inputs` — cross-platform input-hash manifest (`write`/`check`; shasum-compatible)
- `run-iteration` — Tier 2/3 batch orchestrator: one command per iteration, interleaved with-skill/baseline pairing, model×effort matrix expansion
- `run-behavioral` — hermetic single-run Tier 2/3 executor (sandbox population, copy-back, harness-failure quarantine); what `run-iteration` calls per run, also usable directly to repair or re-run one run
- `grade-result` — headless CLI grading (`run`: grading.json per run; `--runbook PATH` adds each run's `expected_output_comparison`) and gate verdict + improvement suggestions (`review`: review.json/review.md, gates from a runbook)
- `check-trace` — deterministic process assertions over a run's `events.jsonl` (`--ran/--not-ran/--order/--max-commands`)
- `run-loop`, `improve-description`, `generate-report` — description-optimization loop
- `aggregate-benchmark` — benchmark aggregation
- `matrix-report` — merges a matrix run's per-combo benchmark.json/review.json files into `<workspace-base>/matrix.md`
- `render-report` — renders a runbook iteration's benchmark.json, review.json, per-run timing.json/grading.json, and trigger_results.json (plus the runbook) into one self-contained `<workspace-base>/report.html`
- `generate-review` — human review UI server

Executor drivers (`claude -p`/`codex exec` process wrappers each subcommand calls into) live in the repo's src/eval-skill source tree (wired at src/eval-skill/composition/executors), not inside this skill directory.
