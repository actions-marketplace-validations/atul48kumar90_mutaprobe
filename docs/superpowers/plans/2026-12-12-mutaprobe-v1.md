# `mutaprobe` v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `mutaprobe`, a lean, zero-config TypeScript/JavaScript AI test-integrity tool combining a `<100ms` runner-agnostic static test-theater auditor with a ~50ms/mutant warm in-process Vitest Mutant Schemata engine, shipped as CLI, Claude Code `Stop` hook, `SKILL.md`, 2-tool MCP server, and GitHub Action.

**Architecture:** Pure `core/*` modules (`diff-slicer`, `theater-auditor`, `mutant-planner`, `schemata-emitter`, `orchestrator`, `reporter`) operate on strings/ASTs with zero runner coupling. `runners/vitest-adapter.ts` boots Vitest once with an `enforce: 'pre'` Vite transform plugin and native `vitest.provide('mutaprobeActiveMutant', id)` / `inject('mutaprobeActiveMutant')` switching, routing each covered mutant only to the tests recorded in its baseline hit map (`bail: 1`). Thin `integrations/*` wrappers expose CLI, `<100ms` Stop hook, 2-tool MCP stdio server, `init`, and GitHub Action.

**Tech Stack:** TypeScript 5.x (Node ≥ 20 ESM), `typescript` Compiler API, `magic-string`, `vitest` (programmatic `createVitest` API).

## Global Constraints

- Repository path: `/Users/atulkarn/Desktop/mutaprobe` (standalone repo; never touch `/Users/atulkarn/Desktop/Terac`).
- Package name: `mutaprobe`, MIT license, Node.js ≥ 20, ESM (`"type": "module"`).
- Minimal runtime dependencies: `typescript` and `magic-string` only (`vitest` as optional peerDependency + devDependency). Zero LLM SDKs, zero network calls.
- Deterministic output: sorted file paths and mutant IDs `(file, line, col, operatorId)`.
- Exit codes: `0` PASS / NO_EXECUTABLE_CHANGES, `1` FAIL (CLI/CI), `2` BLOCK (Claude Code Stop Hook), `3` BASELINE_FAILED, `4` CONFIG_ERROR.
- Never include `Made with [Cursor]` in any commit message or PR body.

---

### Task 1: Project Scaffolding & Canonical Core Types

**Files:**
- Create: `/Users/atulkarn/Desktop/mutaprobe/package.json`
- Create: `/Users/atulkarn/Desktop/mutaprobe/tsconfig.json`
- Create: `/Users/atulkarn/Desktop/mutaprobe/vitest.config.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/.gitignore`
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/core/types.ts`
- Test: `/Users/atulkarn/Desktop/mutaprobe/tests/core/types.test.ts`

**Interfaces:**
- Produces: Canonical TypeScript types in `src/core/types.ts`: `Severity`, `DiffMode`, `FileDiffSpan`, `DiffSlice`, `TheaterRuleId`, `TheaterFinding`, `MutantOperatorId`, `MutantSite`, `SchemataFileResult`, `SchemataPlan`, `TestRef`, `MutantStatus`, `MutantOutcome`, `BaselineResult`, `CheckOptions`, `CheckVerdict`, `ExitCode`, `CheckReport`.

- [ ] **Step 1: Scaffold `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`**

Write `package.json`:
```json
{
  "name": "mutaprobe",
  "version": "0.1.0",
  "description": "Sub-second diff-scoped Mutant Schemata & AI test-theater detector for Vitest and TS/JS coding agents",
  "license": "MIT",
  "type": "module",
  "engines": { "node": ">=20.0.0" },
  "bin": { "mutaprobe": "./dist/integrations/cli.js" },
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "files": ["dist", "skills", "action.yml", "README.md", "LICENSE"],
  "scripts": {
    "build": "tsc -p tsconfig.json && chmod +x dist/integrations/cli.js",
    "test": "vitest run",
    "typecheck": "tsc --noEmit",
    "bench": "tsx scripts/bench.ts"
  },
  "dependencies": {
    "magic-string": "^0.30.17",
    "typescript": "^5.8.2"
  },
  "peerDependencies": {
    "vitest": ">=2.0.0"
  },
  "peerDependenciesMeta": {
    "vitest": { "optional": true }
  },
  "devDependencies": {
    "@types/node": "^22.13.0",
    "tsx": "^4.19.3",
    "vitest": "^3.1.1"
  }
}
```

Write `tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2022"],
    "outDir": "dist",
    "rootDir": "src",
    "declaration": true,
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "sourceMap": true
  },
  "include": ["src/**/*"]
}
```

Write `vitest.config.ts`:
```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 30000,
  },
});
```

Write `.gitignore`:
```
node_modules/
dist/
coverage/
*.tsbuildinfo
.DS_Store
```

- [ ] **Step 2: Write `src/core/types.ts` with all shared contracts**

Define all shared types (`Severity = 'CRITICAL' | 'HIGH'`, `TheaterRuleId`, `MutantOperatorId` for the 8 operators, `MutantSite`, `DiffSlice`, `CheckReport`, `ExitCode` constants `PASS=0, FAIL=1, HOOK_BLOCK=2, BASELINE_FAILED=3, CONFIG_ERROR=4`, `computeTruthScore` pure helper).

- [ ] **Step 3: Write unit test `tests/core/types.test.ts` for `computeTruthScore` and exit code constants**

```ts
import { describe, it, expect } from 'vitest';
import { computeTruthScore, EXIT_CODES } from '../../src/core/types.js';

