# `mutaprobe` — Design Specification (v1 — Lean & High-Signal)

**Date**: 2026-12-12  
**Status**: Approved  
**Repository**: `/Users/atulkarn/Desktop/mutaprobe`  
**Package Name**: `mutaprobe` (Node.js ≥ 20, TypeScript, MIT License)

---

## 1. Problem & Positioning

AI coding agents (Claude Code, Cursor, Codex, OpenCode) routinely ship pull requests with green CI and high line coverage while containing **hollow tests** — tests that mock the module under test, omit assertions, only check truthiness (`toBeDefined()`), or fail to break when core logic is inverted.

Existing 2026 diff-mutation tools (`mutantgate`, `killdiff`, `proofdiff`, `brakecheck`) rely on copying the repo into temporary shadow directories and cold-booting the test runner once per mutant, causing 15–60s latencies and noisy operator-flip false alarms. Meanwhile, slow Claude Code hooks (>500ms) get uninstalled within a week.

`mutaprobe` focuses ruthlessly on the **two highest-leverage wins** with minimal complexity:

1. **`<100ms` Static AI Test-Theater & Tampering Audit (`mutaprobe audit`)**: Runner-agnostic TypeScript/JavaScript AST check (works on Vitest, Jest, Node, Bun — zero config). Catches self-mocking, zero-assertion tests, deleted assertions, newly added `.skip`/`.only`, tautologies, and weak-only assertions. Fast enough to run safely inside a Claude Code `Stop` hook without adding noticeable latency.
2. **~50ms/Mutant Warm In-Process Vitest Schemata (`mutaprobe check`)**: Instruments changed source files *once* in memory using an `enforce: 'pre'` Vite `transform` plugin + `MagicString`, switches mutants via Vitest's native `vitest.provide('activeMutant', id)` / `inject('activeMutant')` API across a **single warm Vitest boot**, routes each mutant only to the tests that actually hit that line, and restricts mutations to the **8 highest-signal operators** (zero equivalent-mutant spam, zero disk writes, zero shadow copies).

> **Honest Scope Note (for README & reports)**: Mutation testing proves tests detect regressions against the code *as written*. It does not prove the spec itself was understood (if both code and tests share the same wrong assumption, mutants still die). `mutaprobe` pairs naturally with spec-first workflows like `/grill-me` or TDD.

---

## 2. Goals & Non-Goals (v1)

### Goals
- **Lean 4-command CLI (`npx mutaprobe`)**: `check`, `audit`, `init`, `mcp`.
- **100% runner-agnostic `<100ms` static audit** for all TS/JS repositories.
- **Native 1-boot Warm Schemata engine for Vitest** (`createVitest` + inline `enforce: 'pre'` Vite transform plugin + native `provide`/`inject` + per-test hit-map routing + `bail: 1`).
- **5 zero-friction integration surfaces** over one shared `runCheck()` / `runAudit()` core:
  1. CLI (`npx mutaprobe check`, `npx mutaprobe audit`, `npx mutaprobe init`)
  2. `<100ms` Claude Code `Stop` hook (runs static `audit` only when test files changed; opt-in `--mutate` flag for power users)
  3. Cross-harness `SKILL.md` (`npx skills add` for Claude Code, Cursor, Codex)
  4. Ultra-lean 2-tool stdio JSON-RPC 2.0 MCP server (`audit_tests`, `verify_diff`)
  5. 1-file GitHub Action (`action.yml`) with sticky Markdown PR report & CI gate
- **Reproducible benchmark script (`scripts/bench.ts`)** measuring warm in-memory schemata vs. shadow-copy per-mutant execution for the README.

### Non-Goals (v1)
- Jest/Python/Go/Rust mutation runner adapters (static `audit` already works on Jest/Node/Bun; additional mutation runner adapters plug into `RunnerAdapter` in v1.1+).
- Whole-repository mutation testing (always diff-scoped or `--files` scoped).
- LLM calls, cloud accounts, or API keys (100% deterministic and offline).
- Automatic code patching (outputs compact, actionable repair cards for developers and agents).

---

## 3. Lean Architecture & Module Boundaries (~10 Focused Files)

