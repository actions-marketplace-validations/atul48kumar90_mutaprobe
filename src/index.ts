import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { auditTestFiles } from './audit.js';
import { MutantCache } from './cache.js';
import { isPythonFile, normalizePosix, sliceGitDiff } from './diff.js';
import { readFileNoFollow, resolveContainedEntry } from './exec.js';
import { diffCoverage } from './coverage-gate.js';
import { lostFromPaired, matchShiftedSites, pairFingerprintStatus, parseFingerprint } from './guard.js';
import { formatHtml } from './html.js';
import { confirmKill, controlMutant, integrityVoid } from './integrity.js';
import { buildSchemataPlan, planMutants, planMutantsForFile } from './mutants.js';
import { runProveRed, type ProveRunner } from './prove-red.js';
import { isTestExcluded, loadScopes, repoRelativePath, scopeScore } from './scopes.js';
import { writeRunStamp } from './stamp.js';
import { detectPythonTests, PythonTestAdapter } from './python.js';
import { computeBaselineDelta, readBaselineSnapshot, writeBaselineSnapshot } from './ratchet.js';
import {
  autoSelectAdapter,
  BunTestAdapter,
  discoverTestFiles,
  JestAdapter,
  NodeTestAdapter,
} from './runners.js';
import { formatSarif } from './sarif.js';
import {
  computeTruthScore,
  EXIT_CODES,
  type BaselineDelta,
  type CheckOptions,
  type CheckReport,
  type CheckVerdict,
  type DiffMode,
  type ExitCode,
  type MutantOutcome,
  type ProveRedReport,
  type RepairTarget,
  type TestRef,
  type TheaterFinding,
} from './types.js';
import { VitestAdapter, type RunnerAdapter } from './vitest.js';
import { partitionDiffByWorkspace } from './workspace.js';

export * from './types.js';
export {
  sliceGitDiff,
  parseUnifiedDiff,
  isTestFile,
  isPythonFile,
  isSupportedCodeFile,
  loadIgnorePatterns,
  isIgnoredPath,
} from './diff.js';
export { auditTestFile, auditTestFiles } from './audit.js';
export {
  planMutantsForFile,
  planMutants,
  selectMutantBudget,
  emitSchemataForFile,
  buildSchemataPlan,
} from './mutants.js';
export { VitestAdapter, buildLegacyVitestExclude, detectVitest, prefersForksPool, type RunnerAdapter, type RunnerOptions } from './vitest.js';
export {
  NodeTestAdapter,
  BunTestAdapter,
  JestAdapter,
  detectNodeTest,
  detectBunTest,
  detectJest,
  detectRunner,
  autoSelectAdapter,
  discoverTestFiles,
} from './runners.js';
export {
  PythonTestAdapter,
  detectPythonTests,
  discoverPythonTestFiles,
  auditPythonTestFile,
  planPythonMutantsForFile,
  emitPythonSchemataForFile,
  resolvePythonBin,
} from './python.js';
export { formatSarif } from './sarif.js';
export { MutantCache, resolveCachePath } from './cache.js';
export { readBaselineSnapshot, writeBaselineSnapshot, computeBaselineDelta } from './ratchet.js';
export { partitionDiffByWorkspace, findNearestPackageRoot, isWorkspaceRepo, type WorkspaceGroup } from './workspace.js';
export { CONTROL_MUTANT_ID, confirmKill, controlMutant, integrityVoid } from './integrity.js';
export { diffCoverage, diffCoverageBlocks } from './coverage-gate.js';
export { classifyProveCase, detectProveRunner, judgeScopedTests, runProveRed, titlesOwningAddedLines } from './prove-red.js';
export { writeFileNoFollow } from './exec.js';
export { mutantFingerprint, lostFingerprints, killedFingerprints } from './guard.js';
export { loadScopes, scopeScore, isTestExcluded, repoRelativePath } from './scopes.js';
export { readRunStamp, stampMatchesHead, writeRunStamp, headSha } from './stamp.js';
export { formatHtml } from './html.js';
export { jestFailedFile, parseKillerName } from './killer.js';
export { pathMatchesPattern, isSnapshotArtifact } from './diff.js';

export type ReportFormat = 'text' | 'json' | 'markdown' | 'hook' | 'sarif' | 'html';

function emptySummary(): CheckReport['summary'] {
  return { killed: 0, timeout: 0, survived: 0, noCoverage: 0, inconclusive: 0, criticalBlocking: 0 };
}

function makeReport(
  startMs: number,
  fields: {
    verdict: CheckVerdict;
    exitCode: ExitCode;
    truthScore: number;
    mode: DiffMode;
    baseRef?: string;
    filesScanned: number;
    mutantsGenerated?: number;
    mutantsTested?: number;
    theaterFindings?: TheaterFinding[];
    outcomes?: MutantOutcome[];
    summary?: CheckReport['summary'];
    baselineDelta?: BaselineDelta;
    workspaces?: string[];
    errorMessage?: string;
    voidReason?: string;
    proveRed?: ProveRedReport;
  },
): CheckReport {
  return {
    verdict: fields.verdict,
    exitCode: fields.exitCode,
    truthScore: fields.truthScore,
    mode: fields.mode,
    baseRef: fields.baseRef,
    filesScanned: fields.filesScanned,
    mutantsGenerated: fields.mutantsGenerated ?? 0,
    mutantsTested: fields.mutantsTested ?? 0,
    elapsedMs: Math.round(performance.now() - startMs),
    theaterFindings: fields.theaterFindings ?? [],
    outcomes: fields.outcomes ?? [],
    summary: fields.summary ?? emptySummary(),
    ...(fields.baselineDelta ? { baselineDelta: fields.baselineDelta } : {}),
    ...(fields.workspaces && fields.workspaces.length > 1 ? { workspaces: fields.workspaces } : {}),
    ...(fields.errorMessage ? { errorMessage: fields.errorMessage } : {}),
    ...(fields.voidReason ? { voidReason: fields.voidReason } : {}),
    ...(fields.proveRed ? { proveRed: fields.proveRed } : {}),
  };
}