describe('types & scoring', () => {
  it('returns 100 when zero mutants and zero theater findings', () => {
    expect(computeTruthScore({ total: 0, killed: 0, timeout: 0, theaterFindings: 0 })).toBe(100);
  });

  it('floors percentage of killed + timeout over total', () => {
    expect(computeTruthScore({ total: 3, killed: 2, timeout: 0, theaterFindings: 0 })).toBe(66);
    expect(computeTruthScore({ total: 4, killed: 2, timeout: 1, theaterFindings: 0 })).toBe(75);
  });

  it('exports stable exit codes', () => {
    expect(EXIT_CODES).toEqual({
      PASS: 0,
      FAIL: 1,
      HOOK_BLOCK: 2,
      BASELINE_FAILED: 3,
      CONFIG_ERROR: 4,
    });
  });
});
```

- [ ] **Step 4: Install dependencies, run tests & build**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npm install && npm test && npm run typecheck`
Expected: PASS (3 tests passing, 0 type errors).

- [ ] **Step 5: Commit**

```bash
git -C /Users/atulkarn/Desktop/mutaprobe add package.json package-lock.json tsconfig.json vitest.config.ts .gitignore src/core/types.ts tests/core/types.test.ts
git -C /Users/atulkarn/Desktop/mutaprobe commit -m "chore: scaffold mutaprobe TypeScript package and core types"
```

---

### Task 2: `diff-slicer` (`src/core/diff-slicer.ts`)

**Files:**
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/core/diff-slicer.ts`
- Test: `/Users/atulkarn/Desktop/mutaprobe/tests/core/diff-slicer.test.ts`

**Interfaces:**
- Consumes: `DiffMode`, `DiffSlice`, `FileDiffSpan` from `src/core/types.ts`.
- Produces:
  - `parseUnifiedDiff(rawDiff: string, cwd: string): DiffSlice`
  - `isTestFile(relPath: string): boolean`
  - `isSupportedCodeFile(relPath: string): boolean`
  - `sliceGitDiff(options: { cwd: string; mode: DiffMode; baseRef?: string; files?: string[] }): Promise<DiffSlice>`

- [ ] **Step 1: Write failing tests in `tests/core/diff-slicer.test.ts`**

Cover:
1. Parsing `git diff -U0` hunks (`@@ -10,2 +10,3 @@`, `@@ -0,0 +1,20 @@`, `@@ -5 +5,0 @@`) into exact 1-based `addedLines: number[]` and `removedLines: string[]`.
2. Splitting source vs test files (`src/auth.ts` vs `src/auth.test.ts`, `__tests__/cart.spec.tsx`), ignoring `.d.ts`, `.md`, `dist/`, `node_modules/`.
3. End-to-end `sliceGitDiff` in a temporary real git repo testing `working` (unstaged + untracked), `staged`, and `range` (`HEAD~1..HEAD`), plus deterministic lexicographic sorting.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/diff-slicer.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `src/core/diff-slicer.ts`**

Implement pure `parseUnifiedDiff`, `isTestFile`, `isSupportedCodeFile`, and `sliceGitDiff` (using `execFileSync('git', ...)` with `-U0 --no-color --diff-filter=AM`, plus `git ls-files --others --exclude-standard` for untracked files in `working` mode so newly created AI source/test files are included).

- [ ] **Step 4: Run tests to verify pass**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/diff-slicer.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C /Users/atulkarn/Desktop/mutaprobe add src/core/diff-slicer.ts tests/core/diff-slicer.test.ts
git -C /Users/atulkarn/Desktop/mutaprobe commit -m "feat: add git diff-slicer for source and test spans"
```