```
src/
├── core/
│   ├── types.ts              # Canonical data contracts (DiffSpan, MutantSite, TheaterFinding, CheckReport)
│   ├── diff-slicer.ts        # Parses `git diff -U0` into source vs test changed line spans
│   ├── theater-auditor.ts    # <100ms TS AST static audit (runner-agnostic, works on every TS/JS repo)
│   ├── mutant-planner.ts     # TS AST planner for the 8 highest-signal semantic & boundary operators
│   ├── schemata-emitter.ts   # MagicString single-pass in-memory schemata + sourcemap emitter
│   ├── orchestrator.ts       # Shared `runAudit()` and `runCheck()` coordinator (tiering, caps, scoring)
│   └── reporter.ts           # Compact Terminal, JSON, Markdown (PR comment), and Hook formatters
├── runners/
│   ├── adapter.ts            # `RunnerAdapter` interface + Vitest detection
│   ├── vitest-setup.ts       # Tiny injected setup file reading `inject('activeMutant')` + recording hits
│   └── vitest-adapter.ts     # Programmatic 1-boot `createVitest` warm schemata runner (~50ms/mutant)
├── integrations/
│   ├── cli.ts                # Zero-bloat CLI (`check`, `audit`, `init`, `mcp`)
│   ├── mcp-server.ts         # Ultra-lean 2-tool stdio JSON-RPC 2.0 MCP server (`audit_tests`, `verify_diff`)
│   ├── claude-hook.ts        # <100ms Stop hook (test-diff gated + tree-hash anti-loop state)
│   └── init.ts               # Safe, idempotent setup (`--claude-hook`, `--skill`, `--mcp`, `--gha`, `--all`)
├── skills/
│   └── mutaprobe/SKILL.md    # Cross-harness agent skill
└── index.ts                  # Public library entry point

action.yml                    # GitHub Action entrypoint
scripts/bench.ts              # Reproducible Warm Schemata vs Shadow-Copy benchmark (not in user CLI)
fixtures/vitest-app/          # Real Vitest TypeScript fixture project for e2e tests & benchmarks
```

Every `core/*` module is pure and unit-testable without spawning Vitest. Only `runners/vitest-adapter.ts` touches Vitest, and only `integrations/*` handle CLI/MCP/hook/file setup.

---

## 4. Core Pipeline & Rules