function hasLocalRunnerConfigSync(pkgDir: string, ecosystem: 'js' | 'python'): boolean {
  if (ecosystem === 'python') {
    return detectPythonTests(pkgDir);
  }
  for (const cfg of [
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.js',
    'vitest.config.mjs',
    'vite.config.ts',
    'vite.config.mts',
    'jest.config.cjs',
    'jest.config.js',
    'jest.config.mjs',
    'jest.config.ts',
    'jest.config.json',
    'bunfig.toml',
  ]) {
    if (fs.existsSync(path.join(pkgDir, cfg))) return true;
  }
  const pkgPath = path.join(pkgDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        scripts?: Record<string, string>;
        jest?: unknown;
      };
      if (pkg.jest || pkg.dependencies?.vitest || pkg.devDependencies?.vitest || pkg.dependencies?.jest || pkg.devDependencies?.jest) {
        return true;
      }
      if (pkg.scripts?.test && /\b(vitest|jest|bun\s+test|node\b[^|&;]*--test|borp)\b/.test(pkg.scripts.test)) {
        return true;
      }
    } catch {
      // ignore invalid package.json
    }
  }
  return false;
}

function buildRepairTarget(outcome: MutantOutcome, repoRoot: string, groupCwd: string): RepairTarget | undefined {
  if (outcome.status !== 'SURVIVED' && outcome.status !== 'NO_COVERAGE' && outcome.status !== 'FLAKY_KILL') return undefined;

  if (outcome.coveringTests.length > 0) {
    const firstFile = outcome.coveringTests[0].file;
    const absTest = path.isAbsolute(firstFile) ? firstFile : path.resolve(groupCwd, firstFile);
    const relTest = fs.existsSync(absTest) ? normalizePosix(path.relative(repoRoot, absTest)) : normalizePosix(firstFile);
    const names = [...new Set(outcome.coveringTests.map((t) => t.name).filter((n) => n && n !== firstFile))].slice(0, 5);
    return {
      suggestedTestFile: relTest,
      ...(names.length > 0 ? { coveringTestNames: names } : {}),
    };
  }

  // Infer matching test file for NO_COVERAGE mutants (probing workspace groupCwd first, then repoRoot)
  const relInGroup = normalizePosix(path.relative(groupCwd, outcome.mutant.absPath));
  const parsed = path.posix.parse(relInGroup);
  const stem = parsed.name;
  const candidates = isPythonFile(outcome.mutant.relPath)
    ? [
        `tests/test_${stem}.py`,
        `test/test_${stem}.py`,
        path.posix.join(parsed.dir, `test_${stem}.py`),
        path.posix.join(parsed.dir, `${stem}_test.py`),
      ]
    : [
        `tests/${stem}.test${parsed.ext}`,
        `tests/${stem}.spec${parsed.ext}`,
        `test/${stem}.test${parsed.ext}`,
        path.posix.join(parsed.dir, `${stem}.test${parsed.ext}`),
        path.posix.join(parsed.dir, `${stem}.spec${parsed.ext}`),
        path.posix.join(parsed.dir, '__tests__', `${stem}.test${parsed.ext}`),
      ];

  for (const base of [groupCwd, repoRoot]) {
    for (const cand of candidates) {
      const abs = path.resolve(base, cand);
      if (fs.existsSync(abs)) {
        return { suggestedTestFile: normalizePosix(path.relative(repoRoot, abs)) };
      }
    }
  }
  return undefined;
}

function finalizeVerdict(input: {
  theaterFindings: TheaterFinding[];
  outcomes: MutantOutcome[];
  strict: boolean;
  hookMode: boolean;
  cacheHits?: number;
  baselineDelta?: BaselineDelta;
  ratchet?: boolean;
  minScore?: number;
  scopeFailed?: boolean;
  guardFailed?: boolean;
  coverageFailed?: boolean;
}) {
  const summary = emptySummary();
  if (input.cacheHits && input.cacheHits > 0) summary.cacheHits = input.cacheHits;
  let criticalMutantGaps = 0;
  let highMutantGaps = 0;

  for (const o of input.outcomes) {
    if (o.status === 'KILLED') summary.killed += 1;
    else if (o.status === 'KILLED_TIMEOUT') summary.timeout += 1;
    else if (o.status === 'SURVIVED') {
      summary.survived += 1;
      if (o.mutant.tier === 'CRITICAL') criticalMutantGaps += 1;
      else highMutantGaps += 1;
    } else if (o.status === 'NO_COVERAGE') {
      summary.noCoverage += 1;
      if (o.mutant.tier === 'CRITICAL') criticalMutantGaps += 1;
      else highMutantGaps += 1;
    } else if (o.status === 'FLAKY_KILL') {
      summary.survived += 1;
      if (o.mutant.tier === 'CRITICAL') criticalMutantGaps += 1;
      else highMutantGaps += 1;
    } else {
      summary.inconclusive += 1;
    }
  }

  let criticalTheater = 0;
  let highTheater = 0;
  for (const f of input.theaterFindings) {
    if (f.tier === 'CRITICAL') criticalTheater += 1;
    else highTheater += 1;
  }

  summary.criticalBlocking =
    criticalTheater + criticalMutantGaps + (input.strict ? highTheater + highMutantGaps : 0);

  const truthScore = computeTruthScore({
    total: input.outcomes.length,
    killed: summary.killed,
    timeout: summary.timeout,
    theaterFindings: criticalTheater,
  });

  const scoreBelowMin = input.minScore !== undefined && truthScore < input.minScore;
  const scoreFailed =
    input.ratchet && input.baselineDelta
      ? criticalTheater > 0 || input.baselineDelta.regressed || scoreBelowMin
      : summary.criticalBlocking > 0 || scoreBelowMin;
  const failed = scoreFailed || Boolean(input.scopeFailed) || Boolean(input.guardFailed) || Boolean(input.coverageFailed);

  return {
    verdict: (failed ? 'FAIL' : 'PASS') as CheckVerdict,
    exitCode: (failed ? (input.hookMode ? EXIT_CODES.HOOK_BLOCK : EXIT_CODES.FAIL) : EXIT_CODES.PASS) as ExitCode,
    truthScore,
    summary,
  };
}

