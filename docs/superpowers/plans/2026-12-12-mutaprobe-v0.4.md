# mutaprobe v0.4 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship mutaprobe 0.4.0 as a local, uncommitted working tree that answers the checks people already run by hand: new tests must fail when the production diff is reverted, a mutation run must be void when the harness is lying, uncovered diffs fail before any mutant runs, and a loosened test is caught against the last accepted kill set.

**Architecture:** Stay on the landed 0.3 layout. One flat module per concern under `src/`, contracts in `src/types.ts`, orchestration in `runCheck` / `finalizeVerdict` (`src/index.ts`), commands in `src/cli.ts` via `node:util` `parseArgs`, public exports from `src/index.ts` with `.js` specifiers. New work plugs into `RunnerAdapter` (`src/vitest.ts`), `SubprocessSchemataAdapter` (`src/runners.ts`), `PythonTestAdapter` (`src/python.ts`), `auditTestFile` / `auditPythonTestFile`, `formatSarif`, and `readBaselineSnapshot`. No `src/core/` split. No new npm dependencies. Git worktrees and temp dirs follow the existing `os.tmpdir()` + `afterEach` cleanup pattern in `tests/v030.test.ts`.

**Tech Stack:** TypeScript 5.x, Node ≥ 20 ESM, `typescript` Compiler API, `magic-string`, `node:fs` / `node:child_process` / `node:util`, Vitest for tests. Python audit stays the embedded `ast` script inside `src/python.ts`.

## Global Constraints

- Repository path: `/Users/atulkarn/Desktop/mutaprobe`. Do not touch `/Users/atulkarn/Desktop/Terac`.
- This plan file and the implementation stay local. Do not commit, push, tag, or publish.
- Package stays `mutaprobe`, MIT, `"type": "module"`, Node ≥ 20. Runtime dependencies remain `typescript` and `magic-string` only. Vitest stays an optional peer.
- Deterministic output: sorted paths, stable mutant fingerprints `` `${relPath}:${line}:${column}:${operatorId}` ``, no timestamps inside verdict text (timestamps stay only on baseline `updatedAt`, as today).
- Exit codes stay the existing object and gain one value: `VOID: 5`. `0` PASS / NO_EXECUTABLE_CHANGES, `1` FAIL, `2` HOOK_BLOCK, `3` BASELINE_FAILED, `4` CONFIG_ERROR, `5` VOID. A void run prints no truth score as evidence.
- `CheckVerdict` gains `'VOID'`. `MutantStatus` gains `'FLAKY_KILL'`. `FLAKY_KILL` counts in `summary.survived` for `computeTruthScore` (same formula; it is not a kill).
- A kill is `KILLED` only when the same `TestRef` (`file` + `name`) fails on the mutant run and on one immediate rerun. A disagreeing rerun is `FLAKY_KILL`.
- Import, syntax, and collection failures on a reverted tree are not red proof. Assertion, panic, and wrong-value failures are.
- `BaselineSnapshot.version` stays `1` for score-only files. Guard data is an optional `killedFingerprints` array. `readBaselineSnapshot` still accepts version 1. `guard` without fingerprints returns `CONFIG_ERROR` and tells the caller to rewrite with `--write-baseline`.
- Do not add a VS Code extension. Inline review stays SARIF 2.1.0. Human reading of survivors is `--format html`.
- Do not add Go, Rust, or Java runners.
- Never write `Made with [Cursor]` in any commit message or PR body. There is no commit in this plan.

## Out of scope

- LLM-written mutants.
- Full-repo mutation on every pull request. Default budget stays 30 mutants. `--ci` / `--max-mutants 0` stays the explicit full budget.
- Rewriting subprocess runners onto Vitest's in-process schemata.
- Treating a 100% kill score as proof the feature is correct.

## File map

