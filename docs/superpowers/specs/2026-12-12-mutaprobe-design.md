# `mutaprobe` — Design Specification

**Date**: 2026-12-12  
**Status**: Draft for Review  
**Repository**: `/Users/atulkarn/Desktop/mutaprobe`  
**Package Name**: `mutaprobe` (Node.js ≥ 20, TypeScript, MIT License)

---

## 1. Problem & Positioning

AI coding agents (Claude Code, Cursor, Codex, OpenCode) routinely ship pull requests that pass CI with high line coverage while containing **hollow tests** — tests that mock the module under test, omit assertions, only check truthiness, or fail to break when core business logic is inverted.

Existing 2026 diff-mutation tools (`mutantgate`, `killdiff`, `proofdiff`, `brakecheck`) rely on copying the repository into temporary shadow directories and cold-booting the test runner once per mutant, causing 15–60s interactive latencies and noisy operator-flip false alarms.

`mutaprobe` solves both bottlenecks for **TypeScript / JavaScript (`Vitest` and `Jest`)** with two core innovations:

1. **Warm In-Process Mutant Schemata + Per-Test Hit-Map Routing**: Instruments changed source files *once* in memory using `MagicString` over TypeScript AST byte offsets — zero files written to disk, zero shadow repo copies. A single baseline pass records exactly which tests execute each mutant site (`mutantId -> Set<testId>`), and each covered mutant runs **only those covering tests** with fail-fast (`bail: 1`), cutting interactive runs to **~1–3 seconds**.
2. **Tiered Semantic Mutants + `<100ms` Static Test-Theater Audit**: Prioritizes high-signal semantic invariants (auth/guard drops, early-return inversions, dropped `await`, swallowed `catch` blocks, nullish guard removals) and AI test-theater smells (self-mocking, zero-assertion tests, deleted assertions, newly skipped tests), while auto-pruning non-behavioral code (types, imports, loggers, UI copy).

---

## 2. Goals & Non-Goals (v1)

### Goals
- **Fast local CLI (`npx mutaprobe`)** supporting working tree, staged changes, and git commit ranges (`--base main`).
- **Vitest adapter** (programmatic 1-boot warm loop via inline Vite `transform` plugin + setup hit tracker) and **Jest adapter** (warm transform cache + programmatic `runCLI` with targeted `--testNamePattern` + `--bail`).
- **Static Test-Theater Auditor** running in `<100ms` with zero test execution.
- **5 distribution surfaces** built on a single shared `runCheck()` engine:
  1. CLI (`check`, `audit`, `init`, `bench`)
  2. Claude Code `Stop` hook (`.claude/settings.local.json`) with anti-loop protection
  3. Cross-harness `SKILL.md` (Claude Code, Cursor, Codex)
  4. Stdio JSON-RPC 2.0 MCP server (`mutaprobe mcp`)
  5. GitHub Action (`action.yml`) with sticky PR Markdown report & CI gating
- **Reproducible benchmark suite (`bench/`)** comparing warm Mutant Schemata vs. shadow-copy per-mutant execution on real Vitest/Jest fixtures.

### Non-Goals (v1)
- Non-TS/JS languages (Python/Go/Rust adapters are designed for via `RunnerAdapter` & `LanguagePlanner` interfaces, deferred to v1.1+).
- Whole-repository mutation testing (always diff-scoped or explicitly file-scoped via `--files`).
- LLM-based mutant generation or LLM judges (v1 is 100% deterministic, offline, zero-API-key).
- Automatic code patching (reports structured repair cards so the developer or coding agent fixes the tests).

---

## 3. Architecture & Module Boundaries