export async function runAudit(options: CheckOptions): Promise<CheckReport> {
  return runCheck({ ...options, auditOnly: true });
}

async function selectAdapterForGroup(
  groupCwd: string,
  ecosystem: 'js' | 'python',
  runner: CheckOptions['runner'],
  adapterFactory?: () => RunnerAdapter,
): Promise<RunnerAdapter> {
  if (adapterFactory) return adapterFactory();
  if (runner === 'python' || runner === 'pytest') return new PythonTestAdapter();
  if (ecosystem === 'python' && (!runner || runner === 'auto')) return new PythonTestAdapter();
  switch (runner) {
    case 'vitest':
      return new VitestAdapter();
    case 'node':
      return new NodeTestAdapter();
    case 'bun':
      return new BunTestAdapter();
    case 'jest':
      return new JestAdapter();
    default:
      return autoSelectAdapter(groupCwd);
  }
}

export async function runCheck(
  options: CheckOptions,
  adapterFactory?: () => RunnerAdapter,
): Promise<CheckReport> {
  const startMs = performance.now();
  const mode = options.files && options.files.length > 0 ? 'files' : options.mode ?? 'working';
  const strict = options.strict ?? false;
  const hookMode = options.hookMode ?? false;
  const maxMutants = options.maxMutants ?? 30;
  const baselineSnapshot = options.baselinePath
    ? readBaselineSnapshot(path.resolve(options.cwd, options.baselinePath))
    : null;
  if (options.guard && !baselineSnapshot?.killedFingerprints) {
    return makeReport(startMs, {
      verdict: 'CONFIG_ERROR',
      exitCode: EXIT_CODES.CONFIG_ERROR,
      truthScore: 0,
      mode,
      baseRef: options.baseRef,
      filesScanned: 0,
      errorMessage: options.baselinePath
        ? `Baseline snapshot "${options.baselinePath}" has no killedFingerprints — rewrite it with --write-baseline.`
        : '--guard requires --baseline <path> written by this version (use --write-baseline).',
    });
  }
  if (options.proveRed && !options.baseRef) {
    return makeReport(startMs, {
      verdict: 'CONFIG_ERROR',
      exitCode: EXIT_CODES.CONFIG_ERROR,
      truthScore: 0,
      mode,
      baseRef: options.baseRef,
      filesScanned: 0,
      errorMessage: '--prove-red requires --base <ref>.',
    });
  }
  const scopes = loadScopes(options.cwd);
  if (!scopes.ok) {
    return makeReport(startMs, {
      verdict: 'CONFIG_ERROR',
      exitCode: EXIT_CODES.CONFIG_ERROR,
      truthScore: 0,
      mode,
      baseRef: options.baseRef,
      filesScanned: 0,
      errorMessage: scopes.error,
    });
  }

  const stampIf = (report: CheckReport): CheckReport => {
    if (!options.stamp || options.auditOnly || report.verdict === 'CONFIG_ERROR') return report;
    if (report.mode === 'files') {
      process.stderr.write('mutaprobe: --stamp skipped in --files mode (stamps require a diff/working-tree check).\n');
      return report;
    }
    const stamp = writeRunStamp(options.cwd, report);
    if (!stamp) {
      const reason =
        report.mode === 'range'
          ? 'because the git worktree has uncommitted or untracked files'
          : report.mode === 'staged'
            ? 'because the git worktree has unstaged or untracked files (or no valid git HEAD)'
            : '(no clean git HEAD or partially staged files)';
      process.stderr.write(`mutaprobe: --stamp skipped ${reason}.\n`);
      return report;
    }
    return { ...report, stamp };
  };

  if (options.ratchet && !baselineSnapshot) {
    return makeReport(startMs, {
      verdict: 'CONFIG_ERROR',
      exitCode: EXIT_CODES.CONFIG_ERROR,
      truthScore: 0,
      mode,
      baseRef: options.baseRef,
      filesScanned: 0,
      errorMessage: options.baselinePath
        ? `Baseline snapshot "${options.baselinePath}" not found or invalid JSON — initialize it first with --write-baseline.`
        : '--ratchet requires --baseline <path> (initialize one with --write-baseline <path>).',
    });
  }

  let slice = options.preSliced;
  if (!slice) {
    try {
      slice = await sliceGitDiff({
        cwd: options.cwd,
        mode,
        baseRef: options.baseRef,
        files: options.files,
        ignore: options.ignore,
      });
    } catch (err) {
      return makeReport(startMs, {
        verdict: 'CONFIG_ERROR',
        exitCode: EXIT_CODES.CONFIG_ERROR,
        truthScore: 0,
        mode,
        baseRef: options.baseRef,
        filesScanned: 0,
        errorMessage: `Failed to read git diff: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (!options.auditOnly && options.guard && baselineSnapshot?.killedFingerprints?.length) {
    const guarded = spansForFingerprints(options.cwd, baselineSnapshot.killedFingerprints);
    if (guarded.length > 0) {
      const merged = slice.sourceFiles.map((file) => ({ ...file, addedLines: new Set(file.addedLines) }));
      const byPath = new Map(merged.map((file) => [file.relPath, file]));
      for (const span of guarded) {
        const existing = byPath.get(span.relPath);
        if (!existing) {
          merged.push(span);
          byPath.set(span.relPath, span);
          continue;
        }
        for (const line of span.addedLines) existing.addedLines.add(line);
      }
      slice = { ...slice, sourceFiles: merged };
    }
  }

  const filesScanned = slice.sourceFiles.length + slice.testFiles.length;
  if (filesScanned === 0) {
    if (!options.auditOnly && options.guard && baselineSnapshot?.killedFingerprints?.length) {
      const fin = finalizeVerdict({
        theaterFindings: [],
        outcomes: [],
        strict,
        hookMode,
        guardFailed: true,
      });
      return stampIf(makeReport(startMs, {
        verdict: fin.verdict,
        exitCode: fin.exitCode,
        truthScore: fin.truthScore,
        mode: slice.mode,
        baseRef: slice.baseRef,
        filesScanned: 0,
        summary: fin.summary,
        errorMessage: `Lost protection: ${baselineSnapshot.killedFingerprints.slice(0, 10).join(', ')}`,
      }));
    }
    return stampIf(makeReport(startMs, {
      verdict: 'NO_EXECUTABLE_CHANGES',
      exitCode: EXIT_CODES.PASS,
      truthScore: 100,
      mode: slice.mode,
      baseRef: slice.baseRef,
      filesScanned: 0,
    }));
  }

  const theaterFindings = await auditTestFiles(slice.testFiles, options.cwd);

  let proveRedReport: ProveRedReport | undefined;
  if (options.proveRed && options.baseRef) {
    proveRedReport = await runProveRed({
      cwd: options.cwd,
      baseRef: options.baseRef,
      runner: proveRunnerOf(options.runner),
    });
    if (!proveRedReport.ok) {
      const fin = finalizeVerdict({ theaterFindings, outcomes: [], strict, hookMode });
      return stampIf(
        makeReport(startMs, {
          verdict: 'FAIL',
          exitCode: hookMode ? EXIT_CODES.HOOK_BLOCK : EXIT_CODES.FAIL,
          truthScore: 0,
          mode: slice.mode,
          baseRef: slice.baseRef,
          filesScanned,
          theaterFindings,
          summary: fin.summary,
          proveRed: proveRedReport,
          errorMessage: proveRedReport.error ?? 'Changed tests did not fail when the production diff was reverted.',
        }),
      );
    }
  }

  if (options.auditOnly || slice.sourceFiles.length === 0) {
    const preScore = computeTruthScore({
      total: 0,
      killed: 0,
      timeout: 0,
      theaterFindings: theaterFindings.filter((f) => f.tier === 'CRITICAL').length,
    });
    const baselineDelta = computeBaselineDelta(preScore, baselineSnapshot);
    const guardMissed = Boolean(
      !options.auditOnly && options.guard && baselineSnapshot?.killedFingerprints?.length && slice.sourceFiles.length === 0,
    );
    const fin = finalizeVerdict({
      theaterFindings,
      outcomes: [],
      strict,
      hookMode,
      baselineDelta,
      ratchet: options.ratchet,
      minScore: options.minScore,
      guardFailed: guardMissed,
    });
    const report = makeReport(startMs, {
      verdict:
        !options.auditOnly && slice.sourceFiles.length === 0 && fin.verdict === 'PASS'
          ? 'NO_EXECUTABLE_CHANGES'
          : fin.verdict,
      exitCode: fin.exitCode,
      truthScore: fin.truthScore,
      mode: slice.mode,
      baseRef: slice.baseRef,
      filesScanned,
      theaterFindings,
      summary: fin.summary,
      baselineDelta,
      ...(proveRedReport ? { proveRed: proveRedReport } : {}),
      errorMessage: guardMissed
        ? `Lost protection: ${baselineSnapshot!.killedFingerprints!.slice(0, 10).join(', ')}`
        : undefined,
    });
    if (options.writeBaselinePath) {
      writeBaselineSnapshot(
        path.resolve(options.cwd, options.writeBaselinePath),
        report,
        options.cwd,
        baselineSnapshot?.killedFingerprints,
      );
    }
    return stampIf(report);
  }

  const groups = partitionDiffByWorkspace(slice, options.cwd, hasLocalRunnerConfigSync).filter(
    (g) => g.sourceFiles.length > 0,
  );
  const workspaceLabels = [...new Set(groups.map((g) => g.label))];
  const fileCache = new Map<string, string>();
  const allMutants = await planMutants(slice.sourceFiles, {
    maxMutants: options.guard && baselineSnapshot?.killedFingerprints?.length ? 0 : maxMutants,
    fileCache,
    cwd: options.cwd,
  });
  if (allMutants.length === 0) {
    const preScore = computeTruthScore({
      total: 0,
      killed: 0,
      timeout: 0,
      theaterFindings: theaterFindings.filter((f) => f.tier === 'CRITICAL').length,
    });
    const baselineDelta = computeBaselineDelta(preScore, baselineSnapshot);
    const droppedGuard = options.guard
      ? guardFingerprintsDropped(options.cwd, baselineSnapshot?.killedFingerprints ?? [], slice.sourceFiles)
      : [];
    const fin = finalizeVerdict({
      theaterFindings,
      outcomes: [],
      strict,
      hookMode,
      baselineDelta,
      ratchet: options.ratchet,
      minScore: options.minScore,
      guardFailed: Boolean(options.guard) && droppedGuard.length > 0,
    });
    const report = makeReport(startMs, {
      verdict: fin.verdict === 'PASS' ? 'NO_EXECUTABLE_CHANGES' : fin.verdict,
      errorMessage: droppedGuard.length > 0 ? `Lost protection: ${droppedGuard.join(', ')}` : undefined,
      exitCode: fin.exitCode,
      truthScore: fin.truthScore,
      mode: slice.mode,
      baseRef: slice.baseRef,
      filesScanned,
      theaterFindings,
      summary: fin.summary,
      baselineDelta,
      ...(proveRedReport ? { proveRed: proveRedReport } : {}),
    });
    if (options.writeBaselinePath) {
      writeBaselineSnapshot(
        path.resolve(options.cwd, options.writeBaselinePath),
        report,
        options.cwd,
        baselineSnapshot?.killedFingerprints,
      );
    }
    return stampIf(report);
  }

  const mutantCache = new MutantCache(options.cwd, Boolean(options.noCache));
  const changedSourceAbsPaths = slice.sourceFiles.map((s) => s.absPath);
  const changedTestAbsPaths = slice.testFiles.map((t) => t.absPath);
  const allOutcomes: MutantOutcome[] = [];
  let totalCacheHits = 0;
  let coveredExecutable = false;
  const uncoveredKeys: string[] = [];

  for (const group of groups) {
    const groupSourcePaths = new Set(group.sourceFiles.map((s) => path.resolve(s.absPath)));
    const groupMutants = allMutants
      .filter((m) => groupSourcePaths.has(path.resolve(m.absPath)))
      .map((m, idx) => ({ ...m, id: idx + 1 }));
    if (groupMutants.length === 0) continue;

    const plan = await buildSchemataPlan(groupMutants, fileCache, group.cwd);
    const adapter = await selectAdapterForGroup(group.cwd, group.ecosystem, options.runner, adapterFactory);
    const groupOutcomes = new Array<MutantOutcome>(groupMutants.length);

    try {
      let baseline;
      try {
        baseline = await adapter.runBaseline(plan, {
          cwd: group.cwd,
          repoRoot: options.cwd,
          testExclude: scopes.testExclude,
        });
      } catch (err) {
        return makeReport(startMs, {
          verdict: 'CONFIG_ERROR',
          exitCode: EXIT_CODES.CONFIG_ERROR,
          truthScore: 0,
          mode: slice.mode,
          baseRef: slice.baseRef,
          filesScanned,
          mutantsGenerated: allMutants.length,
          theaterFindings,
          workspaces: workspaceLabels,
          errorMessage: `${adapter.name} runner failed to start${group.label !== '.' ? ` in ${group.label}` : ''} (${err instanceof Error ? err.message : String(err)}). Use "mutaprobe audit" for static-only checks.`,
        });
      }
      if (!baseline.ok) {
        return stampIf(makeReport(startMs, {
          verdict: 'BASELINE_FAILED',
          exitCode: EXIT_CODES.BASELINE_FAILED,
          truthScore: 0,
          mode: slice.mode,
          baseRef: slice.baseRef,
          filesScanned,
          mutantsGenerated: allMutants.length,
          theaterFindings,
          workspaces: workspaceLabels,
          errorMessage: baseline.errorMessage ?? 'Baseline tests failed before mutation.',
        }));
      }

      const coveringAll: TestRef[] = [];
      const seenCovering = new Set<string>();
      for (const refs of baseline.hitMap.values()) {
        for (const ref of refs) {
          const key = `${ref.file}\0${ref.name}`;
          if (seenCovering.has(key)) continue;
          seenCovering.add(key);
          coveringAll.push(ref);
        }
      }
      const changedLines = new Map<string, Set<number>>();
      for (const file of group.sourceFiles) changedLines.set(file.relPath, file.addedLines);
      const coverage = diffCoverage(plan, baseline.hitMap, changedLines);
      if (coverage.executable > coverage.uncovered.length) coveredExecutable = true;
      else if (coverage.uncovered.length > 0) uncoveredKeys.push(...coverage.uncovered);

      if (coveringAll.length > 0) {
        const control = await adapter.runMutant(controlMutant(groupMutants[0]), coveringAll, {
          cwd: group.cwd,
          repoRoot: options.cwd,
        });
        const controlVoid = integrityVoid({ control });
        if (controlVoid.void) {
          return stampIf(makeReport(startMs, {
            verdict: 'VOID',
            exitCode: EXIT_CODES.VOID,
            truthScore: 0,
            mode: slice.mode,
            baseRef: slice.baseRef,
            filesScanned,
            mutantsGenerated: allMutants.length,
            theaterFindings,
            workspaces: workspaceLabels,
            voidReason: controlVoid.reason,
          }));
        }
      }

      const toRunIndices: Array<{ idx: number; cacheKey: string | null }> = [];
      for (let i = 0; i < groupMutants.length; i++) {
        const m = groupMutants[i];
        const covering = baseline.hitMap.get(m.id) ?? [];
        if (covering.length === 0) {
          const outcome: MutantOutcome = { mutant: m, status: 'NO_COVERAGE', coveringTests: [], durationMs: 0 };
          outcome.repairTarget = buildRepairTarget(outcome, options.cwd, group.cwd);
          groupOutcomes[i] = outcome;
        } else {
          const cacheKey = mutantCache.computeKey({
            adapterName: adapter.name,
            mutant: m,
            coveringTests: covering,
            changedSourceAbsPaths,
            changedTestAbsPaths,
            packageRoot: group.cwd,
          });
          const cached = cacheKey ? mutantCache.get(cacheKey, m, covering) : null;
          if (cached) {
            totalCacheHits += 1;
            groupOutcomes[i] = cached;
          } else {
            toRunIndices.push({ idx: i, cacheKey });
          }
        }
      }

      const confirmKills = options.confirmKills !== false;
      const executeOne = async (idx: number, cacheKey: string | null) => {
        const m = groupMutants[idx];
        const covering = baseline.hitMap.get(m.id)!;
        let outcome = await adapter.runMutant(m, covering, { cwd: group.cwd, repoRoot: options.cwd });
        if (confirmKills && (outcome.status === 'KILLED' || outcome.status === 'KILLED_TIMEOUT')) {
          const killer = outcome.killedBy;
          let scope = covering;
          if (killer) {
            if (adapter.name === 'vitest' || adapter.name === 'python') {
              scope = killer.name !== killer.file ? [killer] : covering;
            } else {
              const sameFile = covering.filter((ref) => ref.file === killer.file);
              if (sameFile.length > 0) scope = sameFile;
            }
          }
          const second = await adapter.runMutant(m, scope, { cwd: group.cwd, repoRoot: options.cwd });
          outcome = confirmKill(outcome, second);
        }
        if (outcome.status === 'SURVIVED' || outcome.status === 'NO_COVERAGE' || outcome.status === 'FLAKY_KILL') {
          outcome.repairTarget = buildRepairTarget(outcome, options.cwd, group.cwd);
        } else if (confirmKills && cacheKey && outcome.status === 'KILLED') {
          mutantCache.set(cacheKey, outcome);
        }
        groupOutcomes[idx] = outcome;
      };

      const concurrency = Math.max(1, adapter.concurrency ?? 1);
      if (concurrency === 1) {
        for (const item of toRunIndices) {
          await executeOne(item.idx, item.cacheKey);
        }
      } else {
        let cursor = 0;
        const workerCount = Math.min(concurrency, toRunIndices.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (cursor < toRunIndices.length) {
              const item = toRunIndices[cursor++];
              await executeOne(item.idx, item.cacheKey);
            }
          }),
        );
      }
    } finally {
      await adapter.dispose();
    }

    allOutcomes.push(...groupOutcomes);
  }

  mutantCache.save();

  // Re-number outcomes sequentially across workspaces
  const normalizedOutcomes = allOutcomes.map((o, idx) => ({
    ...o,
    mutant: { ...o.mutant, id: idx + 1 },
  }));

  const prelimScore = computeTruthScore({
    total: normalizedOutcomes.length,
    killed: normalizedOutcomes.filter((o) => o.status === 'KILLED').length,
    timeout: normalizedOutcomes.filter((o) => o.status === 'KILLED_TIMEOUT').length,
    theaterFindings: theaterFindings.filter((f) => f.tier === 'CRITICAL').length,
  });
  const baselineDelta = computeBaselineDelta(prelimScore, baselineSnapshot);

  const guardPrints = baselineSnapshot?.killedFingerprints ?? [];
  const guardPaired =
    options.guard && guardPrints.length > 0 ? pairFingerprintStatus(guardPrints, normalizedOutcomes) : null;
  const guardLosses = guardPaired ? lostFromPaired(guardPrints, guardPaired) : [];
  const guardedFiles = new Set(slice.sourceFiles.map((file) => file.relPath));
  const guardMissedRun = guardPaired
    ? guardPrints.filter((fp) => {
        const parsed = parseFingerprint(fp);
        if (!parsed) return false;
        if (!resolveContainedSourceFile(options.cwd, parsed.file)) return true;
        const status = guardPaired.get(fp);
        if (status !== undefined && status !== 'missing') return false;
        return guardedFiles.has(parsed.file);
      })
    : [];
  const coverageFailed = !coveredExecutable && uncoveredKeys.length > 0;
  const scopeErrors: string[] = [];
  for (const rule of scopes.rules) {
    const score = scopeScore(rule, normalizedOutcomes);
    if (score !== null && score < rule.minScore) {
      scopeErrors.push(`${rule.include} mutation score ${score}% is below ${rule.minScore}%.`);
    }
  }
  const scopeFailed = scopeErrors.length > 0;
  const failureMessages: string[] = [...scopeErrors];
  if (guardLosses.length > 0 || guardMissedRun.length > 0) {
    failureMessages.push(`Lost protection: ${[...guardLosses, ...guardMissedRun].join(', ')}`);
  }
  if (coverageFailed) {
    failureMessages.push(`Changed lines have no test hits: ${uncoveredKeys.slice(0, 20).join(', ')}`);
    const seenHints = new Set<string>();
    for (const group of groups) {
      if (group.ecosystem === 'python') continue;
      const hint = detectPrebuiltSelfImport(group.cwd, scopes.testExclude, options.cwd);
      if (hint && !seenHints.has(hint)) {
        seenHints.add(hint);
        failureMessages.push(hint);
      }
    }
  }

  const fin = finalizeVerdict({
    theaterFindings,
    outcomes: normalizedOutcomes,
    strict,
    hookMode,
    cacheHits: totalCacheHits,
    baselineDelta,
    ratchet: options.ratchet,
    minScore: options.minScore,
    scopeFailed,
    guardFailed: guardLosses.length > 0 || guardMissedRun.length > 0,
    coverageFailed,
  });
  const report = makeReport(startMs, {
    verdict: fin.verdict,
    exitCode: fin.exitCode,
    truthScore: fin.truthScore,
    mode: slice.mode,
    baseRef: slice.baseRef,
    filesScanned,
    mutantsGenerated: normalizedOutcomes.length,
    mutantsTested: normalizedOutcomes.filter((o) => o.status !== 'NO_COVERAGE').length,
    theaterFindings,
    outcomes: normalizedOutcomes,
    summary: fin.summary,
    baselineDelta,
    workspaces: workspaceLabels,
    proveRed: proveRedReport,
    errorMessage: failureMessages.length > 0 ? failureMessages.join(' | ') : undefined,
  });

  if (options.writeBaselinePath && report.verdict !== 'VOID') {
    writeBaselineSnapshot(
      path.resolve(options.cwd, options.writeBaselinePath),
      report,
      options.cwd,
      baselineSnapshot?.killedFingerprints,
    );
  }

  return stampIf(report);
}

function hasPrebuiltEntryTarget(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || value === undefined) return false;
  if (typeof value === 'string') return /^\.?\/?(dist|build)\//i.test(value) && !/\.d\.[cm]?ts$/i.test(value);
  if (Array.isArray(value)) return value.some((item) => hasPrebuiltEntryTarget(item, depth + 1));
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) => k !== 'types' && hasPrebuiltEntryTarget(v, depth + 1),
    );
  }
  return false;
}

function matchesSelfSpecifier(specifier: string, pkgName: string): boolean {
  return specifier === pkgName || specifier.startsWith(`${pkgName}/`);
}

function hasRuntimeSelfImport(content: string, fileName: string, pkgName: string): boolean {
  if (!content.includes(pkgName)) return false;
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, false);
  let found = false;

  function visit(node: ts.Node): void {
    if (found) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (matchesSelfSpecifier(node.moduleSpecifier.text, pkgName)) {
        const clause = node.importClause;
        if (!clause) {
          found = true;
          return;
        }
        if (!clause.isTypeOnly) {
          const allNamedTypeOnly =
            !clause.name &&
            clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly);
          if (!allNamedTypeOnly) {
            found = true;
            return;
          }
        }
      }
      return;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (matchesSelfSpecifier(node.moduleSpecifier.text, pkgName) && !node.isTypeOnly) {
        const allNamedTypeOnly =
          node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((el) => el.isTypeOnly);
        if (!allNamedTypeOnly) {
          found = true;
          return;
        }
      }
      return;
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
      const isImportOrRequire =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require');
      if (isImportOrRequire && matchesSelfSpecifier(node.arguments[0].text, pkgName)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return found;
}

export function detectPrebuiltSelfImport(cwd: string, testExclude?: string[], repoRoot?: string): string | null {
  const pkgRes = readFileNoFollow(path.join(cwd, 'package.json'), cwd);
  if (!pkgRes.ok) return null;
  let pkg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(pkgRes.content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    pkg = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const pkgName = typeof pkg.name === 'string' ? pkg.name.trim() : '';
  if (!pkgName) return null;

  const pointsToBuild =
    hasPrebuiltEntryTarget(pkg.main) ||
    hasPrebuiltEntryTarget(pkg.module) ||
    hasPrebuiltEntryTarget(pkg.exports);
  if (!pointsToBuild) return null;

  const discovered = discoverTestFiles(cwd).filter((rel) => {
    const repoRel = repoRelativePath(repoRoot, path.join(cwd, rel));
    return !isTestExcluded(rel, testExclude, repoRel);
  });
  for (const rel of discovered.slice(0, 15)) {
    const fileRes = readFileNoFollow(path.join(cwd, rel), cwd);
    if (!fileRes.ok) continue;
    if (hasRuntimeSelfImport(fileRes.content, rel, pkgName)) {
      return `Hint: tests import "${pkgName}" (which resolves to built output in package.json) instead of source files, so in-memory src/ mutants were not executed.`;
    }
  }
  return null;
}

function resolveContainedSourceFile(cwd: string, relPath: string): string | null {
  const abs = resolveContainedEntry(cwd, relPath);
  if (!abs) return null;
  try {
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return abs;
  } catch {
    return null;
  }
}

function guardFingerprintsDropped(
  cwd: string,
  fingerprints: string[],
  sourceFiles: Array<{ relPath: string; addedLines: Set<number> }>,
): string[] {
  return fingerprints.filter((fp) => {
    const parsed = parseFingerprint(fp);
    if (!parsed) return false;
    if (!resolveContainedSourceFile(cwd, parsed.file)) return true;
    const planned = sourceFiles.find((file) => file.relPath === parsed.file);
    return Boolean(planned?.addedLines.has(parsed.line));
  });
}

function spansForFingerprints(
  cwd: string,
  fingerprints: string[],
): import('./types.js').FileDiffSpan[] {
  const byFile = new Map<string, Array<{ line: number; column: number; operator: string; hash?: string }>>();
  for (const fp of fingerprints) {
    const parsed = parseFingerprint(fp);
    if (!parsed) continue;
    const list = byFile.get(parsed.file) ?? [];
    list.push({ line: parsed.line, column: parsed.column, operator: parsed.operator, hash: parsed.hash });
    byFile.set(parsed.file, list);
  }
  const spans: import('./types.js').FileDiffSpan[] = [];
  for (const [relPath, entries] of byFile) {
    const absPath = resolveContainedSourceFile(cwd, relPath);
    if (!absPath) continue;
    const addedLines = new Set<number>();
    if (entries.some((e) => Boolean(e.hash))) {
      const content = fs.readFileSync(absPath, 'utf8');
      const lineCount = content.split(/\r?\n/).length;
      const allLines = new Set<number>();
      for (let i = 1; i <= lineCount; i++) allLines.add(i);
      const sites = planMutantsForFile({ absPath, relPath, content, addedLines: allLines, cwd });
      for (const matchedLine of matchShiftedSites(entries, sites)) {
        addedLines.add(matchedLine);
      }
    } else {
      for (const e of entries) addedLines.add(e.line);
    }
    spans.push({ absPath, relPath, isTest: false, addedLines, removedLines: [] });
  }
  return spans;
}

function proveRunnerOf(runner: CheckOptions['runner']): ProveRunner | undefined {
  if (!runner || runner === 'auto') return undefined;
  if (runner === 'python' || runner === 'pytest') return 'pytest';
  return runner;
}

function compactText(text: string, maxLen = 100): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

function escapeMd(text: string): string {
  return compactText(text.replace(/\|/g, '\\|').replace(/`/g, '\\`'), 100);
}

function formatDeltaSuffix(delta?: BaselineDelta): string {
  if (!delta) return '';
  const sign = delta.delta > 0 ? '+' : '';
  return ` (${sign}${delta.delta}% vs baseline ${delta.previousScore}%)`;
}

export function formatReport(report: CheckReport, format: ReportFormat): string {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (format === 'sarif') return formatSarif(report);
  if (format === 'html') return formatHtml(report);
  if (report.verdict === 'VOID') {
    const reason = report.voidReason ?? 'harness integrity failed';
    if (format === 'markdown') {
      return [
        '<!-- mutaprobe-report -->',
        '## ❌ mutaprobe — VOID (score withheld)',
        '',
        `**Verdict:** \`VOID\` · **Mode:** \`${report.mode}\`${report.baseRef ? ` (\`${report.baseRef}\`)` : ''} · **Files:** ${report.filesScanned} · **Time:** ${report.elapsedMs}ms`,
        '',
        `> **Void Reason:** ${compactText(reason.replace(/`/g, "'"), 300)}`,
      ].join('\n');
    }
    if (format === 'hook') {
      return `[mutaprobe] VOID (${reason})`;
    }
    return `mutaprobe VOID  ${reason}`;
  }

  const gaps = report.outcomes.filter((o) => o.status === 'SURVIVED' || o.status === 'NO_COVERAGE' || o.status === 'FLAKY_KILL');
  const deltaStr = formatDeltaSuffix(report.baselineDelta);
  const cacheStr = report.summary.cacheHits ? `  cached=${report.summary.cacheHits}` : '';

  if (format === 'hook') {
    const lines = [
      `[mutaprobe] ${report.verdict} (truth=${report.truthScore}%${deltaStr}, ${report.elapsedMs}ms, files=${report.filesScanned})`,
    ];
    for (const f of report.theaterFindings.slice(0, 8)) {
      lines.push(`- [${f.tier}] ${f.ruleId} ${f.file}:${f.line} — ${f.message}`);
    }
    for (const g of gaps.slice(0, 8)) {
      const target = g.repairTarget?.suggestedTestFile ? ` [edit ${g.repairTarget.suggestedTestFile}]` : '';
      lines.push(
        `- [${g.mutant.tier}] ${g.status} ${g.mutant.relPath}:${g.mutant.line} (${g.mutant.operatorId})${target}: ${g.mutant.fixHint}`,
      );
    }
    if (report.errorMessage) lines.push(`- ERROR: ${report.errorMessage}`);
    lines.push('Fix these test gaps with real behavioral assertions before finishing.');
    return lines.slice(0, 24).join('\n');
  }

  if (format === 'markdown') {
    const icon =
      report.verdict === 'PASS' || report.verdict === 'NO_EXECUTABLE_CHANGES' ? '✅' : '❌';
    const wsMeta = report.workspaces ? ` · **Workspaces:** ${report.workspaces.join(', ')}` : '';
    const cacheMeta = report.summary.cacheHits ? ` · **Cache hits:** ${report.summary.cacheHits}` : '';
    const lines = [
      '<!-- mutaprobe-report -->',
      `## ${icon} mutaprobe — Test Truth Score: ${report.truthScore}%${deltaStr}`,
      '',
      `**Verdict:** \`${report.verdict}\` · **Mode:** \`${report.mode}\`${report.baseRef ? ` (\`${report.baseRef}\`)` : ''} · **Files:** ${report.filesScanned} · **Mutants:** ${report.summary.killed + report.summary.timeout}/${report.mutantsGenerated} killed (${report.summary.survived} survived, ${report.summary.noCoverage} uncovered)${wsMeta}${cacheMeta} · **Time:** ${report.elapsedMs}ms`,
      '',
    ];
    if (report.errorMessage) lines.push(`> **Error:** ${compactText(report.errorMessage.replace(/`/g, "'"), 300)}`, '');
    if (report.theaterFindings.length > 0) {
      lines.push('### Test-Theater Findings', '| Tier | Rule | Location | Detail |', '|---|---|---|---|');
      for (const f of report.theaterFindings) {
        lines.push(`| **${f.tier}** | \`${f.ruleId}\` | \`${f.file}:${f.line}\` | ${escapeMd(f.message)} |`);
      }
      lines.push('');
    }
    if (gaps.length > 0) {
      lines.push(
        '### Surviving / Uncovered Mutants',
        '| Tier | Status | Location | Mutation | How to Fix |',
        '|---|---|---|---|---|',
      );
      for (const g of gaps) {
        const mut = `\`${escapeMd(g.mutant.originalText)}\` → \`${escapeMd(g.mutant.mutatedText)}\``;
        const targetNote = g.repairTarget?.suggestedTestFile ? ` (target: \`${g.repairTarget.suggestedTestFile}\`)` : '';
        lines.push(
          `| **${g.mutant.tier}** | \`${g.status}\` | \`${g.mutant.relPath}:${g.mutant.line}\` | ${mut} | ${escapeMd(g.mutant.fixHint)}${targetNote} |`,
        );
      }
      lines.push('');
    }
    if (report.theaterFindings.length === 0 && gaps.length === 0 && !report.errorMessage) {
      lines.push('All changed executable logic and tests passed verification.', '');
    }
    lines.push(
      '<sub>Mutation testing verifies tests notice code regressions; it does not prove requirements are right. Pair with spec review.</sub>',
    );
    return lines.join('\n');
  }

  const lines = [
    `mutaprobe ${report.verdict}  score=${report.truthScore}%${deltaStr}  mutants=${report.summary.killed + report.summary.timeout}/${report.mutantsGenerated} killed (${report.summary.survived} survived, ${report.summary.noCoverage} uncovered)  theater=${report.theaterFindings.length}${cacheStr}  time=${report.elapsedMs}ms`,
  ];
  if (report.workspaces) lines.push(`  workspaces: ${report.workspaces.join(', ')}`);
  if (report.errorMessage) lines.push(`  error: ${report.errorMessage}`);
  if (report.theaterFindings.length > 0) {
    lines.push('', 'Test-Theater Findings:');
    for (const f of report.theaterFindings) {
      lines.push(`  [${f.tier}] ${f.file}:${f.line}  ${f.ruleId}`, `    ${f.message}`);
    }
  }
  if (gaps.length > 0) {
    lines.push('', 'Surviving / Uncovered Mutants:');
    for (const g of gaps) {
      lines.push(
        `  [${g.mutant.tier}] ${g.status}  ${g.mutant.relPath}:${g.mutant.line}  (${g.mutant.operatorId})`,
        `    - ${compactText(g.mutant.originalText)}`,
        `    + ${compactText(g.mutant.mutatedText)}`,
        `    fix: ${g.mutant.fixHint}`,
      );
      if (g.repairTarget?.suggestedTestFile) {
        const testsSuffix = g.repairTarget.coveringTestNames?.length
          ? ` (${g.repairTarget.coveringTestNames.join(', ')})`
          : '';
        lines.push(`    target: ${g.repairTarget.suggestedTestFile}${testsSuffix}`);
      }
    }
  }
  return lines.join('\n');
}