| File | Responsibility |
|---|---|
| `src/types.ts` | New verdict, status, theater rule ids, report fields |
| `src/prove-red.ts` | Worktree revert of production files; per-test red/green classification |
| `src/integrity.ts` | No-op control mutant, confirmed kill, same-killer, all-timeout, suspicious 100% |
| `src/coverage-gate.ts` | After baseline, fail when every changed executable line has an empty hit list |
| `src/stamp.ts` | `.git/mutaprobe-stamp.json` for the exact HEAD that finished a run |
| `src/guard.ts` | Fingerprints killed on the baseline that survive now |
| `src/scopes.ts` | Optional `.mutaprobe.json` `scopes[]` with per-path `minScore` |
| `src/html.ts` | Single-file HTML report, no network, no extra dependency |
| `src/audit.ts`, `src/python.ts`, `src/sarif.ts` | Control-plane theater rules |
| `src/runners.ts`, `src/python.ts` | `killedBy.name` from runner output; rerun with the runner's name filter |
| `src/index.ts` | Order the gates inside `runCheck`; export new functions |
| `src/cli.ts`, `src/mcp.ts`, `action.yml` | `prove-red`, `guard`, `stamp` commands and the required-check step |
| `tests/v040.test.ts` | Temp git repos, same `makeTempDir` / `initGitRepo` / `afterEach` as `tests/v030.test.ts` |

Gate order inside `runCheck`, after the diff slice and before mutant execution:

1. Theater audit, including the new control-plane rules (already cheap, already in `runCheck`).
2. `prove-red` only when `options.proveRed` is set. A `NOT_DIFFERENTIAL` or broken head test returns `FAIL` and skips mutants.
3. Baseline. Baseline `ok: false` stays `BASELINE_FAILED` (exit 3).
4. No-op control through `runMutant`. Control death returns `VOID` (exit 5) and skips the rest.
5. Diff-coverage gate. All changed executable lines uncovered returns `FAIL` and skips mutants.
6. Existing mutant loop, then confirmed-kill rerun, then same-killer / all-timeout / suspicious-100% checks.
7. Guard fingerprints when `options.guard` is set.
8. Scope `minScore` checks.
9. Write the stamp when `options.stamp` or `options.ci` is set.

---

### Task 1: Contracts

**Files:**
- Modify: `src/types.ts`
- Modify: `src/index.ts` (`finalizeVerdict`, `emptySummary`, `formatReport` text/json branches only enough to compile)
- Modify: `src/sarif.ts` (exhaustive `Record<TheaterRuleId, …>` and `Record<MutantOperatorId, …>` must stay exhaustive)
- Test: `tests/v040.test.ts`

**Interfaces:**
- Produces:
  - `CheckVerdict` includes `'VOID'`
  - `MutantStatus` includes `'FLAKY_KILL'`
  - `EXIT_CODES.VOID = 5`
  - `TheaterRuleId` adds `TEST_NODE_REMOVED_IN_DIFF`, `TIMEOUT_WIDENED_IN_DIFF`, `RETRY_ADDED_IN_DIFF`, `SNAPSHOT_OR_GOLDEN_UPDATED_IN_DIFF`, `XFAIL_ADDED_IN_DIFF` (all `CRITICAL` except snapshot/golden, which is `HIGH`, matching `SNAPSHOT_ONLY_ASSERTION`)
  - `CheckOptions` adds `proveRed?: boolean`, `guard?: boolean`, `stamp?: boolean`, `confirmKills?: boolean` (default true once Task 3 lands; Task 1 only adds the field)
  - `CheckReport` adds optional `voidReason?: string`, `proveRed?: ProveRedReport`, `stamp?: RunStamp`
  - `BaselineSnapshot` adds optional `killedFingerprints?: string[]` and stays `version: 1`

```ts
export interface ProveRedCase {
  testFile: string;
  testName: string;
  head: 'pass' | 'fail' | 'missing';
  reverted: 'pass' | 'fail' | 'missing' | 'build';
  verdict: 'catches' | 'not-differential' | 'build-only' | 'broken' | 'not-run';
}

export interface ProveRedReport {
  cases: ProveRedCase[];
  catches: number;
  notDifferential: number;
  buildOnly: number;
}

export interface RunStamp {
  version: 1;
  sha: string;
  verdict: CheckVerdict;
  exitCode: ExitCode;
  truthScore: number | null;
  toolVersion: string;
}
```