```
src/
├── core/
│   ├── types.ts              # Canonical data contracts (DiffSpan, MutantSite, TheaterFinding, CheckReport)
│   ├── diff-slicer.ts        # Parses `git diff -U0` into source vs test changed line spans
│   ├── theater-auditor.ts    # <100ms TS AST static audit on changed test files
│   ├── mutant-planner.ts     # TS AST semantic + boundary mutant generator with noise pruning
│   ├── schemata-emitter.ts   # MagicString single-pass in-memory schemata + sourcemap emitter
│   ├── orchestrator.ts       # Shared `runCheck()` coordinator (tiering, caps, scoring, verdicts)
│   └── reporter.ts           # Terminal, JSON, Markdown (PR comment), and Hook-feedback formatters
├── runners/
│   ├── adapter.ts            # `RunnerAdapter` interface + runner auto-detection (`vitest` | `jest`)
│   ├── runtime-globals.ts    # Tiny injected hit-tracker & mutant-ID runtime helpers (`__M__`, `__H__`)
│   ├── vitest-adapter.ts     # Programmatic Vitest 1-boot warm schemata runner
│   └── jest-adapter.ts       # Programmatic Jest warm transform-cache targeted runner
├── integrations/
│   ├── cli.ts                # Commander-free lightweight CLI (`check`, `audit`, `init`, `mcp`, `bench`)
│   ├── mcp-server.ts         # Stdio JSON-RPC 2.0 MCP server (`audit_test_theater`, `verify_diff_mutants`, `explain_mutant_gap`)
│   ├── claude-hook.ts        # Stop-hook handler with tree-hash anti-loop state tracking
│   └── init.ts               # Safe, idempotent installers (`--claude-hook`, `--skill`, `--mcp`, `--gha`)
├── skills/
│   └── mutaprobe/SKILL.md    # Cross-harness agent skill
└── index.ts                  # Public library entry point

action.yml                    # GitHub Action entrypoint
bench/                        # Reproducible warm-schemata vs shadow-copy benchmark harness
fixtures/                     # Real Vitest & Jest fixture projects for end-to-end tests
```

Each core module is pure and independently testable without spawning a test runner. Only `runners/*` interact with Vitest/Jest, and only `integrations/*` handle CLI args, stdio JSON-RPC, hook I/O, or filesystem setup.

---

## 4. Core Data Flow & Contracts

### 4.1 `diff-slicer`
- Accepts mode: `working` (unstaged + staged vs `HEAD`), `staged`, `range` (`base..head`, e.g. `origin/main...HEAD`), or explicit `files: string[]`.
- Runs `git diff -U0 --no-color --diff-filter=AM` to extract added/modified line numbers per file, plus removed lines in test files (needed for `ASSERTION_REMOVED_IN_DIFF`).
- Classifies files using standard conventions (`*.test.*`, `*.spec.*`, `__tests__/**`) configurable via `.mutaproberc.json`.
- Filters to `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` (excluding `.d.ts` and generated/dist directories).

### 4.2 `theater-auditor` (`<100ms`, Static AST)
Scans changed test files with TypeScript's `ts.createSourceFile` (no full typechecker needed):

| Rule ID | Tier | Detection Logic |
|---|---|---|
| `SELF_MOCKING_TARGET` | `CRITICAL` | Test file calls `vi.mock(spec)` / `jest.mock(spec)` resolving to the primary source module imported by the same test file (e.g. `auth.test.ts` mocking `./auth`). |
| `ZERO_ASSERTION_TEST` | `CRITICAL` | `it(...)` / `test(...)` block contains zero assertion calls (`expect`, `assert`, `should`, `toThrow`, custom configured matchers) and no helper call matching `/assert|expect|verify|check/i`. |
| `ASSERTION_REMOVED_IN_DIFF` | `CRITICAL` | Diff removed one or more `expect(...)` / `assert.*` statements inside an existing test file without replacing them with an equal or greater assertion count in the same hunk. |
| `TEST_SKIPPED_OR_FOCUSED` | `CRITICAL` | Newly added `.skip`, `.only`, `.todo`, `xit`, `xdescribe`, `fit`, `fdescribe` in diff lines. |
| `TAUTOLOGY_ASSERTION` | `CRITICAL` | `expect(true).toBe(true)`, `expect(x).toBe(x)` (identical AST text), `expect(1).toEqual(1)`. |
| `WEAK_ASSERTION_ONLY` | `HIGH` | Every assertion in a test block is exclusively existence/non-throw (`toBeDefined`, `toBeTruthy`, `not.toThrow`, `toBeInstanceOf`) with no value, state, or side-effect check. |

### 4.3 `mutant-planner` (Tiered Semantic + Boundary Mutants)
Walks the TypeScript AST of each changed source file, intersecting node spans with changed lines:

