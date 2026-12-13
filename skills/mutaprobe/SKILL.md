---
name: mutaprobe
description: Verify newly written TypeScript/JavaScript and Python tests actually catch real logic regressions before finishing a task or opening a PR. Use after writing or modifying code and tests, or whenever checking test quality and mutation survival.
---

# mutaprobe — Prove Your Tests Can Fail

A green test suite only proves code executed — not that your tests notice when behavior breaks. Run `mutaprobe` before declaring a task complete.

## Workflow

1. **Run verification on your current diff**:
   - Prefer the MCP tool `verify_diff` if connected, or run:
     ```bash
     npx mutaprobe check
     ```
     (Auto-detects **Vitest**, **Node `node:test`**, **Bun `bun test`**, **Jest**, **Python `pytest`/`unittest`**, and **monorepo workspaces**, and caches already-killed mutants in `.git/mutaprobe-cache.json` for sub-second re-runs.)
   - For other runners (Mocha, AVA, uvu, Tap), run the `<100ms` static audit:
     ```bash
     npx mutaprobe audit
     ```

2. **Fix every `CRITICAL` finding before finishing**:
   - **Test-Theater findings** (`SELF_MOCKING_TARGET`, `ZERO_ASSERTION_TEST`, `ASSERTION_REMOVED_IN_DIFF`, `ASSERTION_WEAKENED_IN_DIFF`, `COMMENTED_OUT_ASSERTION`, `SWALLOWED_ERROR_IN_TEST`, `TEST_SKIPPED_OR_FOCUSED`, `TAUTOLOGY_ASSERTION`): remove self-mocks, restore deleted/weakened/commented assertions, do not swallow errors in `catch {}` / `except: pass`, and assert concrete outputs or side effects.
   - **Surviving / Uncovered mutants**: read the exact `file:line`, `target` test file hint, mutation (`original → mutated`), and `fix` hint, then add a targeted behavioral test that fails when the mutation is active and passes on the real code.
   - **Equivalent mutants**: if a surviving mutant is genuinely behaviorally equivalent (e.g., an optimization fast-path whose fallback computes the exact same output), do **not** write brittle implementation-coupled tests — document why and mark the line with `// mutaprobe-ignore-next-line <reason>` (or `# mutaprobe-ignore-next-line <reason>` in Python).
   - Do **not** weaken assertions or skip tests to silence a check.

3. **Re-run `npx mutaprobe check`** and confirm `verdict=PASS` before reporting done. A `VOID` verdict means the control run failed with no mutation active — do not treat that score as evidence.
4. On a pull request, `npx mutaprobe prove-red --base origin/main` checks that new tests fail when the production diff is reverted. An import or syntax error on the old tree is not proof. Use `--guard --baseline <path>` to catch lost protection on previously killed mutants, and `--format html` for a single-file survivor report.

## Honest Scope
Mutation testing proves your tests detect changes to the code as written — it does not prove requirements were understood correctly. Pair with spec review for ambiguous requirements.