- Consumes: existing `computeTruthScore` signature. Do not change the formula.

- [ ] **Step 1: Write the failing score test**

In `tests/v040.test.ts`, copy the temp-dir helpers from `tests/v030.test.ts`. First case is pure and needs no git repo:

```ts
import { computeTruthScore, EXIT_CODES } from '../src/index.js';

it('counts FLAKY_KILL as not killed and reserves VOID exit 5', () => {
  expect(computeTruthScore({ total: 4, killed: 2, timeout: 0, theaterFindings: 0 })).toBe(50);
  expect(EXIT_CODES.VOID).toBe(5);
});
```

`finalizeVerdict` is not exported. Cover the new status through `runCheck` only after Task 3. This step only locks the constants.

- [ ] **Step 2: Run the test and confirm it fails**

`npx vitest run tests/v040.test.ts`

- [ ] **Step 3: Add the types**

Extend the unions in `src/types.ts`. Add the five theater ids to `THEATER_RULE_DESCRIPTIONS` in `src/sarif.ts` in the same object shape as `TEST_SKIPPED_OR_FOCUSED`. Add `FLAKY_KILL` next to `SURVIVED` in `finalizeVerdict` so it increments `summary.survived` and, when `mutant.tier === 'CRITICAL'`, `criticalMutantGaps`. Add `VOID` to the `formatReport` verdict line as the literal `mutaprobe VOID`.

- [ ] **Step 4: Re-run `npx vitest run tests/v040.test.ts tests/core.test.ts` and `npx tsc --noEmit`**

`Record<TheaterRuleId, …>` must still typecheck. Do not commit.

---

### Task 2: `prove-red`

**Files:**
- Create: `src/prove-red.ts`
- Modify: `src/cli.ts` (`command === 'prove-red'`, `--prove-red` on `check`)
- Modify: `src/index.ts` (export `runProveRed`; call it from `runCheck` when `options.proveRed`)
- Test: `tests/v040.test.ts`

**Interfaces:**
- Consumes: `isTestFile` from `src/diff.ts`, `spawnWithTimeout` and `resolveContainedPath` from `src/exec.ts`, `sliceGitDiff` from `src/diff.ts`.
- Produces:

```ts
export async function runProveRed(input: {
  cwd: string;
  baseRef: string;
  runnerCommand: string[];
}): Promise<ProveRedReport>;
```

`runnerCommand` is the same argv the selected adapter already builds (`vitest run`, `node --test`, `bun test`, `jest`, `pytest -q`). Resolve it with the existing `selectAdapterForGroup` path; do not invent a second runner detector.

Behavior, matching the worktree rule already used by tests (`git` via `execFileSync`, never `git -i`):

- Require `baseRef`. Missing base is `CONFIG_ERROR` with the same sentence shape as the ratchet error in `runCheck` (`--prove-red requires --base <ref>`).
- `git worktree add --detach` under `os.tmpdir()`, mode `0o700` like `SubprocessSchemataAdapter`.
- Head run: tests at HEAD must pass.
- Reverted run: `git checkout <merge-base> --` on non-test files only (`isTestFile` false). Test files stay at HEAD. Delete production files the diff added.
- Remove the worktree in `finally` with `git worktree remove --force` and `fs.rmSync`.
- Classify each changed test:
  - head pass, reverted assertion-fail → `catches`
  - head pass, reverted pass → `not-differential`
  - head pass, reverted non-zero from `SyntaxError`, `ImportError`, `ModuleNotFoundError`, `Cannot find module`, or `error TS` → `build-only`
  - head fail → `broken`
- Gate fails when any changed test is `not-differential` or `broken`, or when `catches === 0` and there was at least one changed test. `build-only` fails the gate. A diff with no test files returns `NO_EXECUTABLE_CHANGES` for this command only.
- Parse pass/fail from the runner's structured output the adapters already depend on (Vitest JSON reporter, `node --test` TAP, Jest `--json`, pytest JUnit written to the temp dir). Do not match prose in stdout for the verdict. Use stdout only to separate `build` from assertion failure, and only with the error classes listed above.

