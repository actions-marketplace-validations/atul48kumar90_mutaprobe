# Changelog

All notable changes to `mutaprobe` are documented in this file.

## [0.4.1] - 2026-12-13

### Added
- **`.mutaprobe.json` `testExclude` globs**: excludes matched integration/docs test suites from baseline and mutant runs across Vitest, Node (`node:test`), Bun (`bun test`), Jest, and Python (`pytest`/`unittest`).
- **GitHub Action `prove-red` & `guard` inputs**: exposed `prove-red` and `guard` in `action.yml` with pinned `mutaprobe@0.4.1`.

### Fixed
- **Actionable pre-built `dist/` import diagnostic**: when changed lines report zero test coverage, checks if `package.json` `main`/`module`/`exports` points to `dist/` or `build/` and tests import the package name instead of `src/`, appending a clear hint.
- **Clear `--stamp` skip warning**: writes a diagnostic message to `stderr` whenever `--stamp` skips writing `.git/mutaprobe-stamp.json` (in `--files` mode or on a dirty worktree).
- **Reduced test-file & Python warning audit false positives**: excluded dotfiles (e.g. `.eslintrc.cjs`) and nested test `fixtures/`/`__fixtures__/` paths from `isTestFile`/`isSupportedCodeFile`, and recognized Python `pytest.warns`, `pytest.deprecated_call`, `self.assertWarns`, and `self.assertWarnsRegex` assertions.

## [0.4.0] - 2026-12-13

### Added
- **Differential Red Proof (`prove-red` / `--prove-red`)**: verifies new or edited tests fail against `--base <ref>` in a clean temporary worktree, while rejecting compile/import-only failures (`buildOnly`).
- **Baseline Kill Guard (`guard --baseline <path>` / `--guard`)**: tracks mutant fingerprints across edits and fails if previously killed mutants become surviving or uncovered even after line shifts.
- **HEAD Run Stamp (`--stamp` & `stamp --require`)**: writes `.git/mutaprobe-stamp.json` bound to `HEAD` SHA and worktree digest, enforced automatically by `action.yml`.
- **Per-Scope Score Thresholds (`.mutaprobe.json`)**: configurable path/glob `minScore` gates via `scopes`.
- **Kill Confirmation (`FLAKY_KILL`), Diff-Coverage Gate & Harness Integrity (`VOID`)**: confirms killed mutants by default (`--no-confirm-kills` to bypass), fails fast on uncovered changed executable lines, and runs a control mutant to emit `VOID` (exit `5`) when the harness fails unmutated.
- **Single-File HTML Reporter (`--format html`)**: self-contained survivor and theater report output.
- **5 New Test-Theater Rules**: `TEST_NODE_REMOVED_IN_DIFF`, `TIMEOUT_WIDENED_IN_DIFF`, `RETRY_ADDED_IN_DIFF`, `XFAIL_ADDED_IN_DIFF`, and `SNAPSHOT_OR_GOLDEN_UPDATED_IN_DIFF`.
- **Live Python `pytest` CI E2E Job**: added `pytest-e2e` job in `.github/workflows/ci.yml`.

### Fixed
- **Semicolon-less JS/TS ASI hazard**: prepends `;` once before non-first `ExpressionStatement`s in blocks/top-level scripts wrapped by `emitSchemataForFile` so semicolon-less files (e.g. StandardJS) never parse wrapped expressions as function calls on the preceding statement.
- **Reduced audit false positives & crashes**: guarded 1-arg `test`/`it`/`describe` calls in `recordCallTimeouts`, forwarded space-separated `--files` positional arguments, recognized Python `pytester` assertions (`fnmatch_lines`, `re_match_lines`, `assert_outcomes`), recognized Vitest Browser `expect.element`/`expect.poll` and strong `toBeUndefined`/`toBeNull` checks, and excluded cleanup-only `try { unlink/rm } catch {}` blocks.
- **Cross-runner & security hardening**: ANSI stripping in Jest killer parsing, Unicode-safe Python line slicing, symlink traversal checks, and safer path containment across `exec`, `prove-red`, `guard`, `scopes`, and `stamp`.

## [0.3.0] - 2026-12-12

### Added
- Multi-runner Mutant Schemata support across Vitest 1–5 (with local CLI fallback on Vitest 1–2), Node (`node:test`), Bun (`bun test`), Jest, Python (`pytest`/`unittest`), and monorepos.
- SARIF 2.1.0 output (`--sarif-out`), incremental `.git/mutaprobe-cache.json` caching, baseline Truth Score ratcheting (`--baseline`, `--write-baseline`, `--ratchet`), `.mutaprobeignore`, and expanded test-theater rules (`MOCK_ECHO_ASSERTION`, `SNAPSHOT_ONLY_ASSERTION`).

## [0.2.1] - 2026-12-12

### Changed
- Updated `README.md` documentation and cross-runner release metadata for npm/GitHub parity.

## [0.2.0] - 2026-12-12

### Added
- Multi-agent Stop hooks, always-on rules, MCP server (`audit_tests`, `verify_diff`), cross-harness `SKILL.md`, and GitHub Action sticky PR comment workflow.

## [0.1.0] - 2026-12-12

### Added
- Initial diff-scoped Vitest Mutant Schemata engine and static TypeScript/JavaScript AST test-theater audit.