- **Auto-Pruned Subtrees (never mutated)**:
  - Type nodes (`TypeNode`, `InterfaceDeclaration`, `TypeAliasDeclaration`, `EnumDeclaration` type-only positions)
  - `ImportDeclaration`, `ExportDeclaration`
  - Logger/debug calls (`console.*`, `logger.*`, `log.*`, `debug(...)`)
  - String literals inside `new Error(...)` messages or JSX text nodes
- **Generated Mutant Operators**:

| Category | Operator ID | Tier | Example Transform |
|---|---|---|---|
| Guard / Branch | `GUARD_FORCE_TRUE` / `GUARD_FORCE_FALSE` | `CRITICAL` | `if (isAdmin(u))` → `if (true)` / `if (false)` |
| Early Exit | `EARLY_RETURN_DROP` | `CRITICAL` | `if (!ok) return null;` → `{}` (skip early guard return) |
| Error / Throw | `THROW_DROP` | `CRITICAL` | `throw new AuthError(...)` → `undefined` |
| Async Safety | `AWAIT_DROP` | `CRITICAL` | `await saveRecord(x)` → `saveRecord(x)` |
| Error Handling | `CATCH_SWALLOW` | `CRITICAL` | `catch (e) { handle(e); }` → `catch (e) {}` |
| Null Safety | `NULLISH_FALLBACK_DROP` | `CRITICAL` | `a ?? fallback` → `a` |
| Boundary | `BOUNDARY_SHIFT` | `HIGH` | `<` ↔ `<=`, `>` ↔ `>=` |
| Equality | `EQUALITY_FLIP` | `HIGH` | `===` ↔ `!==`, `==` ↔ `!=` |
| Logical | `LOGICAL_OP_FLIP` / `NEGATION_DROP` | `HIGH` | `&&` ↔ `||`, `!cond` → `cond` |
| Return Value | `RETURN_BOOL_FLIP` / `RETURN_EMPTY` | `HIGH` | `return true` → `return false`; `return items` → `return []` |

- **Top-Level Tagging**: Nodes not enclosed inside a function, method, getter/setter, or arrow function are tagged `isTopLevel: true` so runner adapters know module invalidation is required.
- **Budget Prioritization**: When total mutants exceed `maxMutants` (default `30` interactive, `0`/unlimited in CI), `CRITICAL` mutants are selected first, evenly spread across changed files before `HIGH` mutants.