- [ ] **Step 1: Failing fixture**

Temp git repo. Commit `src/pricing.ts` exporting `discount(n) { return n > 10 ? n * 0.9 : n; }` and a test `expect(discount(0)).toBe(0)`. Second commit changes the boundary to `n >= 10` and changes the test to `expect(discount(10)).toBe(9)` which also passes on the old code. `runProveRed` must report `not-differential`.

Second fixture: test `expect(discount(10)).toBe(9)` that fails on the first commit's source. Verdict `catches`.

Third fixture: new export used only as an import. Reverted tree throws `SyntaxError` or `Cannot find module`. Verdict `build-only`, and the command exits 1.

- [ ] **Step 2: Implement `src/prove-red.ts` until those three cases pass**

- [ ] **Step 3: Wire CLI**

`mutaprobe prove-red --base <ref>` and `mutaprobe check --prove-red --base <ref>`. Help text in the existing `HELP` template literal. MCP: add optional `proveRed: boolean` on `verify_diff` only. Do not add a third MCP tool.

- [ ] **Step 4: `npx vitest run tests/v040.test.ts`**

---

### Task 3: Harness integrity

**Files:**
- Create: `src/integrity.ts`
- Modify: `src/index.ts` mutant loop
- Modify: `src/vitest.ts`, `src/runners.ts`, `src/python.ts` only to accept a no-op mutant id the schemata already knows how to activate (`MUTAPROBE_ACTIVE_ID`)
- Test: `tests/v040.test.ts`

**Interfaces:**
- Produces:

```ts
export function controlMutant(file: MutantSite): MutantSite;

export function confirmKill(first: MutantOutcome, second: MutantOutcome): MutantOutcome;

export function integrityVoid(input: {
  outcomes: MutantOutcome[];
  control: MutantOutcome;
}): { void: boolean; reason?: string };
```

Rules:

- `controlMutant` copies a real site and sets `mutatedText` to `originalText`, `operatorId` left as the site's operator, `id` to a reserved value that is not `0` (`0` is the baseline "no mutant" id in `runBaseline`). Use `id: -1` and teach the schemata switch to treat `-1` as "original text". If the schemata switch cannot represent `-1` without a format change, append one extra schemata arm whose replacement text equals the original and give it the next positive id, flagged `control: true` on a local field. Do not add `control` to the public `MutantSite` unless the emitter needs it; prefer a parallel `Set<number>` inside the plan.
- Control runs through `adapter.runMutant` after a green baseline, before scored mutants. Status other than `SURVIVED` → `verdict: 'VOID'`, `exitCode: EXIT_CODES.VOID`, `voidReason` naming the control, `truthScore: 0`, `outcomes: []`. Do not write the mutant cache.
- `confirmKill`: both runs `KILLED` or `KILLED_TIMEOUT` and `killedBy.file` + `killedBy.name` equal → keep the first status. Otherwise return the first outcome with `status: 'FLAKY_KILL'` and no `killedBy`.
- `integrityVoid` is true when:
  - control did not survive, or
  - `outcomes.length >= 3` and every `KILLED` / `KILLED_TIMEOUT` shares one `killedBy` key, or
  - `outcomes.length > 0` and every outcome is `KILLED_TIMEOUT`.
- A 100% kill score with `integrityVoid` false stays `PASS`. The same-killer and all-timeout cases are `VOID`, not a high score.

- [ ] **Step 1: Unit tests for `confirmKill` and `integrityVoid` with hand-built `MutantOutcome` objects**

- [ ] **Step 2: One temp-repo test where the test file throws before any assertion. Every mutant would look killed. Expect `VOID` and exit 5.**

- [ ] **Step 3: Implement and run `npx vitest run tests/v040.test.ts tests/runners.test.ts tests/vitest.test.ts`**

Default `confirmKills` to true. `--no-confirm-kills` skips the rerun for benchmarks only.

