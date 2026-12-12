# mutaprobe

**Sub-second diff-scoped Mutant Schemata & AI test-theater detector for Vitest and TypeScript/JavaScript coding agents.**

AI coding agents (Claude Code, Cursor, Codex, OpenCode) love green checkmarks. They routinely ship tests that mock the module under test, omit assertions, only check `toBeDefined()`, or stay green even when you delete an authorization check.

`mutaprobe` proves your diff's tests actually catch bugs — **without copying your repo to temp directories, without cold-booting your test runner per mutant, and without LLM API calls**:

1. **`<100ms` Static AI Test-Theater Audit (`mutaprobe audit`)** — Runner-agnostic TypeScript/JS AST audit (works on Vitest, Jest, Node, Bun). Catches self-mocking, zero-assertion tests, deleted assertions, newly added `.skip`/`.only`, tautologies, and weak-only assertions.
2. **1-Boot Warm Vitest Mutant Schemata (`mutaprobe check`)** — Instruments changed source lines *once* in memory via an `enforce: 'pre'` Vite plugin + `MagicString`, switches mutants using Vitest's native `provide`/`inject` API, routes each mutant only to the exact tests that touched that line, and bails on the first failure.

---

## Measured Speed (`npm run bench`)

Measured locally on `fixtures/vitest-app` (24 mutants across `pricing.ts` and `auth.ts`, Node v23, Vitest 3.2):

| Strategy | Total Time | Per Mutant | Temp Copies | Disk Writes | Result |
|---|---:|---:|---:|---:|---|
| Shadow-copy + cold Vitest boot | 9,360 ms | 390 ms | 24 | 24 | 14 killed, 10 survived |
| **`mutaprobe` Warm Schemata (1-boot)** | **1,707 ms** | **71 ms** | **0** | **0** | **14 killed, 4 survived, 6 uncovered (0 ms)** |

**5.5× faster** even on a 4-file repo — and the speedup grows with repository size because `mutaprobe` never copies files or cold-boots Vitest per mutant.

---

## Quickstart

```bash
# Run static test-theater audit + warm Vitest Mutant Schemata on your current git diff
npx mutaprobe check

# Run <100ms runner-agnostic static test-theater audit only (works on Vitest, Jest, Node, Bun)
npx mutaprobe audit

# One-command setup for Claude Code Stop hook, cross-harness SKILL.md, MCP config, and GitHub Action
npx mutaprobe init --all
```

### Example Output

```text
mutaprobe FAIL  score=40%  mutants=2/5 killed (2 survived, 1 uncovered)  theater=1  time=557ms

Test-Theater Findings:
  [HIGH] tests/auth.test.ts:5  WEAK_ASSERTION_ONLY
    Test only asserts existence/non-throw (e.g. toBeDefined, not.toThrow) without checking concrete values or behavior.

Surviving / Uncovered Mutants:
  [CRITICAL] SURVIVED  src/auth.ts:15  (GUARD_FORCE_FALSE)
    - !user.isAdmin
    + false
    fix: Guard `if (!user.isAdmin)` survived being forced false — add a test where `!user.isAdmin` is true and assert the guarded behavior runs.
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

### 1. Claude Code `<100ms` Stop Hook
```bash
npx mutaprobe init --claude-hook
```
- Fast-exits `0` in `<30ms` when no test files were modified (never slows down normal chat turns).
- Runs `<100ms` static theater audit on changed test files and returns `exit 2` with a compact repair block on `CRITICAL` findings.
- Includes a built-in `.git/mutaprobe-hook-state.json` anti-loop guard (max 2 blocks per unchanged tree hash) so it never traps an agent in an infinite retry loop.
- Power users who want warm mutation on `Stop` can add `--mutate`.

### 2. MCP Server (Claude Code, Cursor, Codex, OpenCode)
```bash
npx mutaprobe init --mcp
```
Exposes **only 2 lean tools** (minimal context token footprint):
- `audit_tests` — `<100ms` static AST theater check
- `verify_diff` — warm Vitest Mutant Schemata + inline deterministic repair hints

### 3. Cross-Harness Agent Skill
```bash
npx mutaprobe init --skill
```
Installs `.agents/skills/mutaprobe/SKILL.md` so Claude Code, Cursor, and Codex know to verify their tests before finishing a task.

### 4. GitHub Action (Sticky PR Comment + CI Gate)
```bash
npx mutaprobe init --gha
```
Posts and updates a single sticky `<!-- mutaprobe-report -->` PR comment with **Test Truth Score**, **Test-Theater Findings**, and **Surviving / Uncovered Mutants**, failing CI on `CRITICAL` findings.

---

## What It Checks (Zero-Noise Tiering)

### Static Test-Theater Audit (`<100ms`, all TS/JS repos)
- `SELF_MOCKING_TARGET` (`CRITICAL`) — test mocks the subject module it imports to test (`vi.mock('./auth')` in `auth.test.ts`)
- `ZERO_ASSERTION_TEST` (`CRITICAL`) — `it`/`test` executes code with zero assertions (respects custom `assert*`/`verify*`/`check*` helpers)
- `ASSERTION_REMOVED_IN_DIFF` (`CRITICAL`) — diff removes more assertions than it adds
- `TEST_SKIPPED_OR_FOCUSED` (`CRITICAL`) — newly added `.skip`, `.only`, `.todo`, `xit`, `fit`
- `TAUTOLOGY_ASSERTION` (`CRITICAL`) — `expect(true).toBe(true)`, `expect(x).toEqual(x)`
- `WEAK_ASSERTION_ONLY` (`HIGH`) — test only checks `toBeDefined` / `toBeTruthy` / `not.toThrow`

### 8 High-Signal Mutant Operators (Vitest Warm Schemata)
Auto-prunes types, imports, comments, `console.*`/`logger.*`, and `new Error(...)` message strings so every survivor is real:
- **`CRITICAL` (blocks by default)**: `GUARD_FORCE_TRUE/FALSE`, `EARLY_RETURN_DROP`, `THROW_DROP`, `AWAIT_DROP`, `CATCH_SWALLOW`
- **`HIGH` (warns by default; blocks with `--strict`)**: `BOUNDARY_SHIFT` (`<`↔`<=`, `>`↔`>=`), `EQUALITY_FLIP` (`===`↔`!==`), `LOGICAL_OR_RETURN_FLIP` (`&&`↔`||`, `!x`, `??`, `return true`↔`false`)

---

## CLI Reference

```text
mutaprobe [check] [--base <ref>] [--staged] [--files <path>] [--max-mutants <n>] [--strict] [--format text|json|markdown|hook] [--ci]
mutaprobe audit   [--base <ref>] [--staged] [--files <path>] [--strict] [--format text|json]
mutaprobe init    [--claude-hook] [--skill] [--mcp] [--gha] [--all]
mutaprobe mcp
```

Exit codes: `0` pass / no executable changes · `1` critical findings · `2` Claude Stop hook block · `3` baseline tests failed · `4` config/git error.

---

## Honest Limitations

- **Mutation testing measures regression sensitivity, not requirement correctness.** If both the implementation and tests encode the same misunderstanding of a product spec, mutants will still die. Pair `mutaprobe` with spec-first review (e.g. `/grill-me` or TDD).
- **Warm mutation testing supports Vitest in v1.** Static `mutaprobe audit` works on every TS/JS runner (Jest, Node, Bun, Vitest) today.

---

## License

MIT
