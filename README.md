# mutaprobe

[![npm version](https://img.shields.io/npm/v/mutaprobe?color=orange)](https://www.npmjs.com/package/mutaprobe)
[![CI](https://github.com/atul48kumar90/mutaprobe/actions/workflows/ci.yml/badge.svg)](https://github.com/atul48kumar90/mutaprobe/actions/workflows/ci.yml)
[![GitHub Marketplace](https://img.shields.io/badge/GitHub%20Marketplace-mutaprobe-blue?logo=github)](https://github.com/marketplace/actions/mutaprobe)
[![License: MIT](https://img.shields.io/npm/l/mutaprobe)](https://github.com/atul48kumar90/mutaprobe/blob/main/LICENSE)

**Sub-second diff-scoped Mutant Schemata & AI test-theater detector for Vitest, Node (`node:test`), Bun (`bun test`), Jest, and TypeScript/JavaScript coding agents.**

AI coding agents (Claude Code, Cursor, Codex, Antigravity, Copilot) love green checkmarks. They routinely ship tests that mock the module under test, omit assertions, only check `toBeDefined()`, or stay green even when you delete an authorization check.

`mutaprobe` proves your diff's tests actually catch bugs — **without copying your repo to temp directories, without modifying files on disk, and without LLM API calls**:

1. **`<100ms` Static AI Test-Theater Audit (`mutaprobe audit`)** — Runner-agnostic TypeScript/JS AST audit (Vitest, Jest, Node, Bun, Mocha, AVA, uvu, Playwright, Supertest). Catches self-mocking (`vi.mock`, `jest.mock`, `mock.module`), zero-assertion tests, deleted/commented assertions, swallowed errors, skips, tautologies, and weak/mock-only assertions.
2. **Diff-Scoped Mutant Schemata (`mutaprobe check`)** — Auto-detects **Vitest** (1-boot in-process Vite `load()` + `provide`/`inject`), **Node (`node:test`)** (`module.register()` + CJS hook), **Bun (`bun test`)** (`Bun.plugin` `onLoad`), and **Jest** (wrapper config + TS transformer), routing each mutant only to covering tests and bailing on the first failure.

---

## Measured Speed (`npm run bench`)

Measured locally on `fixtures/vitest-app` (18 deduplicated mutants across `pricing.ts` and `auth.ts`, Node v23, Vitest 3.2):

| Strategy | Total Time | Per Mutant | Temp Copies | Disk Writes | Result |
|---|---:|---:|---:|---:|---|
| Shadow-copy + cold Vitest boot | 6,696 ms | 372 ms | 18 | 18 | 10 killed, 8 survived |
| **`mutaprobe` Warm Schemata (1-boot)** | **1,327 ms** | **74 ms** | **0** | **0** | **10 killed, 3 survived, 5 uncovered (0 ms)** |

**5.0× faster** even on a 4-file repo — and the speedup grows with repository size because `mutaprobe` never copies files or cold-boots Vitest per mutant.

### Real-World OSS Validation (Vitest 1.6 – 5.1, Node `node:test`, Bun, Jest)

Tested across 20+ open-source repositories spanning Vitest 1–5, React/jsdom, Vite macro plugins, AST parsers, `node:test`, `bun test`, and Jest:

| Repository | Ecosystem / Vitest | Result | Time |
|---|---|---|---:|
| `unjs/defu` | TS · Vitest 4.1 | 21/25 killed (84%) — caught untested `__proto__` guard | 1.8 s |
| `unjs/ufo` | TS · Vitest 4.x | 18/19 killed (94%) | 2.5 s |
| `unjs/pathe` | TS · Vitest 4.1 | 22/25 killed (88%) | 4.6 s |
| `unjs/scule` | TS · Vitest 1.6 (auto-fallback) | 22/25 killed (88%) | 2.1 s |
| `unjs/destr` | TS · Vitest 3.2 | 22/25 killed (88%) | 2.1 s |
| `unjs/cookie-es` | TS · Vitest 4.x | 20/20 killed (100%) | 1.8 s |
| `unjs/knitwork` | TS · Vitest 4.x | 11/11 killed (100%) | 1.1 s |
| `unjs/ohash` | TS · Vitest 4.x | 12/20 killed (60%) | 1.8 s |
| `unjs/radix3` | TS · 1.2 MB router suite | 15/15 killed (100%) | 44.6 s |
| `antfu/utils` | TS · Vitest 4.x | 9/15 killed (60%) | 1.3 s |
| `antfu/local-pkg` | TS · `unplugin-quansync` macro plugin | 1/15 killed (10 survived, 4 uncovered) | 4.9 s |
| `pmndrs/zustand` | React + jsdom · Vitest 5.1 + aliases | 10/15 killed (66%) | 7.1 s |
| `unjs/mlly` | TS · ESM analyzer | 12/15 killed (80%) | 1.8 s |
| `unjs/confbox` | TS · YAML parser | 3/3 killed (100%) | 0.6 s |
| `unjs/unctx` | TS · Oxc transform | 9/15 killed (60%) | 1.8 s |
| `unjs/hookable` | TS · Hook engine | 12/15 killed (80%) | 3.0 s |
| `unjs/consola` | TS · Logger | 0/15 killed (13 uncovered) | 2.3 s |
| `jshttp/content-type` | TS · Vitest 5.1 | 8/8 killed (100%) | 0.8 s |
| `fastify/avvio` | JS (CJS) · `node:test` | 8/8 killed (100%) | 2.1 s |
| `fastify/fast-content-type-parse` | JS · `node:test` | 8/8 killed (100%) | 1.9 s |
| `elysiajs/elysia-jwt` | TS · `bun test` | 6/8 killed (75%) | 0.3 s |
| `gvergnaud/ts-pattern` | TS · Jest 30 (`ts-jest`) | 7/8 killed (87%) | 23.6 s |
| `SuperchupuDev/tinyglobby` | `node:test` (`mutaprobe audit`) | 0 theater findings | 13 ms |

---

## Quickstart

```bash
# Run static test-theater audit + warm Mutant Schemata (Vitest, Node, Bun, Jest) on your current git diff
npx mutaprobe check

# Run <100ms runner-agnostic static test-theater audit only (works on any TS/JS test runner)
npx mutaprobe audit

# One-command setup for Claude Code Stop hook, cross-harness SKILL.md, MCP config, and GitHub Action
npx mutaprobe init --all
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
- `verify_diff` — diff-scoped Mutant Schemata (auto-detects Vitest, Node, Bun, Jest) + inline deterministic repair hints

### 3. Cross-Harness Agent Skill
```bash
npx mutaprobe init --skill
# Or install globally via the skills CLI:
npx skills add atul48kumar90/mutaprobe -g -y
```
Installs `.agents/skills/mutaprobe/SKILL.md` so Claude Code, Cursor, and Codex know to verify their tests before finishing a task.

### 4. GitHub Action (Sticky PR Comment + CI Gate)
```bash
npx mutaprobe init --gha
```
Or reference the action directly in `.github/workflows/mutaprobe.yml` (with `pull-requests: write` permission for sticky PR comments):
```yaml
- uses: atul48kumar90/mutaprobe@v0.2.1
  with:
    runner: 'auto'
    strict: 'false'
    comment: 'true'
```
Posts and updates a single sticky `<!-- mutaprobe-report -->` PR comment with **Test Truth Score**, **Test-Theater Findings**, and **Surviving / Uncovered Mutants**, failing CI on `CRITICAL` findings.

---

## What It Checks (Zero-Noise Tiering)

### Static Test-Theater Audit (`<100ms`, all TS/JS repos)
- `SELF_MOCKING_TARGET` (`CRITICAL`) — test mocks the subject module it imports to test (`vi.mock('./auth')` in `auth.test.ts`)
- `ZERO_ASSERTION_TEST` (`CRITICAL`) — `it`/`test` executes code with zero assertions (respects custom `assert*`/`verify*`/`check*` helpers)
- `ASSERTION_REMOVED_IN_DIFF` (`CRITICAL`) — diff removes more assertions than it adds
- `COMMENTED_OUT_ASSERTION` (`CRITICAL`) — diff comments out `// expect(...)` / `// assert(...)` checks
- `SWALLOWED_ERROR_IN_TEST` (`CRITICAL`) — empty or console-only `catch {}` block inside a test swallows thrown errors
- `TEST_SKIPPED_OR_FOCUSED` (`CRITICAL`) — newly added `.skip`, `.only`, `.todo`, `xit`, `fit`
- `TAUTOLOGY_ASSERTION` (`CRITICAL`) — `expect(true).toBe(true)`, `expect(x).toEqual(x)`
- `WEAK_ASSERTION_ONLY` (`HIGH`) — test only checks `toBeDefined` / `toBeTruthy` / `not.toThrow`
- `MOCK_ONLY_ASSERTION` (`HIGH`) — test only checks `toHaveBeenCalled*` without asserting return values or state

### 8 High-Signal Mutant Operators (Diff-Scoped Mutant Schemata)
Auto-prunes types, imports, comments, `console.*`/`logger.*`, `new Error(...)` message strings, and equivalent fast-paths (`if (a === b) return 0;`, `cache.has(k)` cache hits), and auto-downgrades runtime/env feature guards (`typeof process`, `typeof window`, `process.versions.*`) and `// fast-path` annotated shortcuts from `CRITICAL` to `HIGH`. Use `// mutaprobe-ignore` or `// mutaprobe-ignore-next-line` for any custom equivalent fast-path:
- **`CRITICAL` (blocks by default)**: `GUARD_FORCE_TRUE/FALSE`, `EARLY_RETURN_DROP`, `THROW_DROP`, `AWAIT_DROP`, `CATCH_SWALLOW`
- **`HIGH` (warns by default; blocks with `--strict`)**: `BOUNDARY_SHIFT` (`<`↔`<=`, `>`↔`>=`), `EQUALITY_FLIP` (`===`↔`!==`), `LOGICAL_OR_RETURN_FLIP` (`&&`↔`||`, `!x`, `??`, `return true`↔`false`)

---

## CLI Reference

```text
mutaprobe [check] [--base <ref>] [--staged] [--files <path>] [--ignore <glob>] [--runner auto|vitest|node|bun|jest] [--max-mutants <n>] [--strict] [--format text|json|markdown|hook] [--ci]
mutaprobe audit   [--base <ref>] [--staged] [--files <path>] [--ignore <glob>] [--strict] [--format text|json|markdown]
mutaprobe init    [--claude] [--cursor] [--codex] [--antigravity] [--copilot] [--skill] [--mcp] [--gha] [--mutate] [-g|--global] [--all]
mutaprobe mcp
```

Add `.mutaprobeignore` at repo root (standard glob syntax, `#` comments) to exclude CLI entrypoints or generated files from mutation checks.

Exit codes: `0` pass / no executable changes · `1` critical findings · `2` Agent Stop hook block (Claude / Antigravity) · `3` baseline tests failed · `4` config/git error.

---

## Honest Limitations

- **Mutation testing measures regression sensitivity, not requirement correctness.** If both the implementation and tests encode the same misunderstanding of a product spec, mutants will still die. Pair `mutaprobe` with spec-first review (e.g. `/grill-me` or TDD).
- **Mutant Schemata supports Vitest (`>=3.0.0` when `mutaprobe` is installed globally; Vitest 1–2 works when `mutaprobe` is installed locally in the repo), Node (`node:test`), Bun (`bun test`), and Jest.** Static `mutaprobe audit` works on every TS/JS test runner (including Mocha, AVA, uvu, Tap, Playwright).

---

## License

MIT