---

### Task 3: `<100ms` Static `theater-auditor` (`src/core/theater-auditor.ts`)

**Files:**
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/core/theater-auditor.ts`
- Test: `/Users/atulkarn/Desktop/mutaprobe/tests/core/theater-auditor.test.ts`

**Interfaces:**
- Consumes: `FileDiffSpan`, `TheaterFinding`, `TheaterRuleId` from `src/core/types.ts`.
- Produces:
  - `auditTestFile(file: { relPath: string; content: string; addedLines: Set<number>; removedLines: string[] }): TheaterFinding[]`
  - `auditTestFiles(spans: FileDiffSpan[]): Promise<TheaterFinding[]>`

- [ ] **Step 1: Write failing tests in `tests/core/theater-auditor.test.ts`**

Test every single one of the 6 rules with both positive (should flag) and negative (must NOT false-flag) cases:
1. `SELF_MOCKING_TARGET`: flags `vi.mock('./auth')` in `auth.test.ts` when `./auth` is imported; does NOT flag mocking `./logger` or `node:fs`.
2. `ZERO_ASSERTION_TEST`: flags `it('works', () => { doWork(); })`; does NOT flag `it('works', () => { assertValidUser(doWork()); })` (custom helper matching `/assert|expect|verify|check/i`).
3. `ASSERTION_REMOVED_IN_DIFF`: flags when `removedLines` contains `expect(total).toBe(10)` and added hunk has 0 assertions; does NOT flag refactored assertions where added count ≥ removed count.
4. `TEST_SKIPPED_OR_FOCUSED`: flags `it.skip(...)`, `test.only(...)`, `xit(...)` on changed lines.
5. `TAUTOLOGY_ASSERTION`: flags `expect(true).toBe(true)`, `expect(result).toEqual(result)`; does NOT flag `expect(result).toBe(expected)`.
6. `WEAK_ASSERTION_ONLY` (`HIGH` tier): flags test whose *only* assertions are `expect(x).toBeDefined()` / `expect(fn).not.toThrow()`; does NOT flag when paired with a real value assertion like `expect(x.id).toBe('123')`.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/theater-auditor.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/core/theater-auditor.ts`**

Use `ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true)` for fast syntax-only AST traversal. Sort findings deterministically by `(file, line, ruleId)`.

- [ ] **Step 4: Run tests to verify pass**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/theater-auditor.test.ts`
Expected: PASS (under 100ms).

- [ ] **Step 5: Commit**

```bash
git -C /Users/atulkarn/Desktop/mutaprobe add src/core/theater-auditor.ts tests/core/theater-auditor.test.ts
git -C /Users/atulkarn/Desktop/mutaprobe commit -m "feat: add sub-100ms AST static test-theater auditor"
```

---

### Task 4: Tiered Semantic `mutant-planner` (`src/core/mutant-planner.ts`)

**Files:**
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/core/mutant-planner.ts`
- Test: `/Users/atulkarn/Desktop/mutaprobe/tests/core/mutant-planner.test.ts`

**Interfaces:**
- Consumes: `FileDiffSpan`, `MutantOperatorId`, `MutantSite` from `src/core/types.ts`.
- Produces:
  - `planMutantsForFile(file: { absPath: string; relPath: string; content: string; addedLines: Set<number> }): MutantSite[]`
  - `planMutants(spans: FileDiffSpan[], options?: { maxMutants?: number }): Promise<MutantSite[]>`

- [ ] **Step 1: Write failing tests in `tests/core/mutant-planner.test.ts`**

