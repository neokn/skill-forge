# eval-skill — Explicit Architecture contract

TypeScript, compiled by `bun build --compile` into the standalone
macOS/Windows binaries under `dist/` (`package.json`'s `build:eval-skill:*`
scripts, entry point `cli.ts`). The layout follows Herberto Graça's
**Explicit Architecture** (hexagonal + onion + clean, made concrete), and the
layer rules below are ENFORCED by `tests/architecture/dependency-rule.test.ts`
— a violating import fails the test suite, not a code review. The same test
also pins the root itself: `cli.ts` is the only TypeScript file allowed to
live directly under `src/eval-skill/`.

History, in one line: the flat Python-ported scripts were first layered
in place behind root-level re-export shims (to freeze the old
`bun <name>.ts` entry contract during the migration); once `cli.ts` became
the sole documented entry point the shims were dissolved into
`composition/` — each command's composition module now carries its wired
`main` directly.

## Layer map

```
src/eval-skill/
├── shared/                       # shared kernel: error types, tiny pure helpers
│   ├── errors.ts                 # UsageError, FileNotFoundError, TimeoutError
│   └── py.ts                     # pyRepr, pyTypeName (Python repr/type-name emulation)
├── core/                         # THE APPLICATION CORE — nothing here may touch Bun,
│   │                             # node:fs, process, or the network directly.
│   ├── domain/                   # Domain layer: pure functions/types, one file per command
│   └── application/
│       ├── ports/                # Driven-port INTERFACES the core needs the world to
│       │                         # implement: FileSystemPort, ProcessRunnerPort, IdsPort,
│       │                         # YamlPort, EnvironmentPort
│       ├── services/
│       │   ├── runbook.ts        # loadRunbook, parseSkillMd (over FileSystemPort/YamlPort)
│       │   └── executors/        # base/claude_cli/codex_cli/index driver logic, over
│       │                         # ProcessRunnerPort
│       └── use-cases/            # one file per command; functions take a `deps` parameter;
│                                 # never touch Bun/process/node:fs directly
├── adapters/
│   ├── primary/cli/commands/<name>.ts   # argv parsing → injected use-case → exit code.
│   │                                     # Each command hand-rolls its own arg parser and
│   │                                     # exports `createMain(deps)`; primary adapters
│   │                                     # never import composition or secondary adapters.
│   └── secondary/                       # driven adapters implementing the ports
│       ├── fs/node-file-system.ts        (node:fs, sync — mirrors the scripts' sync I/O)
│       ├── process/bun-process-runner.ts (Bun.spawn, JSONL streaming, timeouts)
│       ├── yaml/bun-yaml.ts              (Bun.YAML.parse)
│       ├── ids/crypto-ids.ts
│       └── env/system-environment.ts
├── composition/
│   ├── <name>.ts × 13            # one wiring module per command — see "The composition
│   │                             # convention" below
│   ├── executors/                # the wired executor drivers (canonical modules —
│   │   ├── base.ts               # see "Executors" below)
│   │   ├── claude_cli.ts
│   │   ├── codex_cli.ts
│   │   └── index.ts              # getExecutor + CLI_NAMES re-export
│   └── utils.ts                  # wired loadRunbook/parseSkillMd + pyRepr/pyTypeName
├── cli.ts                        # THE entry point (compiled-binary target) — the one
│                                 # named exception, see below
├── eval-viewer/                  # named exclusion: viewer.html asset + its generator
│                                 # (generate_review.ts, a ported flat script) — outside
│                                 # the layered tree and outside the dependency scan
└── ARCHITECTURE.md
```

## Dependency rules (mechanically enforced)

Root = `src/eval-skill/`. Enforced by
`tests/architecture/dependency-rule.test.ts` — every `.ts` file under the
root (minus `eval-viewer/`, see below) is scanned, static and dynamic
imports alike.

| From | May import |
|---|---|
| `shared/**` | `shared/**`, `node:path` |
| `core/domain/**` | `core/domain/**`, `shared/**`, `node:path` |
| `core/application/**` | `core/**`, `shared/**`, `node:path` |
| `adapters/primary/**` | `core/**`, `shared/**` (never `adapters/secondary`, never `composition`) |
| `adapters/secondary/**` | `core/**`, `shared/**`, `node:*`, `bun` (never `adapters/primary`) |
| `composition/**` | everything except the root |
| root (`cli.ts` only) | `composition/**`, **plus** the named carve-out `./eval-viewer/generate_review` |

Additional core purity rules (also mechanically enforced): files under
`core/` and `shared/` must not reference the `Bun.` or `process.` globals
and must not import any `node:*` module except `node:path` (pure,
deterministic string manipulation — treated as stdlib, not a capability).
The scan is a global/import-specifier grep, not a semantic effects check.

What that scan does NOT catch, and so is not mechanically enforced: clocks
(`Date.now()`, `performance.now()`) and timers (`setTimeout`) called
directly inside `core/`, and `console.*` calls made directly rather than
through a port. These are behavior-freeze holdovers from the flat scripts
this tree ports (e.g. `core/application/services/executors/base.ts`,
`core/application/use-cases/run_iteration.ts`) — carried over verbatim
rather than rewired onto a port, and called out as such in each affected
file's own doc comment.