### 4.4 `schemata-emitter` (`MagicString`)
Given source text and `MutantSite[]` for a file:
- Resolves nested mutant sites cleanly (nested expressions wrap bottom-up via `MagicString.prependLeft` / `appendRight` so outer and inner mutants never corrupt each other's offsets).
- Emits a tiny runtime expression per expression mutant:
  ```ts
  (__MP_H__(7), globalThis.__MP_M__ === 7 ? (mutatedExpr) : (originalExpr))
  ```
- Emits a branch wrapper for statement-level mutants (`EARLY_RETURN_DROP`, `THROW_DROP`, `CATCH_SWALLOW`):
  ```ts
  if ((__MP_H__(8), globalThis.__MP_M__ !== 8)) { throw new AuthError("denied"); }
  ```
- Injects a 3-line header calling `globalThis.__MP_HIT__?.(id)` when `globalThis.__MP_M__ === 0` (zero overhead during mutant kill passes when `__MP_M__ !== 0`).
- Returns `{ code, map }` with exact source map preservation.

---

## 5. Warm Runner Adapters

### 5.1 `RunnerAdapter` Interface
```ts
export interface RunnerAdapter {
  readonly name: 'vitest' | 'jest';
  detect(cwd: string): Promise<boolean>;
  runBaseline(plan: SchemataPlan, options: RunnerOptions): Promise<BaselineResult>;
  runMutant(mutant: MutantSite, coveringTests: TestRef[], options: RunnerOptions): Promise<MutantOutcome>;
  dispose(): Promise<void>;
}
```

### 5.2 Vitest Adapter (1-Boot Warm Schemata)
1. Starts Vitest programmatically via `createVitest('test', { watch: false, bail: 0, ... })` while injecting:
   - An inline Vite plugin whose `transform(code, id)` checks `plan.filesByAbsPath.get(id)` and returns the pre-computed `schemata-emitter` `{ code, map }`.
   - A lightweight `setupFiles` module communicating via two ephemeral files in `os.tmpdir()` (`mutaprobe-<runId>.state` and `mutaprobe-<runId>.hits.ndjson`), which works identically across Vitest's `threads`, `forks`, and `vmThreads` pools without relying on private Vitest RPC internals:
     - In `beforeEach`, reads the 4-byte state file to set `globalThis.__MP_M__` and sets `globalThis.__MP_ACTIVE_TEST__ = { file, fullName }`.
     - During baseline (`__MP_M__ === 0`), flushes recorded `mutantId -> testId` hits to the NDJSON hits file in `afterAll`.
2. **Baseline Pass (`__MP_M__ = 0`)**: Resolves related test files via Vitest's module dependency graph (falling back to project test files if no graph match) and executes them once.
   - If baseline fails → returns `status: 'BASELINE_FAILED'` and disposes cleanly.
   - Builds `hitMap: Map<number, TestRef[]>`. Any mutant with `hitMap.get(id).length === 0` is immediately scored `NO_COVERAGE` (counts as `CRITICAL` gap; 0 extra test runs).
3. **Warm Kill Loop**: Keeps the Vitest server & transformed module graph alive. For each covered mutant `id`:
   - If `mutant.isTopLevel`, invalidates the file in `vitest.vite.moduleGraph`.
   - Writes `String(id)` to the control state file (`<0.05ms`).
   - Runs **only** `coveringTests` (filtered by test file + `testNamePattern` with `bail: 1`).
   - Adaptive timeout `max(3000ms, baselineTestMs * 5)` → timeout scores `KILLED_TIMEOUT`.
   - First failing assertion immediately halts the mutant run and scores `KILLED` (recording `killedBy: TestRef`).
   - If all covering tests pass → scores `SURVIVED`.

### 5.3 Jest Adapter (Warm Transform Cache + Targeted Routing)
1. Auto-detects Jest config (`jest.config.*` or `package.json#jest`).
2. Writes a minimal ephemeral config wrapper in `os.tmpdir()` (never modifying user repo files) that:
   - Wraps the project's existing JS/TS transformer (`ts-jest`, `@swc/jest`, `babel-jest`) so changed source files pass through `schemata-emitter` **once** into Jest's persistent transform cache.
   - Injects a tiny `setupFilesAfterEnv` hit-tracker + custom JSON reporter communicating via temp IPC file.
3. **Baseline Pass (`__MP_M__ = 0`)**: Runs `findRelatedTests` for changed source files once to confirm green baseline and record `{ mutantId -> TestRef[] }`.
4. **Targeted Kill Loop**: Dispatches covered mutants across a bounded worker pool (`--concurrency`, default `Math.min(4, cpus)`), passing `MUTANT_ID=<id>`, exact covering test file paths, `--testNamePattern`, `--bail`, and `--cache` so TypeScript is never re-compiled.

---

## 6. Scoring, Verdicts & Error Handling

### Test Truth Score
$$\text{TruthScore} = \begin{cases} 100 & \text{if } N_{\text{mutants}} = 0 \text{ and no theater smells} \\ \left\lfloor 100 \times \frac{N_{\text{killed}} + N_{\text{timeout}}}{N_{\text{total}}} \right\rfloor & \text{otherwise} \end{cases}$$

### Verdict & Exit Codes
- `0` (`PASS`): Zero `CRITICAL` theater smells, zero `NO_COVERAGE` critical branches, zero `CRITICAL` surviving mutants (and in `--strict` mode, zero `HIGH` survivors).
- `1` (`FAIL` — CLI/CI) / `2` (`BLOCK` — Claude Code Stop Hook): At least one blocking finding.
- `3` (`BASELINE_FAILED`): Existing test suite fails before any mutation is applied.
- `4` (`CONFIG_ERROR`): Unsupported runner, not a git repo, or invalid flags.

### Reliability Guardrails
- **No executable changes**: Docs, CSS, lockfiles, or type-only diffs exit `0` in `<50ms` (`NO_EXECUTABLE_CHANGES`).
- **Baseline flake verification**: If a mutant run fails in a test unrelated to the mutant's file or throws a runner-crash error, re-verifies with `__MP_M__ = 0`; if clean run also fails, classifies as `INCONCLUSIVE` rather than falsely claiming `KILLED`.
- **Stop Hook Anti-Loop**: Persists `{ treeHash, blockCount }` in `.git/mutaprobe-hook-state.json` (gitignored / inside `.git`). If Claude triggers `Stop` twice with the same `treeHash` (or hits `maxHookBlocks: 2` in one session), prints a concise warning and exits `0` so the human takes over instead of looping forever.

---

## 7. Integration Surfaces

### 7.1 CLI (`npx mutaprobe`)
- `mutaprobe check [--base <ref>] [--staged] [--files <glob...>] [--runner vitest|jest] [--max-mutants <n>] [--strict] [--format text|json|markdown] [--ci]`
- `mutaprobe audit [--base <ref>] [--staged] [--format text|json]` (`<100ms` static theater scan only)
- `mutaprobe init [--claude-hook] [--skill] [--mcp] [--gha] [--all]`
- `mutaprobe mcp` (starts stdio JSON-RPC 2.0 server)
- `mutaprobe bench [--fixture <path>]` (runs reproducible Warm Schemata vs. Shadow-Copy timing comparison)

### 7.2 MCP Server Tools (`mutaprobe mcp`)
1. `audit_test_theater({ base?: string, staged?: boolean })` → returns structured `TheaterFinding[]` (`<100ms`).
2. `verify_diff_mutants({ base?: string, staged?: boolean, maxMutants?: number, strict?: boolean })` → runs full schemata check and returns `CheckReport` (truth score, survivors with `file:line`, original vs mutated code, covering tests).
3. `explain_mutant_gap({ file: string, line: number, operatorId: string })` → deterministic AST context + concrete assertion hint (e.g., *"Guard `if (!user.isAdmin)` at `src/auth.ts:42` survived removal. Add a test calling `deleteWorkspace` with `user.isAdmin = false` asserting a rejected error / 403 response."*).

### 7.3 Claude Code `Stop` Hook & `SKILL.md`
- `mutaprobe init --claude-hook` registers a non-destructive `Stop` hook in `.claude/settings.local.json` invoking `npx --no-install mutaprobe check --hook` (or resolved local/global bin).
- On `exit 2`, prints a compact `<40-line` agent-optimized repair block so Claude immediately fixes the exact weak test without wasting context tokens.
- `skills/mutaprobe/SKILL.md` ships inside the repo for `npx skills add <owner>/mutaprobe` (Claude Code, Cursor, Codex).

### 7.4 GitHub Action (`action.yml`)
- Composite action accepting inputs: `base-ref` (default `github.base_ref`), `strict` (default `false`), `max-mutants` (default `0`), `comment` (default `true`).
- Runs `mutaprobe check --ci --format json`, renders Markdown PR card, and creates/updates a single sticky PR comment tagged `<!-- mutaprobe-report -->`.

---

## 8. Testing & Benchmark Verification Strategy

1. **Unit Tests (`tests/core/*.test.ts`)**:
   - `diff-slicer`: unstaged, staged, range, renamed files, test-vs-source classification.
   - `theater-auditor`: every smell rule (positive + negative cases, ensuring valid custom assertion helpers aren't false-flagged).
   - `mutant-planner`: every semantic & boundary operator, nested expressions, top-level tagging, noise pruning (loggers/types/imports).
   - `schemata-emitter`: valid TypeScript/JS output, nested mutant isolation, source-map line accuracy, zero mutation when `__MP_M__ === 0`.
2. **End-to-End Fixture Repos (`fixtures/vitest-app`, `fixtures/jest-app`)**:
   - Real multi-file TypeScript apps with planted AI-generated PR diffs covering: self-mocked unit tests, assertionless tests, surviving auth-guard bypass, surviving boundary bug, uncovered branch, infinite-loop timeout mutant, and clean 100%-killed PR.
   - Automated tests verify CLI exit codes, JSON/Markdown output, MCP stdio JSON-RPC round-trips, and Stop-hook anti-loop behavior.
3. **Reproducible Benchmark Suite (`bench/`)**:
   - Runs identical diffs on fixture repos comparing:
     - **Baseline A**: Naive shadow-copy per-mutant execution (copy repo + cold boot per mutant).
     - **Baseline B**: `mutaprobe` Warm Schemata + Per-Test Hit-Map Routing.
   - Outputs wall-clock time, speedup factor, mutants/sec, and exact reproduction commands for the GitHub README.