---

### Task 4: Diff-coverage pre-gate

**Files:**
- Create: `src/coverage-gate.ts`
- Modify: `src/index.ts` (after baseline `ok`, before the mutant loop)
- Test: `tests/v040.test.ts`

**Interfaces:**
- Consumes: `SchemataPlan`, `BaselineResult['hitMap']`, `DiffSlice`.
- Produces:

```ts
export function uncoveredChangedLines(
  plan: SchemataPlan,
  hitMap: Map<number, TestRef[]>,
  changedLines: Map<string, Set<number>>,
): string[];
```

A changed line is covered when any mutant on that `relPath` + `line` has a non-empty hit list. Lines with no mutant site are not "uncovered executable" lines; they stay out of this list (the theater audit already owns comments and tests).

When the returned list is non-empty and no changed line is covered, `runCheck` returns `FAIL` with `errorMessage` listing the paths, `mutantsTested: 0`, and does not call `runMutant`. When some lines are covered, mutate only the covered sites (today's `NO_COVERAGE` short-circuit stays for the rest).

- [ ] **Step 1: Fixture with a changed `if` and a test that never imports the file. Expect FAIL and `mutantsTested === 0`.**

- [ ] **Step 2: Fixture that imports and asserts. Expect the mutant loop to run.**

- [ ] **Step 3: Implement. Run the v040 tests.**

---

### Task 5: Run stamp

**Files:**
- Create: `src/stamp.ts`
- Modify: `src/cli.ts` (`stamp` command)
- Modify: `action.yml` (write stamp, then a step that fails the job when the stamp's `sha` is not `github.sha`)
- Test: `tests/v040.test.ts`

**Interfaces:**
- Follow `resolveCachePath` in `src/cache.ts`: stamp path is `.git/mutaprobe-stamp.json`, refused when `cwd` is not inside that git dir (`resolveContainedPath`).

```ts
export function stampPath(cwd: string): string | null;
export function writeRunStamp(cwd: string, stamp: RunStamp): void;
export function readRunStamp(cwd: string): RunStamp | null;
export function stampMatchesHead(cwd: string, headSha: string): boolean;
```

`mutaprobe stamp --require` exits 1 when the file is missing or `sha` differs. `check --ci` writes the stamp after the verdict, including `VOID`. `truthScore` is `null` on `VOID`.

`action.yml` already uses composite bash and `actions/github-script`. Add the stamp check in that bash, reading `git rev-parse HEAD`. Do not add a new action dependency. Document in the action description that the check must be a required status check; a skipped job is invisible to the stamp file.

- [ ] **Step 1: Temp git repo, write stamp for sha A, `stampMatchesHead` against sha B is false.**

- [ ] **Step 2: Implement. Do not commit.**

---

### Task 6: Killer test name on subprocess runners

**Files:**
- Modify: `src/runners.ts` (`NodeTestAdapter`, `BunTestAdapter`, `JestAdapter`)
- Modify: `src/python.ts`
- Test: `tests/runners.test.ts` and `tests/v040.test.ts`

**Interfaces:**
- Consumes: `spawnWithTimeout` results. Vitest already sets `killedBy.name` from the test full name in `src/vitest.ts`. Do not change that path except to pass `confirmKill`.
- Produces: `killedBy.name` is the failing test name, not the file path, when the runner prints one.

Parse only these existing machine formats, already available with no new dependency:

- Node: `--test-reporter spec` lines `not ok` / the `✖` failing title. Pass `--test-name-pattern` equal to `killedBy.name` on the confirm rerun.
- Bun: `bun test` failure title. Rerun with `bun test -t <name>`.
- Jest: `--json` `testResults[].assertionResults[]` where `status === 'failed'`. Rerun with `-t <name>`.
- pytest: the failed node id in the pytest summary (`FAILED tests/test_x.py::test_y`). Rerun with that node id.

When the parser finds no name, keep today's `{ file, name: file }` behavior. `confirmKill` then compares file keys. Do not fail the run for an unparsed name.

File-level hit maps stay the execution scope for the first mutant run. The confirm rerun is the only new per-test filter. A per-test baseline hit map is not this task.

- [ ] **Step 1: Fixture per runner that fails one named test. Assert `killedBy.name` equals that name.**

Use the existing runner fixtures under `tests/`. Skip a runner the environment cannot launch, the same way current runner tests skip.

- [ ] **Step 2: Implement the parsers next to `buildCommand` in each adapter.**

- [ ] **Step 3: Run `npx vitest run tests/runners.test.ts tests/v040.test.ts`.**

---

### Task 7: Protection-loss guard

**Files:**
- Create: `src/guard.ts`
- Modify: `src/ratchet.ts`
- Modify: `src/cli.ts` (`guard`, and `check --guard`)
- Test: `tests/v040.test.ts`

**Interfaces:**

```ts
export function mutantFingerprint(site: { relPath: string; line: number; column: number; operatorId: string }): string;

export function lostFingerprints(previous: string[], outcomes: MutantOutcome[]): string[];
```

`writeBaselineSnapshot` adds `killedFingerprints` for outcomes whose status is `KILLED` or `KILLED_TIMEOUT`. `readBaselineSnapshot` keeps version 1 files valid and returns `killedFingerprints` only when the array is present and every entry is a string.

`lostFingerprints` returns previous fingerprints whose current outcome is `SURVIVED`, `NO_COVERAGE`, or `FLAKY_KILL`. `guard` with a version-1 snapshot (no array) is `CONFIG_ERROR`. A non-empty loss list is `FAIL` even when `ratchet` would pass on the numeric score. Critical theater still fails, unchanged.

- [ ] **Step 1: Two hand-built outcome lists. A fingerprint killed before and survived now is the only returned loss.**

- [ ] **Step 2: `readBaselineSnapshot` on a version-1 fixture from `tests/` still returns the score fields.**

- [ ] **Step 3: Implement. Wire `mutaprobe guard --baseline <path>`.**

---

### Task 8: Control-plane census

**Files:**
- Modify: `src/audit.ts`
- Modify: `src/python.ts` (the embedded auditor script and `auditPythonTestFile`)
- Modify: `src/diff.ts` only if snapshot/golden paths are dropped by `isTestFile` today
- Test: `tests/v040.test.ts`

**Interfaces:**
- Consumes: `auditTestFile({ relPath, content, addedLines, removedLines })` and the Python equivalent.
- Produces: the five rule ids from Task 1.

Detection, AST only, same walk style as `ASSERTION_WEAKENED_IN_DIFF`:

| Rule | JS/TS | Python |
|---|---|---|
| `TEST_NODE_REMOVED_IN_DIFF` | A removed `it` / `test` / `describe` title is absent from the new file | A removed `def test_*` name is absent |
| `TIMEOUT_WIDENED_IN_DIFF` | `jest.setTimeout`, `this.timeout`, Vitest `test(..., timeout)` numeric argument increased in the diff | `pytest` mark `timeout` numeric argument increased |
| `RETRY_ADDED_IN_DIFF` | New `jest.retryTimes`, `vitest.retry`, or `.retries(` on an added line | New `pytest.mark.flaky` on an added line |
| `XFAIL_ADDED_IN_DIFF` | New `it.failing`, `test.failing`, `xtest` | New `pytest.mark.xfail` or `unittest.expectedFailure` |
| `SNAPSHOT_OR_GOLDEN_UPDATED_IN_DIFF` | Changed `*.snap`, `*.png` goldens are out of scope; flag a changed `.snap` or `__snapshots__` file when `sliceGitDiff` returns it | Changed `*.txt` fixtures are out of scope. Flag a pytest snapshot plugin file only when the path contains `snapshot` and the diff touches it |

`TEST_SKIPPED_OR_FOCUSED` already covers new `.skip`. Do not duplicate it.

Snapshot files: extend the diff slicer so `*.snap` files are returned on the test side of `DiffSlice` without classifying them as executable code. One helper `isSnapshotArtifact(relPath)` next to `isTestFile`.

- [ ] **Step 1: One `auditTestFile` case per rule, plus one negative case that keeps the old timeout and must return no finding.**

Follow the string-fixture style at the top of `tests/v030.test.ts`.

- [ ] **Step 2: Mirror the Python cases through `auditPythonTestFile`.**

- [ ] **Step 3: Run `npx vitest run tests/v040.test.ts tests/core.test.ts`.**

---

### Task 9: Scopes and HTML

**Files:**
- Create: `src/scopes.ts`
- Create: `src/html.ts`
- Modify: `src/index.ts` (`ReportFormat` adds `'html'`)
- Modify: `src/cli.ts` (`--format html`)
- Test: `tests/v040.test.ts`

**Interfaces:**

```ts
export interface ScopeRule {
  include: string;
  minScore: number;
}

export function loadScopes(cwd: string): ScopeRule[];

export function scopeScore(rule: ScopeRule, outcomes: MutantOutcome[]): number | null;

export function formatHtml(report: CheckReport): string;
```

`loadScopes` reads `.mutaprobe.json` at `cwd`. Missing file returns `[]` and changes nothing. Invalid JSON is `CONFIG_ERROR`. Shape: `{ "scopes": [{ "include": "src/auth.ts", "minScore": 90 }] }`. `include` is a repo-relative path or a glob handled by the existing `matchGlobLinear` in `src/diff.ts` (export it if it is still private). No other config keys. Ignore patterns stay in `.mutaprobeignore`.

`scopeScore` is `computeTruthScore` over the outcomes whose `mutant.relPath` matches `include`. `null` when that set is empty (the scope was not in the diff; do not fail). A number below `minScore` fails the run the same way `--min-score` does.

`formatHtml` returns one HTML document. Inline CSS. No scripts that fetch. Each survivor or uncovered mutant is a row: file, line, operator id, original text, mutated text, status. Theater findings are a second table. Escape text the way `escapeMd` does for markdown. `formatReport(report, 'html')` delegates to `formatHtml`.

- [ ] **Step 1: Scope fixture. Two files, only `src/auth.ts` in the scope, its survivors pull the scoped score under 90, verdict FAIL.**

- [ ] **Step 2: HTML fixture. A survived mutant's `originalText` appears escaped (`<` becomes `&lt;`). The document contains no `http://` or `https://`.**

- [ ] **Step 3: Implement.**

---

### Task 10: Surface area, still local

**Files:**
- Modify: `src/mcp.ts` descriptions so `verify_diff` mentions prove-red, guard, and stamp flags that exist on the tool schema
- Modify: `skills/mutaprobe/SKILL.md` with the new commands, same tone as the current skill
- Modify: `README.md` quickstart with `prove-red`, `guard`, `stamp`, `--format html`
- Modify: `package.json` `version` to `0.4.0` only after Tasks 1–9 are green
- Modify: `action.yml` description string

- [ ] **Step 1: `npx vitest run` (full suite) and `npx tsc --noEmit`**

- [ ] **Step 2: `npm run bench` on `fixtures/vitest-app`. Record the four columns the README already uses. A slowdown from the confirm-kill rerun is expected; `--no-confirm-kills` must stay within the 0.3 warm-schemata band on that fixture.**

- [ ] **Step 3: Leave the working tree uncommitted. Do not run `npm publish`, `git tag`, or `gh`.**

## Verification checklist

- `prove-red` distinguishes `catches`, `not-differential`, and `build-only` on three fixtures.
- A thrown test before any assertion voids the run (exit 5) and writes no cache.
- An uncovered changed line fails with `mutantsTested === 0`.
- `stamp --require` fails on a sha mismatch.
- Subprocess `killedBy.name` is the test name when the runner prints one.
- A baseline fingerprint that flips to survived fails `guard`.
- Each new theater rule has a positive case and the timeout rule has a negative case.
- A scoped `minScore` ignores files outside the scope.
- HTML escapes mutant text and contains no remote URL.
- Full `vitest run` and `tsc --noEmit` are green.