Root cleanliness is a third mechanical rule: the only entries allowed
directly under `src/eval-skill/` are `cli.ts`, `ARCHITECTURE.md`, and the
five directories `shared/`, `core/`, `adapters/`, `composition/`,
`eval-viewer/`. A new command adds a composition module and a `cli.ts`
table row, never a root file.

### The named exception: `cli.ts`

`cli.ts` is the compiled binary's actual entry point (`bun build --compile`
targets it directly). Its `SUBCOMMANDS` table lazy-loads each command's
composition module (`() => import("./composition/run_iteration")`, etc.) so
that invoking one subcommand never pays the load cost of the others — the
composition module is what carries the fully-wired `main`. Its one reach
outside the layer table, `./eval-viewer/generate_review`, resolves into the
excluded `eval-viewer/` subtree (below) and is carved out by that exact
specifier, nothing broader.

### The named exclusion: `eval-viewer/`

`eval-viewer/` holds the human-review viewer asset (`viewer.html`, embedded
into compiled binaries) and its generator `generate_review.ts` — a ported
flat script that predates the layered tree and still mixes argv parsing,
file I/O, and HTML rendering in one file. It is excluded from the
dependency scan (the `walk()` skip) rather than granted layer rows;
decomposing it into the layers is tracked as follow-up work, not silently
pretended done.

## The composition convention

`composition/<name>.ts` is the ONE place a command's real wiring happens.
Each of the 13 command modules has the same shape, top to bottom:

1. **Adapter binding** — imports the real secondary adapters
   (`nodeFileSystem`, `bunProcessRunner`, …) and any sibling composition
   services it reuses (`./utils`, `./executors/*`).
2. **`deps` singleton** — the command's one mutable dependency object (see
   the contract below), plus bound wrapper functions with the original
   flat-script signatures (each reads the singleton at CALL time, never a
   snapshot).
3. **`<name>MainDeps`** — the wired use-case object for the CLI layer.
4. **CLI entry** — `main` built exactly once by injecting `<name>MainDeps`
   into the primary adapter's `createMain(deps)` factory (plain dependency
   injection at the wiring boundary; `adapters/primary/**` can never reach
   the real adapters itself, by construction), followed by

   ```ts
   if (import.meta.main) {
     process.exit(await main(process.argv.slice(2)));
   }
   ```

   which makes `bun src/eval-skill/composition/<name>.ts` runnable
   standalone. `import.meta.main` is only true when the file is the
   process's actual entry point — never for a module reached via `cli.ts`'s
   lazy `import()`.

`core/**` never holds a mutable "wiring slot" that composition writes into
later (a service-locator would let core code observe environment-specific
state through a side door, defeating the purity rule) — every wire-up lives
in `composition/**`.

`composition/utils.ts` is the shared runbook service wiring
(`loadRunbook`/`parseSkillMd` over the real fs/yaml adapters) plus
re-exported pure helpers (`pyRepr`/`pyTypeName`); command modules and tests
import it rather than re-wiring the service per command.

## Executors

`composition/executors/` holds the wired executor drivers — one module per
driver, exporting the original unprefixed surface (`deps`, `processEnv`,
`runTriggerQuery`, `behavioralCommand`, `extractUsage`, `renderTranscript`,
…) over the driver logic in `core/application/services/executors/`:

- `base.ts` — the wired base service (`launch`, `collectEvents`,
  `injectCandidateSkill`, `iterStreamEvents`, `waitForExit`).
- `claude_cli.ts` / `codex_cli.ts` — the two driver modules, each with its
  own mutable `deps` singleton.
- `index.ts` — `getExecutor("claude" | "codex")`, which returns the sibling
  driver module's **namespace object itself**.

That namespace-identity design is load-bearing:
`tests/executors_claude_cli.test.ts` pins `getExecutor("claude")`
`.toBe(cc)` where `cc` is `import * as cc from
".../composition/executors/claude_cli"` — module namespace objects are
unique per resolved file, so the function returning them must live beside
them. It is also the ONE production `getExecutor`: every command's `deps`
singleton (`run_behavioral`, `run_eval`, `grade_result`,
`improve_description`) binds this exact function, and the returned
namespaces structurally satisfy each command's narrower driver slice
(`BehavioralDriver`, `TriggerDriver`, `CallCliDriver`). Tests and
production therefore observe the same modules — patching `cc.deps.launch`
is seen by everything.

## `deps` singleton contract

Several commands export `export const deps = {...}` as an injection seam
that tests mutate directly — e.g. `tests/run_iteration.test.ts` saves
`runBehavioral.deps.executeRun`'s original value, swaps in a fake, and
restores it in `afterEach`. The composition modules ARE the import path
tests use, so the contract is direct:

- Each command's `deps` object is **one mutable singleton**, built once in
  `composition/<name>.ts` — the same object every consumer (tests, sibling
  composition modules, the command's own bound API) reads.
- Every internal call site reads `deps.<name>(...)` as a **fresh property
  lookup at call time** — never `const { foo } = deps` destructured at
  module load — so a test's patch is observed on the next call, not frozen
  at import time.
- New properties may be added to a `deps` object (e.g. `fs`, `env`,
  `collectEvents` on `run_behavioral`'s `deps`) as long as every
  pre-existing property name and default binding survives unchanged.

**Cross-module borrowing, concretely — `run_iteration` → `run_behavioral`**:
`composition/run_iteration.ts` imports `{ deps as runBehavioralDeps } from
"./run_behavioral"` and sets it as an added `runBehavioralDeps` property on
run_iteration's own `deps` object.
`core/application/use-cases/run_iteration.ts` then reads
`deps.runBehavioralDeps.executeRun(...)` late-bound, on every call — so
when a test does `runBehavioral.deps.executeRun = fake`,
`run_iteration`'s `deps.runBehavioralDeps` is a **reference** to that exact
same object, not a copy, and observes the fake immediately.
`tests/run_iteration.test.ts` patches both `runBehavioral.deps` and
`ri.deps` in the same test file — that dual patch is the acceptance test
for this whole contract.

**Self-seams — when a bound export needs an extra hop.** Most `deps`
properties (`getExecutor`, `mkdtemp`, `deriveMetrics`, …) are read as
`deps.<name>(...)` from *inside* the use-case's own body, so any caller of
the use-case automatically observes a patched property — the use-case
itself is the seam. `run_behavioral`'s `executeRun` is different: it is
**not** re-read from inside its own body (no self-recursion), so the plain
bound `executeRun` export always calls the real underlying logic directly,
regardless of what `deps.executeRun` currently holds. But the flat
script's own `main()` used to observe a *live* `deps.executeRun` read, and
`run_iteration` calls `runBehavioral.deps.executeRun(...)` expecting the
same liveness. To preserve that, `composition/run_behavioral.ts` builds
`main()` a *separate* small wrapper, `(options) => deps.executeRun(options)`
— a self-seam that re-reads the singleton's own property on every call —
rather than handing `main()` the plain `executeRun` export.
`composition/run_eval.ts` documents the same pattern for its
`parseSkillMd`/`findProjectRoot`/`runEval` trio.

## Ports / adapters inventory

5 port files, 5 port interfaces — trimmed to the subset the ported scripts
actually exercise (YAGNI; a later command needing a new capability adds a
method to the relevant port + adapter, not a parallel one). There is no
`ClockPort`/`OutputPort`/`LoggerPort`: the clock/timer/console calls the
core makes are direct, behavior-freeze holdovers (see "Dependency rules"
above), so no port was ever wired for them and none is kept around unused:

| Port | Interface(s) | Adapter |
|---|---|---|
| `ports/file-system.ts` | `FileSystemPort` (+ `StatsLike`/`DirentLike` structural helpers) | `secondary/fs/node-file-system.ts` → `nodeFileSystem` |
| `ports/process-runner.ts` | `ProcessRunnerPort` (+ `SpawnOptions`/`SpawnedProcess`) | `secondary/process/bun-process-runner.ts` → `bunProcessRunner` |
| `ports/yaml.ts` | `YamlPort` | `secondary/yaml/bun-yaml.ts` → `bunYaml` |
| `ports/ids.ts` | `IdsPort` | `secondary/ids/crypto-ids.ts` → `cryptoIds` |
| `ports/environment.ts` | `EnvironmentPort` | `secondary/env/system-environment.ts` → `systemEnvironment` |

`FileSystemPort` is sync throughout (mirrors the flat scripts' sync I/O —
artifact writes must stay ordered) **except** `sha256File`, its one async
method: `freeze_inputs`'s original `hash_file` streams a file through
`node:crypto`'s sha256 rather than reading it whole into memory, and
streaming is fundamentally async in `node:crypto`/`node:fs`'s streaming
APIs — so `sha256File` returns a `Promise<string>` while every other
method on the same interface is synchronous.

## Parity rules for ported modules

The pre-migration flat scripts (originally ported from the Python
`skills/eval-skill/scripts/*.py` originals) are the behavioral reference.
Every layer extraction MUST preserve, byte-for-byte:

1. **Flags** — identical names, defaults, required-ness, choices.
2. **stdio contract** — result JSON, where applicable, is the ONLY thing on
   stdout; progress and errors go to stderr, with the same prefixes
   (`ERROR:`, `HARNESS-FAILURE:`, `[ok]`, …).
3. **Exit codes** — each command's own 0/1/2 semantics, documented in its
   use-case/adapter doc comments.
4. **Artifacts** — file names, JSON field names, and formats are contracts
   (see `skills/eval-skill/references/schemas.md`).
5. **Error messages** asserted by `tests/*.test.ts` keep their exact
   wording. (One deliberate post-migration exception: `validate_skill`'s
   usage line now names the real entry point,
   `bun src/eval-skill/cli.ts validate-skill …`, because the flat path it
   used to print no longer exists.)