### 4.1 `diff-slicer`
- Modes: `working` (unstaged + staged vs `HEAD`), `staged`, `range` (`base..head`), or explicit `files: string[]`.
- Uses `git diff -U0 --no-color --diff-filter=AM` to collect added/modified lines for source files and added + deleted hunks for test files (needed for `ASSERTION_REMOVED_IN_DIFF`).
- Classifies test files (`*.test.*`, `*.spec.*`, `__tests__/**`) vs. source files (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`), excluding `.d.ts`, `dist/`, `build/`, `node_modules/`.

### 4.2 `theater-auditor` (`<100ms`, Static AST — Works on Every TS/JS Repo)
Uses `ts.createSourceFile` (syntax-only, no typechecker boot):

| Rule ID | Tier | Detection Logic |
|---|---|---|
| `SELF_MOCKING_TARGET` | `CRITICAL` | Test file calls `vi.mock(spec)` / `jest.mock(spec)` targeting the primary source module imported by the same test file (e.g. `auth.test.ts` mocking `./auth`). |
| `ZERO_ASSERTION_TEST` | `CRITICAL` | `it(...)` / `test(...)` block has zero assertion calls (`expect`, `assert`, `should`, `toThrow`, or helper matching `/assert\|expect\|verify\|check/i`). |
| `ASSERTION_REMOVED_IN_DIFF` | `CRITICAL` | Existing test file diff removes more assertion statements than it adds in the modified hunks. |
| `TEST_SKIPPED_OR_FOCUSED` | `CRITICAL` | Diff adds `.skip`, `.only`, `.todo`, `xit`, `xdescribe`, `fit`, or `fdescribe`. |
| `TAUTOLOGY_ASSERTION` | `CRITICAL` | `expect(true).toBe(true)`, `expect(x).toBe(x)` (identical normalized AST text), `expect(1).toEqual(1)`. |
| `WEAK_ASSERTION_ONLY` | `HIGH` | Every assertion in a test block is exclusively existence/non-throw (`toBeDefined`, `toBeTruthy`, `not.toThrow`, `toBeInstanceOf`) with no value or behavior check. |

### 4.3 `mutant-planner` (8 High-Signal Operators Only)
Auto-prunes non-behavioral subtrees before scanning: TypeScript type nodes, imports/exports, `console.*` / `logger.*` / `log.*` / `debug(...)`, string literals inside `new Error(...)` or JSX text.

| # | Operator ID | Tier | Example Transform |
|---|---|---|---|
| 1 | `GUARD_FORCE_TRUE` / `GUARD_FORCE_FALSE` | `CRITICAL` | `if (isAdmin(u))` → `if (true)` / `if (false)` |
| 2 | `EARLY_RETURN_DROP` | `CRITICAL` | `if (!ok) return null;` → skip early exit |
| 3 | `THROW_DROP` | `CRITICAL` | `throw new AuthError(...)` → no-op |
| 4 | `AWAIT_DROP` | `CRITICAL` | `await saveRecord(x)` → `saveRecord(x)` |
| 5 | `CATCH_SWALLOW` | `CRITICAL` | `catch (e) { handle(e); }` → `catch (e) {}` |
| 6 | `BOUNDARY_SHIFT` | `HIGH` | `<` ↔ `<=`, `>` ↔ `>=` |
| 7 | `EQUALITY_FLIP` | `HIGH` | `===` ↔ `!==`, `==` ↔ `!=` |
| 8 | `LOGICAL_OR_RETURN_FLIP` | `HIGH` | `&&` ↔ `||`, `!cond` → `cond`, `return true` ↔ `return false`, `a ?? b` → `a` |

- **Top-level tagging**: Expressions outside any function/method/arrow body are tagged `isTopLevel: true`.
- **Interactive cap**: Default `--max-mutants 30` (CI default `0` = unlimited), prioritizing `CRITICAL` operators first, balanced across changed files.
- **Deterministic ordering**: Files sorted lexicographically, mutants sorted by `(file, line, col, operatorId)` so repeated runs on unchanged code always produce identical counts and IDs.

### 4.4 `schemata-emitter` (`MagicString`)
- Single-pass `MagicString` rewrite preserving exact line numbers & sourcemaps, never writing to the user's repo.
- Expression mutant wrapper:
  ```ts
  (__MP_H__(7), globalThis.__MP_M__ === 7 ? (mutatedExpr) : (originalExpr))
  ```
- Statement mutant wrapper (`EARLY_RETURN_DROP`, `THROW_DROP`, `CATCH_SWALLOW`):
  ```ts
  if ((__MP_H__(8), globalThis.__MP_M__ !== 8)) { throw new AuthError("denied"); }
  ```
- `__MP_H__(id)` records hits only during baseline (`__MP_M__ === 0`), adding zero overhead during kill passes.

---

## 5. Warm Vitest Adapter (1-Boot, ~50ms/Mutant)

1. Boots Vitest once via `createVitest('test', { watch: false, bail: 0, coverage: { enabled: false }, ... }, { plugins: [mutaprobePrePlugin] })`:
   - `mutaprobePrePlugin` (`enforce: 'pre'`) intercepts `transform(code, id)` **only** for `changedSourceFiles` and returns `{ code, map }` from `schemata-emitter` (leaving TS/JSX stripping to Vite's native pipeline).
   - Prepends `vitest-setup.ts` to each project's `setupFiles`.
2. **Native `provide` / `inject` Switching (Zero Temp State Files)**:
   - Orchestrator calls `vitest.provide('mutaprobeActiveMutant', id)` (`0` for baseline, `mutant.id` for kill passes).
   - `vitest-setup.ts` reads `inject('mutaprobeActiveMutant')` into `globalThis.__MP_M__`, tracks the current test ID in `beforeEach`, and writes baseline `{ mutantId -> testIds[] }` hits into `task.meta.mutaprobeHits` (standard Vitest task metadata — works cleanly across pools without custom IPC files).
3. **Pass 1 (Baseline, `id = 0`)**: Runs related test files (`related: changedSourceFiles`, falling back to full project tests if none directly import the changed file).
   - If baseline fails → exits immediately with `BASELINE_FAILED` (`exit 3`).
   - Collects `hitMap: Map<number, TestRef[]>`. Any mutant with `0` hits is immediately marked `NO_COVERAGE` (`CRITICAL`, 0 extra runs).
4. **Pass 2 (Warm Kill Loop)**: Keeps the same Vitest instance & compiled transform cache warm. For each covered mutant `id`:
   - Calls `vitest.provide('mutaprobeActiveMutant', id)` (and `vitest.invalidateFile(mutant.file)` only if `mutant.isTopLevel` under `isolate: false`).
   - Runs **only** `coveringTests` (filtered by covering test files + `testNamePattern` with `bail: 1`).
   - Adaptive timeout `max(3000ms, baselineTestMs * 5)` → `KILLED_TIMEOUT`.
   - First failing test stops execution immediately → `KILLED` (`killedBy: TestRef`).
   - All covering tests pass → `SURVIVED`.
5. Disposes Vitest cleanly via `await vitest.close()`.

---

## 6. Scoring, Verdicts & Guardrails

### Test Truth Score
$$\text{TruthScore} = \begin{cases} 100 & \text{if } N_{\text{mutants}} = 0 \text{ and no theater smells} \\ \left\lfloor 100 \times \frac{N_{\text{killed}} + N_{\text{timeout}}}{N_{\text{total}}} \right\rfloor & \text{otherwise} \end{cases}$$

### Exit Codes
- `0` (`PASS` / `NO_EXECUTABLE_CHANGES`): No blocking findings (docs/types/config-only diffs return `0` in `<50ms`).
- `1` (`FAIL` — CLI/CI) / `2` (`BLOCK` — Claude Code Stop Hook): At least one `CRITICAL` theater smell, `NO_COVERAGE` critical branch, or `CRITICAL` surviving mutant (or `HIGH` survivor when `--strict` is set).
- `3` (`BASELINE_FAILED`): Existing tests fail before mutation.
- `4` (`CONFIG_ERROR`): Not a git repo, missing Vitest for `check`, or invalid CLI args.

### Anti-Silent-Skip Guarantee
Every report explicitly records `{ mode, baseRef, filesScanned, mutantsGenerated, mutantsTested, elapsedMs }` so reviewers and CI can tell the difference between *"0 mutants because only README changed"* vs. *"18/18 mutants killed in 1.9s"*.

---

## 7. Integration Surfaces

1. **CLI (`npx mutaprobe`)**:
   - `mutaprobe check [--base <ref>] [--staged] [--files <glob...>] [--max-mutants <n>] [--strict] [--format text|json|markdown] [--ci]`
   - `mutaprobe audit [--base <ref>] [--staged] [--format text|json]`
   - `mutaprobe init [--claude-hook] [--skill] [--mcp] [--gha] [--all]`
   - `mutaprobe mcp`
2. **Claude Code `Stop` Hook (`<100ms` by default)**:
   - Installed into `.claude/settings.local.json`.
   - Fast-exits `0` in `<30ms` if `git diff` touched no test files.
   - Runs static `audit` (`<100ms`) on changed tests; exits `2` with a compact `<25-line` repair block if `CRITICAL` theater smells are found.
   - Tracks `{ treeHash, blockCount }` in `.git/mutaprobe-hook-state.json` (max 2 blocks per unchanged tree) so it can never trap an agent in an infinite retry loop.
   - Optional `--mutate` flag lets power users opt into running warm mutation on `Stop`.
3. **Cross-Harness `SKILL.md` (`skills/mutaprobe/SKILL.md`)**:
   - Teaches Claude Code / Cursor / Codex to invoke `mutaprobe check` (or MCP `verify_diff`) right before finalizing a feature or PR and kill every `CRITICAL` surviving mutant.
4. **Ultra-Lean 2-Tool MCP Server (`mutaprobe mcp`, stdio JSON-RPC 2.0)**:
   - `audit_tests({ base?, staged? })` → `<100ms` static theater findings.
   - `verify_diff({ base?, staged?, maxMutants?, strict? })` → full warm schemata report with inline deterministic repair hint per survivor (zero extra tool schemas to bloat agent context).
5. **GitHub Action (`action.yml`)**:
   - Runs `mutaprobe check --ci --format json`, renders a clean Markdown report, and creates/updates a single sticky PR comment tagged `<!-- mutaprobe-report -->`.

---

## 8. Verification & Benchmark Plan

1. **Unit Tests (`tests/core/*.test.ts`)**: Golden AST fixtures for `diff-slicer`, `theater-auditor`, `mutant-planner`, `schemata-emitter`, `reporter`, and `claude-hook` anti-loop logic.
2. **E2E Fixture Tests (`fixtures/vitest-app/`)**: Real multi-file TypeScript Vitest repo with planted AI failure diffs (self-mocking, zero-assertion, deleted assertion, surviving auth-guard bypass, surviving boundary bug, uncovered branch, infinite-loop timeout, clean 100%-killed diff) testing CLI, MCP stdio JSON-RPC, and Stop hook end-to-end.
3. **Reproducible Benchmark (`scripts/bench.ts`)**: Compares `mutaprobe` Warm Schemata vs. naive shadow-copy per-mutant execution on `fixtures/vitest-app/` and logs exact wall-clock speedups for the GitHub README.