Test:
1. All 8 operators emit exact `start`, `end`, `kind` (`'expr' | 'stmt'`), `tier`, `originalText`, `mutatedText`, `hint`:
   - `GUARD_FORCE_TRUE` / `GUARD_FORCE_FALSE` on `if (isAdmin(u))`
   - `EARLY_RETURN_DROP` on `if (!ok) return null;`
   - `THROW_DROP` on `throw new Error('denied');`
   - `AWAIT_DROP` on `await save(x)`
   - `CATCH_SWALLOW` on `catch (e) { report(e); }`
   - `BOUNDARY_SHIFT` on `<`, `<=`, `>`, `>=`
   - `EQUALITY_FLIP` on `===`, `!==`, `==`, `!=`
   - `LOGICAL_OR_RETURN_FLIP` on `&&`/`||`, `!cond`, `return true`/`false`, `a ?? b`
2. Noise pruning: skips type aliases/interfaces, imports/exports, `console.log(...)`, `logger.warn(...)`, error message strings.
3. Top-level tagging (`isTopLevel: true` outside functions vs `false` inside functions).
4. Deterministic sorting + `maxMutants` cap prioritizes `CRITICAL` over `HIGH` evenly across files and assigns contiguous 1-based `id`s (`1..N`).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/mutant-planner.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/core/mutant-planner.ts`**

Walk TS AST tracking `functionDepth` and `inPrunedSubtree`. Include a concise, deterministic `fixHint` string per mutant site (used directly in CLI/MCP/PR output — eliminates the need for a separate MCP tool).

- [ ] **Step 4: Run tests to verify pass**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/mutant-planner.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C /Users/atulkarn/Desktop/mutaprobe add src/core/mutant-planner.ts tests/core/mutant-planner.test.ts
git -C /Users/atulkarn/Desktop/mutaprobe commit -m "feat: add 8-operator tiered semantic mutant-planner with noise pruning"
```

---

### Task 5: In-Memory `schemata-emitter` (`src/core/schemata-emitter.ts`)

**Files:**
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/core/schemata-emitter.ts`
- Test: `/Users/atulkarn/Desktop/mutaprobe/tests/core/schemata-emitter.test.ts`

**Interfaces:**
- Consumes: `MutantSite`, `SchemataFileResult`, `SchemataPlan` from `src/core/types.ts`.
- Produces:
  - `emitSchemataForFile(absPath: string, content: string, mutants: MutantSite[]): SchemataFileResult`
  - `buildSchemataPlan(mutants: MutantSite[]): Promise<SchemataPlan>`

- [ ] **Step 1: Write failing tests in `tests/core/schemata-emitter.test.ts`**

Test:
1. Expression mutant wraps cleanly in `(__MP_H__(id), globalThis.__MP_M__ === id ? (mutated) : (original))`, transpiles cleanly via `ts.transpileModule`, preserves original behavior when `__MP_M__ = 0`, activates mutated behavior when `__MP_M__ = id`, and invokes `__MP_HIT__(id)` ONLY when `__MP_M__ === 0`.
2. Statement mutants (`THROW_DROP`, `EARLY_RETURN_DROP`, `CATCH_SWALLOW`) wrap cleanly in `if ((__MP_H__(id), globalThis.__MP_M__ !== id)) { ... }`.
3. **Nested mutants** (e.g., `if (a <= b && c === d)` with `GUARD_FORCE_TRUE`, `BOUNDARY_SHIFT`, `EQUALITY_FLIP`, and `LOGICAL_OR_RETURN_FLIP` on the exact same line!) emit syntactically valid TypeScript and activate each mutant independently without corrupting offsets!
4. Source map is generated and preserves original line numbers.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/schemata-emitter.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/core/schemata-emitter.ts`**

Use `MagicString`. Handle nested/identical spans carefully:
- Group mutants with identical `(start, end)` into a single chained ternary (`__MP_M__ === 1 ? (m1) : __MP_M__ === 2 ? (m2) : (orig)`), so `GUARD_FORCE_TRUE` + `GUARD_FORCE_FALSE` on the same `if` condition compose cleanly!
- Apply nested spans using `prependLeft` / `appendRight` ordered outermost-to-innermost so inner replacements sit cleanly inside the `original` branch of outer replacements!
- Prepend the tiny 1-line helper: `const __MP_H__=(id:number)=>{if((globalThis as any).__MP_M__===0)(globalThis as any).__MP_HIT__?.(id);};`

