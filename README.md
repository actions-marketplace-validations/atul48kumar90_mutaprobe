# mutaprobe

[![npm version](https://img.shields.io/npm/v/mutaprobe?color=orange)](https://www.npmjs.com/package/mutaprobe)
[![CI](https://github.com/atul48kumar90/mutaprobe/actions/workflows/ci.yml/badge.svg)](https://github.com/atul48kumar90/mutaprobe/actions/workflows/ci.yml)
[![GitHub Marketplace](https://img.shields.io/badge/GitHub%20Marketplace-mutaprobe-blue?logo=github)](https://github.com/marketplace/actions/mutaprobe)
[![Glama MCP](https://glama.ai/mcp/servers/atul48kumar90/mutaprobe/badges/score.svg)](https://glama.ai/mcp/servers/atul48kumar90/mutaprobe)
[![License: MIT](https://img.shields.io/npm/l/mutaprobe)](https://github.com/atul48kumar90/mutaprobe/blob/main/LICENSE)

**Sub-second diff-scoped Mutant Schemata & AI test-theater detector for Vitest, Node (`node:test`), Bun (`bun test`), Jest, Python (`pytest`/`unittest`), monorepos, SARIF Code Scanning, and coding agents.**

AI coding agents (Claude Code, Cursor, Codex, Antigravity, Copilot) love green checkmarks. They routinely ship tests that mock the module under test, omit or weaken assertions, echo back stubbed mock values, or stay green even when you delete an authorization check.

`mutaprobe` proves your diff's tests actually catch bugs — **without copying your repo to temp directories, without modifying files on disk, and without LLM API calls**:

1. **`<100ms` Static AI Test-Theater Audit (`mutaprobe audit`)** — Runner-agnostic TypeScript/JS & Python AST audit (Vitest, Jest, Node, Bun, Python `pytest`/`unittest`, Mocha, AVA, uvu, Playwright, Supertest). Catches self-mocking (`vi.mock`, `jest.mock`, `mock.module`, `@patch`), zero-assertion tests, deleted/weakened/commented assertions, swallowed errors, skips, tautologies, mock-echo/mock-only tests, snapshot-only tests, and weak assertions.
2. **Diff-Scoped Mutant Schemata (`mutaprobe check`)** — Auto-detects **Vitest 1–5** (1-boot in-process Vite `load()` + `provide`/`inject` on Vitest 3+, with automatic local CLI fallback on Vitest 1–2), **Node (`node:test`)**, **Bun (`bun test`)**, **Jest** (warm temp transform cache + `--runTestsByPath` + multi-file `--bail` batching), **Python (`pytest`/`unittest`)** (stdlib `ast` + `sys.meta_path` in-memory loader), and **pnpm/npm/yarn/Turbo/Nx monorepos** — with incremental `.git/mutaprobe-cache.json` caching, **SARIF 2.1.0** inline PR annotations, and **PR Truth Score ratcheting**.

---

## Measured Speed (`npm run bench`)

Measured locally on `fixtures/vitest-app` (18 deduplicated mutants across `pricing.ts` and `auth.ts`, Node v23, Vitest 3.2):

| Strategy | Total Time | Per Mutant | Temp Copies | Disk Writes | Result |
|---|---:|---:|---:|---:|---|
| Shadow-copy + cold Vitest boot | 6,696 ms | 372 ms | 18 | 18 | 10 killed, 8 survived |
| **`mutaprobe` Warm Schemata (1-boot)** | **1,327 ms** | **74 ms** | **0** | **0** | **10 killed, 3 survived, 5 uncovered (0 ms)** |

**5.0× faster** even on a 4-file repo — and the speedup grows with repository size because `mutaprobe` never copies files or cold-boots Vitest per mutant.

### Real-World OSS Validation (50 Repos: Vitest 1.6 – 5.1, Node, Bun, Jest 30, Python)

End-to-end verified across **50 open-source repositories** spanning Vitest 1–5, React/jsdom, Vite macro plugins, AST parsers, `node:test`, `bun test`, Jest 30, Python `unittest`/`pytest`, Tape, AVA, and uvu (including SARIF 2.1.0, baseline ratchet, incremental `.git/mutaprobe-cache.json` cache hits, and zero disk writes):

| Repository | Ecosystem / Runner | Result | Cold → Cached |
|---|---|---|---:|
| `unjs/defu` | TS · Vitest 4.x | 6/8 killed (75%) — caught untested `__proto__` guard | 1.6 s → 597 ms |
| `unjs/ufo` | TS · Vitest 4.x | 8/8 killed (100%) | 4.7 s → 1.4 s |
| `unjs/scule` | TS · Vitest 1.6 (auto-fallback) | 6/8 killed (75%) | 5.4 s → 1.4 s |
| `ianstormtaylor/superstruct` | TS · Vitest 2.x (global CLI fallback) | 6/8 killed (75%) | 10.5 s → 4.4 s |
| `immerjs/immer` | TS · Vitest 3.2 + Vite 6 | 6/6 killed (100%) | 9.0 s → 6.6 s |
| `pmndrs/zustand` | React + jsdom · Vitest 5.1 | 8/8 killed (100%) | 13.6 s → 6.4 s |
| `jshttp/content-type` | TS · Vitest 5.1 | 8/8 killed (100%) | 1.1 s → 303 ms |
| `ai/nanoid` | JS (ESM) · `node:test` | 8/8 killed (100%) | 3.3 s → 1.0 s |
| `fastify/fastify-cookie` | JS (CJS) · `node:test` | 8/8 killed (100%) | 1.7 s → 790 ms |
| `fastify/fast-content-type-parse` | JS · `node:test` | 8/8 killed (100%) | 1.5 s → 531 ms |
| `elysiajs/elysia-jwt` | TS · `bun test` | 6/8 killed (75%) | 486 ms → 152 ms |
| `elysiajs/elysia-bearer` | TS · `bun test` | 4/6 killed (66%) | 369 ms → 129 ms |
| `gvergnaud/ts-pattern` | TS · Jest 30 (warm transform cache) | 7/8 killed (87%) | 7.9 s (3.0× faster) |
| `more-itertools/more-itertools` | Python · `unittest` (0 disk writes) | 6/8 killed (75%) | 33.8 s → 4.2 s |
| `tartley/colorama` | Python · `unittest` (relative imports) | 2/2 killed (100%) | 538 ms → 255 ms |
| `pallets/markupsafe` | Python · `mutaprobe audit` | 0 theater findings | 41 ms |
| `pallets/itsdangerous` | Python · `mutaprobe audit` | 0 theater findings | 38 ms |
| `lukeed/klona` | JS · uvu (`mutaprobe audit`) | 0 theater findings | 5 ms |

---

## Quickstart

```bash
# Run static test-theater audit + warm Mutant Schemata (Vitest, Node, Bun, Jest, Python) on your current git diff
npx mutaprobe check

# Run <100ms runner-agnostic static test-theater audit only (works on any TS/JS or Python test runner)
npx mutaprobe audit

# One-command setup for Claude Code Stop hook, cross-harness SKILL.md, MCP config, and GitHub Action
npx mutaprobe init --all

# Require new tests to fail when the production diff is reverted
npx mutaprobe prove-red --base origin/main
```

### Example Output

```text
mutaprobe FAIL  score=33%  mutants=1/3 killed (1 survived, 1 uncovered)  theater=1  time=355ms

Test-Theater Findings:
  [HIGH] tests/auth.test.ts:5  WEAK_ASSERTION_ONLY
    Test only asserts existence/non-throw (e.g. toBeDefined, not.toThrow) without checking concrete values or behavior.

Surviving / Uncovered Mutants:
  [CRITICAL] NO_COVERAGE  src/auth.ts:16  (THROW_DROP)
    - throw new Error('Forbidden');
    + {}
    fix: Error `throw new Error('Forbidden');` survived removal — add a test triggering the failure path and assert it throws/rejects.
  [CRITICAL] SURVIVED  src/auth.ts:18  (AWAIT_DROP)
    - await repo.remove(workspaceId)
    + repo.remove(workspaceId)
    fix: Dropping `await` on `repo.remove(workspaceId)` went unnoticed — assert on the resolved value or post-await state.
```

---

## Integrations

### 1. Zero-Prompt Auto-Rules & Stop Hooks (All 5 Major Coding Agents)

**Global install (once on your machine — works automatically across every repo without installing per project):**
```bash
npm install -g mutaprobe
mutaprobe init --global             # Installs into ~/.cursor, ~/.claude, ~/.codex, ~/.agents
# Add --mutate if you also want Mutant Schemata inside Stop hooks:
mutaprobe init --global --mutate
```

**Or per-repository install (commits team rules + CI gate into one repo):**
```bash
npx mutaprobe init --all            # Wires all 5 agents + always-on rules + SKILL.md + MCP + GitHub Action
npx mutaprobe init --all --mutate   # Also enables mutation testing automatically inside Stop hooks

# Or install per agent:
npx mutaprobe init --claude         # Claude Code (.claude/settings.local.json + .claude/rules/mutaprobe.md + .mcp.json)
npx mutaprobe init --cursor         # Cursor (.cursor/hooks.json + .cursor/rules/mutaprobe.mdc + .mcp.json)
npx mutaprobe init --codex          # OpenAI Codex CLI (.codex/hooks.json + .codex/config.toml)
npx mutaprobe init --antigravity    # Google Antigravity (.agents/hooks.json + .agents/mcp_config.json)
npx mutaprobe init --copilot        # GitHub Copilot (.github/hooks/mutaprobe.json + .github/instructions/mutaprobe.instructions.md + .mcp.json)
```
- Fast-exits in `<30ms` when no test files were modified (never slows down normal chat turns).
- Installs always-applied rule/instruction files (`.cursor/rules/mutaprobe.mdc`, `.claude/rules/mutaprobe.md`, `.github/instructions/mutaprobe.instructions.md`) so Cursor, Claude Code, and GitHub Copilot proactively call `verify_diff` / `mutaprobe check` without needing to be prompted.
- Speaks each harness's native Stop-hook protocol:
  - **Cursor**: `{ "followup_message": "..." }` (`loop_limit: 2`)
  - **OpenAI Codex CLI & GitHub Copilot CLI**: `{ "decision": "block", "reason": "..." }`
  - **Claude Code CLI & Google Antigravity**: `exit 2` + compact stderr repair block
- Never hijacks user-aborted turns, and includes a `.git/mutaprobe-hook-state.json` anti-loop guard (max 2 blocks per unchanged tree).
- Pass `--mutate` to `init` if you also want Mutant Schemata to run automatically on every agent stop.

### 2. MCP Server (Claude Code, Cursor, Codex, OpenCode)
```bash
npx mutaprobe init --mcp
```
Exposes **only 2 lean tools** (minimal context token footprint):
- `audit_tests` — `<100ms` static AST theater check
- `verify_diff` — diff-scoped Mutant Schemata (auto-detects Vitest, Node, Bun, Jest, Python, and monorepos) + incremental cache + targeted repair hints

Browse the MCP tools, check its quality score, or test online with [MCP Inspector](https://glama.ai/mcp/inspector) on the [Glama MCP Server listing](https://glama.ai/mcp/servers/atul48kumar90/mutaprobe).

### 3. Cross-Harness Agent Skill
```bash
npx mutaprobe init --skill
# Or install globally via the skills CLI:
npx skills add atul48kumar90/mutaprobe -g -y
```
Installs `.agents/skills/mutaprobe/SKILL.md` so Claude Code, Cursor, and Codex know to verify their tests before finishing a task.

### 4. GitHub Action (Sticky PR Comment + SARIF Inline Annotations + PR Ratchet)
```bash
npx mutaprobe init --gha
```
Or reference the moving `@v0` major tag (or pinned `@v0.4.1`) in `.github/workflows/mutaprobe.yml` (add `security-events: write` when `upload-sarif: 'true'`):
```yaml
- uses: atul48kumar90/mutaprobe@v0
  with:
    runner: 'auto'
    strict: 'false'
    comment: 'true'
    upload-sarif: 'true'          # Inline surviving-mutant annotations via GitHub Code Scanning
    baseline-file: '.mutaprobe-baseline.json'
    ratchet: 'true'               # Optional: only block on score regression + critical theater
    prove-red: 'false'            # Optional: verify new tests fail on base commit
    guard: 'false'                # Optional: fail if previously killed mutants lose coverage
```
Posts and updates a single sticky `<!-- mutaprobe-report -->` PR comment with **Test Truth Score** (plus baseline delta), **Test-Theater Findings**, and **Surviving / Uncovered Mutants**, optionally uploads **SARIF 2.1.0** inline PR diff annotations, and fails CI on `CRITICAL` findings or score regressions.

---

## Verification & Integrity Gates (v0.4)

- **Differential Red Proof (`prove-red` / `--prove-red`)**: Checks out `--base <ref>` in a temporary git worktree to verify newly added or edited tests fail when the production diff is reverted. Rejects compile/import-only errors (`buildOnly`) as non-proof.
- **Baseline Kill Guard (`guard --baseline <path>` / `--guard`)**: Tracks location-agnostic fingerprints of previously killed mutants and fails if test changes drop protection on any guarded mutant, even when surrounding line numbers shift.
- **HEAD Run Stamp (`--stamp` & `stamp --require`)**: Writes `.git/mutaprobe-stamp.json` bound to the `HEAD` commit SHA and clean worktree digest so CI or pre-push checks can verify an unskipped passing `HEAD` run (enforced automatically by `action.yml`).
- **Per-Scope Score Thresholds & Test Exclusions (`.mutaprobe.json`)**: Enforce stricter Test Truth Score minimums on critical modules (up to 200 rules) and optionally exclude non-unit tests (such as integration or docs suites) from runner execution:
  ```json
  {
    "scopes": [
      { "include": "src/auth/**", "minScore": 90 },
      { "include": "src/billing/*.ts", "minScore": 80 }
    ],
    "testExclude": [
      "tests/integration/**",
      "tests/test_docs.py"
    ]
  }
  ```
- **Kill Confirmation, Diff-Coverage Gate & Harness Integrity (`VOID`)**: Re-runs killed mutants to flag non-deterministic `FLAKY_KILL` results (`--no-confirm-kills` to skip), fails fast when changed executable lines have zero test hits (`NO_COVERAGE`), and runs a harmless control mutant so harness failures without active mutations emit `VOID` (exit `5`) instead of a false pass.
- **Single-File HTML Report (`--format html`)**: Renders a self-contained HTML survivor and theater report for local inspection or CI artifacts.

---

## What It Checks (Zero-Noise Tiering)

### Static Test-Theater Audit (`<100ms`, TS/JS & Python)
- `SELF_MOCKING_TARGET` (`CRITICAL`) — test mocks the subject module it imports to test (`vi.mock('./auth')`, `jest.mock`, `mock.module`, `@patch("auth...")`)
- `ZERO_ASSERTION_TEST` (`CRITICAL`) — `it`/`test`/`def test_*` executes code with zero assertions (respects custom `assert*`/`verify*`/`check*` helpers)
- `ASSERTION_REMOVED_IN_DIFF` (`CRITICAL`) — diff removes more assertions than it adds
- `ASSERTION_WEAKENED_IN_DIFF` (`CRITICAL`) — diff downgrades strong value/error assertions (`toEqual`, `toThrow('...')`) into weak existence/non-throw checks (`toBeDefined`, `not.toThrow`)
- `COMMENTED_OUT_ASSERTION` (`CRITICAL`) — diff comments out `// expect(...)` / `# assert ...` checks
- `SWALLOWED_ERROR_IN_TEST` (`CRITICAL`) — empty or console/print-only `catch {}` / `except: pass` block inside a test swallows thrown errors
- `TEST_SKIPPED_OR_FOCUSED` (`CRITICAL`) — newly added `.skip`, `.only`, `.todo`, `xit`, `fit`, `@pytest.mark.skip`, `@unittest.skip`
- `TAUTOLOGY_ASSERTION` (`CRITICAL`) — `expect(true).toBe(true)`, `expect(x).toEqual(x)`, `assert True`, `assert x == x`
- `TEST_NODE_REMOVED_IN_DIFF` (`CRITICAL`) — test case or test file deleted in the diff
- `TIMEOUT_WIDENED_IN_DIFF` (`CRITICAL`) — diff increased a test timeout (`vi.setTimeout`, `jest.setTimeout`, per-test timeout, `@pytest.mark.timeout`)
- `RETRY_ADDED_IN_DIFF` (`CRITICAL`) — diff added or raised retries (`{ retry: n }`, `jest.retryTimes`, `@pytest.mark.flaky`)
- `XFAIL_ADDED_IN_DIFF` (`CRITICAL`) — diff marked a test as an expected failure (`test.fails`, `it.failing`, `@pytest.mark.xfail`, `@unittest.expectedFailure`)
- `WEAK_ASSERTION_ONLY` (`HIGH`) — test only checks `toBeDefined` / `toBeTruthy` / `not.toThrow` / `is not None`
- `MOCK_ONLY_ASSERTION` (`HIGH`) — test only checks `toHaveBeenCalled*` / `assert_called*` without asserting return values or state
- `MOCK_ECHO_ASSERTION` (`HIGH`) — test only asserts a mocked dependency returned its own hardcoded `mockReturnValue`/`mockResolvedValue` stub
- `SNAPSHOT_ONLY_ASSERTION` (`HIGH`) — test only relies on `toMatchSnapshot*` without explicit behavioral expectations
- `SNAPSHOT_OR_GOLDEN_UPDATED_IN_DIFF` (`HIGH`) — diff modified a snapshot or golden fixture file

### 11 High-Signal Mutant Operators (Diff-Scoped Mutant Schemata)
Auto-prunes types, imports, comments, `console.*`/`logger.*`/`metrics.*`/`telemetry.*`, `new Error(...)` message strings, TypeScript exhaustive `never` branches, and equivalent fast-paths (`if (a === b) return 0;`, `cache.has(k)` cache hits), and auto-downgrades runtime/env feature guards (`typeof process`, `typeof window`, `process.versions.*`) and `// fast-path` annotated shortcuts from `CRITICAL` to `HIGH`. Use `// mutaprobe-ignore` / `// mutaprobe-ignore-next-line` (or `# mutaprobe-ignore-next-line` in Python) for any custom equivalent fast-path:
- **`CRITICAL` (blocks by default)**: `GUARD_FORCE_TRUE/FALSE`, `EARLY_RETURN_DROP`, `THROW_DROP`, `AWAIT_DROP`, `CATCH_SWALLOW`, `ASYNC_PROMISE_DROP` (`Promise.all`→`Promise.allSettled`, `.catch(...)` removal)
- **`HIGH` (warns by default; blocks with `--strict`)**: `BOUNDARY_SHIFT` (`<`↔`<=`, `>`↔`>=`), `EQUALITY_FLIP` (`===`↔`!==`, `==`↔`!=`), `LOGICAL_OR_RETURN_FLIP` (`&&`↔`||`, `and`↔`or`, `!x`, `??`, `return true`↔`false`), `ARRAY_METHOD_FLIP` (`.some`↔`.every`, `.filter(() => true)`), `TERNARY_BRANCH_FLIP` (`a ? b : c`→`a ? c : b`)

---

## CLI Reference

```text
mutaprobe [check] [--base <ref>] [--staged] [--files <path>] [--ignore <glob>] [--runner auto|vitest|node|bun|jest|python|pytest] [--max-mutants <n>] [--strict] [--format text|json|markdown|hook|sarif|html] [--sarif-out <path>] [--no-cache] [--baseline <path>] [--write-baseline <path>] [--ratchet] [--min-score <0..100>] [--prove-red] [--guard] [--stamp] [--no-confirm-kills] [--ci]
mutaprobe audit   [--base <ref>] [--staged] [--files <path>] [--ignore <glob>] [--strict] [--format text|json|markdown|sarif|html] [--sarif-out <path>]
mutaprobe prove-red --base <ref> [--runner auto|vitest|node|bun|jest|python|pytest]
mutaprobe guard   --baseline <path> [--base <ref>] [--staged] [--files <path>] [--format text|json|markdown|sarif|html]
mutaprobe stamp   [--require]
mutaprobe init    [--claude] [--cursor] [--codex] [--antigravity] [--copilot] [--skill] [--mcp] [--gha] [--mutate] [-g|--global] [--all]
mutaprobe mcp
```

Add `.mutaprobeignore` at repo root (standard glob syntax, `#` comments) to exclude CLI entrypoints or generated files from mutation checks. Killed mutants are cached incrementally in `.git/mutaprobe-cache.json` (pass `--no-cache` to bypass).

Exit codes: `0` pass / no executable changes · `1` critical findings · `2` Agent Stop hook block (Claude / Antigravity) · `3` baseline tests failed · `4` config/git error · `5` void (harness integrity failed).

---

## Honest Limitations

- **Mutation testing measures regression sensitivity, not requirement correctness.** If both the implementation and tests encode the same misunderstanding of a product spec, mutants will still die. Pair `mutaprobe` with spec-first review (e.g. `/grill-me` or TDD).
- **Mutant Schemata supports Vitest 1–5 (1-boot in-process on Vitest 3+, local CLI fallback on Vitest 1–2), Node (`node:test`), Bun (`bun test`), Jest, Python (`pytest`/`unittest`), and multi-package monorepos.** Static `mutaprobe audit` works on every TS/JS and Python test runner (including Mocha, AVA, uvu, Tap, Playwright).
- **Source vs. pre-built imports**: In-memory Mutant Schemata transforms source files imported directly by tests — if a test suite imports a pre-built `dist/` bundle instead of `src/`, source mutants will report `NO_COVERAGE`.

---

## License

MIT