- [ ] **Step 4: Run tests to verify pass**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/schemata-emitter.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C /Users/atulkarn/Desktop/mutaprobe add src/core/schemata-emitter.ts tests/core/schemata-emitter.test.ts
git -C /Users/atulkarn/Desktop/mutaprobe commit -m "feat: add MagicString single-pass Mutant Schemata emitter"
```

---

### Task 6: Warm Vitest Adapter + Real Fixture App (`src/runners/*` & `fixtures/vitest-app/`)

**Files:**
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/runners/adapter.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/runners/vitest-setup.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/runners/vitest-adapter.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/fixtures/vitest-app/package.json`
- Create: `/Users/atulkarn/Desktop/mutaprobe/fixtures/vitest-app/src/pricing.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/fixtures/vitest-app/src/auth.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/fixtures/vitest-app/tests/pricing.test.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/fixtures/vitest-app/tests/auth.test.ts`
- Test: `/Users/atulkarn/Desktop/mutaprobe/tests/runners/vitest-adapter.test.ts`

**Interfaces:**
- Consumes: `SchemataPlan`, `MutantSite`, `BaselineResult`, `MutantOutcome`, `TestRef` from `src/core/types.ts`.
- Produces:
  - `RunnerAdapter` interface + `detectVitest(cwd: string): Promise<boolean>` in `src/runners/adapter.ts`
  - `VitestAdapter` class implementing `RunnerAdapter` in `src/runners/vitest-adapter.ts`

- [ ] **Step 1: Create `fixtures/vitest-app/` with realistic TS code + deliberate strong & hollow tests**

`src/pricing.ts`: discount calculation (`price >= 100`, `percent > 0 && percent <= 50`, `throw` on negative price) + an uncovered helper branch.  
`src/auth.ts`: `deleteWorkspace(user, repo)` with `if (!user.isAdmin) throw new Error('Forbidden')` and `await repo.remove(id)`.  
`tests/pricing.test.ts`: strong test killing boundary/equality mutants + weak test leaving `>=` boundary or negative throw untested.  
`tests/auth.test.ts`: hollow test that only checks `toBeDefined()` on admin path, letting `GUARD_FORCE_TRUE` / `THROW_DROP` survive!

- [ ] **Step 2: Write failing integration test `tests/runners/vitest-adapter.test.ts`**

Verify:
1. Single `VitestAdapter` instance runs `runBaseline` once, captures exact `{ mutantId -> TestRef[] }` hit map, identifies `NO_COVERAGE` on the uncovered branch.
2. Warm kill loop flips `provide('mutaprobeActiveMutant', id)` and runs only covering tests with `bail: 1`:
   - Strong-tested mutants return `KILLED` with `killedBy`.
   - Hollow-tested `auth.ts` guard mutant returns `SURVIVED`.
   - Infinite-loop mutant returns `KILLED_TIMEOUT` within adaptive timeout.
3. Baseline failure returns `ok: false` (`BASELINE_FAILED`) without mutating.
4. Zero files modified on disk inside `fixtures/vitest-app/`.

- [ ] **Step 3: Implement `src/runners/adapter.ts`, `src/runners/vitest-setup.ts`, `src/runners/vitest-adapter.ts`**

Key implementation details:
- Use dynamic `import('vitest/node')` resolved from target `cwd` (falling back to local `vitest/node`) so `mutaprobe` always matches the target repo's Vitest version cleanly.
- Inject `enforce: 'pre'` Vite plugin matching `path.resolve(id.split('?')[0])` against `plan.filesByAbsPath`.
- `vitest-setup.ts`: calls `inject('mutaprobeActiveMutant')` inside `beforeAll` / `beforeEach`, sets `globalThis.__MP_M__`, registers `globalThis.__MP_HIT__` during baseline (`__MP_M__ === 0`), and stores `{ [testFullName]: number[] }` on `ctx.task.meta.mutaprobeHits` in `afterEach`.
- Orchestrator reads `task.meta.mutaprobeHits` from Vitest's state after `runBaseline` to construct `hitMap`, then runs each covered mutant via `vitest.provide('mutaprobeActiveMutant', mutant.id)` + `vitest.runTestSpecifications(...)` (with `testNamePattern` / `bail: 1` + timeout race).

- [ ] **Step 4: Run integration tests to verify pass**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/runners/vitest-adapter.test.ts`
Expected: PASS (warm mutant kill loop runs in ~50–150ms per mutant).

- [ ] **Step 5: Commit**

```bash
git -C /Users/atulkarn/Desktop/mutaprobe add src/runners/ fixtures/vitest-app/ tests/runners/vitest-adapter.test.ts
git -C /Users/atulkarn/Desktop/mutaprobe commit -m "feat: add 1-boot warm Vitest Mutant Schemata adapter and fixture app"
```

---

### Task 7: Orchestrator & Formatters (`src/core/orchestrator.ts`, `src/core/reporter.ts`, `src/index.ts`)

**Files:**
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/core/orchestrator.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/core/reporter.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/index.ts`
- Test: `/Users/atulkarn/Desktop/mutaprobe/tests/core/orchestrator.test.ts`

**Interfaces:**
- Consumes: `sliceGitDiff`, `auditTestFiles`, `planMutants`, `buildSchemataPlan`, `VitestAdapter`, `CheckOptions`, `CheckReport`.
- Produces:
  - `runAudit(options: CheckOptions): Promise<CheckReport>`
  - `runCheck(options: CheckOptions, adapterFactory?: () => RunnerAdapter): Promise<CheckReport>`
  - `formatReport(report: CheckReport, format: 'text' | 'json' | 'markdown' | 'hook'): string`

- [ ] **Step 1: Write failing tests in `tests/core/orchestrator.test.ts`**

Test:
1. `runCheck` returns `NO_EXECUTABLE_CHANGES` (`exitCode: 0`) in `<50ms` when diff touches only `.md` / `.css` / type files.
2. `runCheck` blocks (`exitCode: 1`, or `2` when `hookMode: true`) on `CRITICAL` theater finding, `NO_COVERAGE` critical mutant, or `CRITICAL` survivor.
3. `HIGH` survivor warns (`exitCode: 0`) by default and blocks (`exitCode: 1`) with `strict: true`.
4. `formatReport` produces clean Terminal output, valid JSON, sticky `<!-- mutaprobe-report -->` Markdown PR table, and compact `<25-line` Hook feedback block.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/orchestrator.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/core/orchestrator.ts`, `src/core/reporter.ts`, and `src/index.ts`**

Ensure every report includes explicit anti-silent-skip metadata (`mode`, `baseRef`, `filesScanned`, `mutantsGenerated`, `mutantsTested`, `elapsedMs`) and concise honest-scope footer in Markdown reports.

- [ ] **Step 4: Run tests to verify pass**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/core/orchestrator.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C /Users/atulkarn/Desktop/mutaprobe add src/core/orchestrator.ts src/core/reporter.ts src/index.ts tests/core/orchestrator.test.ts
git -C /Users/atulkarn/Desktop/mutaprobe commit -m "feat: add shared runAudit/runCheck orchestrator and multi-format reporter"
```

---

### Task 8: Integrations — CLI, `<100ms` Stop Hook, 2-Tool MCP Server, `init`, `SKILL.md`, & GitHub Action

**Files:**
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/integrations/claude-hook.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/integrations/mcp-server.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/integrations/init.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/src/integrations/cli.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/skills/mutaprobe/SKILL.md`
- Create: `/Users/atulkarn/Desktop/mutaprobe/action.yml`
- Test: `/Users/atulkarn/Desktop/mutaprobe/tests/integrations/integrations.test.ts`

**Interfaces:**
- Consumes: `runAudit`, `runCheck`, `formatReport` from `src/index.ts`.
- Produces:
  - `runClaudeStopHook(options: { cwd: string; mutate?: boolean }): Promise<{ exitCode: number; output: string }>`
  - `handleMcpRequest(req: JsonRpcRequest, cwd: string): Promise<JsonRpcResponse>` + `startMcpServer(cwd: string): void`
  - `runInit(options: { cwd: string; claudeHook?: boolean; skill?: boolean; mcp?: boolean; gha?: boolean; all?: boolean }): Promise<string[]>`
  - CLI entrypoint `#!/usr/bin/env node` supporting `check`, `audit`, `init`, `mcp`, `--help`, `--version`.

- [ ] **Step 1: Write failing tests in `tests/integrations/integrations.test.ts`**

Test:
1. `runClaudeStopHook`:
   - Fast-exits `0` when git diff has no changed test files.
   - Blocks (`exitCode: 2`) on `CRITICAL` theater finding in changed test file.
   - Anti-loop guard: increments `.git/mutaprobe-hook-state.json` for same `treeHash` and stops blocking (`exitCode: 0` with escalation notice) after 2 blocks on unchanged tree!
2. `handleMcpRequest`:
   - `initialize` returns protocol version + server info `mutaprobe`.
   - `tools/list` returns exactly 2 lean tools: `audit_tests` and `verify_diff`.
   - `tools/call` for `audit_tests` executes and returns structured content.
3. `runInit` creates/merges `.claude/settings.local.json`, `.agents/skills/mutaprobe/SKILL.md`, `.mcp.json`, and `.github/workflows/mutaprobe.yml` idempotently (running twice produces zero duplicate entries!).
4. CLI `dist/integrations/cli.js --help` and `audit` exit cleanly after build.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npx vitest run tests/integrations/integrations.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `claude-hook.ts`, `mcp-server.ts`, `init.ts`, `cli.ts`, `skills/mutaprobe/SKILL.md`, `action.yml`**

Keep zero extra runtime dependencies: parse CLI args cleanly with Node's built-in `util.parseArgs`, and implement stdio JSON-RPC 2.0 framing (`Content-Length` + newline-delimited JSON support) cleanly in ~120 lines in `mcp-server.ts`.

- [ ] **Step 4: Build & run full test suite**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npm run build && npm test && npm run typecheck`
Expected: PASS (all unit + e2e + integration tests green).

- [ ] **Step 5: Commit**

```bash
git -C /Users/atulkarn/Desktop/mutaprobe add src/integrations/ skills/ action.yml tests/integrations/integrations.test.ts
git -C /Users/atulkarn/Desktop/mutaprobe commit -m "feat: add CLI, <100ms Claude Stop hook, 2-tool MCP server, skill, and GitHub Action"
```

---

### Task 9: Reproducible Benchmark Script (`scripts/bench.ts`), `README.md`, & `LICENSE`

**Files:**
- Create: `/Users/atulkarn/Desktop/mutaprobe/scripts/bench.ts`
- Create: `/Users/atulkarn/Desktop/mutaprobe/README.md`
- Create: `/Users/atulkarn/Desktop/mutaprobe/LICENSE`

- [ ] **Step 1: Implement `scripts/bench.ts`**

Run identical diff mutations on `fixtures/vitest-app/` comparing:
- **Shadow-Copy Baseline**: Copies fixture repo to `os.tmpdir()` per mutant, edits file on disk, spawns `npx vitest run` cold per mutant.
- **`mutaprobe` Warm Schemata**: Single warm `VitestAdapter` boot, in-memory `MagicString` transform, native `provide`/`inject` switching, per-test hit-map routing.
Print exact wall-clock timings, ms/mutant, and speedup multiplier (`Nx faster`).

- [ ] **Step 2: Run `npm run bench` and capture real measured numbers**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npm run bench`
Expected: Outputs reproducible wall-clock comparison table with `mutaprobe` dramatically faster than shadow-copy cold boots.

- [ ] **Step 3: Write `README.md` & MIT `LICENSE`**

Include:
- Crisp 1-paragraph hook + terminal output preview.
- Measured reproducible benchmark table from Step 2 (with exact command `npm run bench`).
- 1-command install & setup (`npx mutaprobe`, `npx mutaprobe init --all`, Claude Code Stop Hook, MCP config for Cursor/Claude/Codex, `npx skills add`, GitHub Action YAML).
- Honest limitations section (what mutation testing proves vs. spec correctness).

- [ ] **Step 4: Final verification (`npm run build && npm test && npm run typecheck && npm pack --dry-run`)**

Run: `cd /Users/atulkarn/Desktop/mutaprobe && npm run build && npm test && npm run typecheck && npm pack --dry-run`
Expected: Clean build, 100% tests passing, clean npm tarball containing only `dist/`, `skills/`, `action.yml`, `README.md`, `LICENSE`.

- [ ] **Step 5: Commit**

```bash
git -C /Users/atulkarn/Desktop/mutaprobe add scripts/bench.ts README.md LICENSE
git -C /Users/atulkarn/Desktop/mutaprobe commit -m "docs: add reproducible benchmark script, README, and MIT license"
```
