import fs from 'node:fs';
import path from 'node:path';
import { auditTestFiles } from './audit.js';
import { MutantCache } from './cache.js';
import { isPythonFile, normalizePosix, sliceGitDiff } from './diff.js';
import { buildSchemataPlan, planMutants } from './mutants.js';
import { detectPythonTests, PythonTestAdapter } from './python.js';
import { computeBaselineDelta, readBaselineSnapshot, writeBaselineSnapshot } from './ratchet.js';
import {
  autoSelectAdapter,
  BunTestAdapter,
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
  type RepairTarget,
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
export { VitestAdapter, detectVitest, prefersForksPool, type RunnerAdapter, type RunnerOptions } from './vitest.js';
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

export type ReportFormat = 'text' | 'json' | 'markdown' | 'hook' | 'sarif';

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
  if (outcome.status !== 'SURVIVED' && outcome.status !== 'NO_COVERAGE') return undefined;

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
  const failed =
    input.ratchet && input.baselineDelta
      ? criticalTheater > 0 || input.baselineDelta.regressed || scoreBelowMin
      : summary.criticalBlocking > 0 || scoreBelowMin;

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

  const filesScanned = slice.sourceFiles.length + slice.testFiles.length;
  if (filesScanned === 0) {
    return makeReport(startMs, {
      verdict: 'NO_EXECUTABLE_CHANGES',
      exitCode: EXIT_CODES.PASS,
      truthScore: 100,
      mode: slice.mode,
      baseRef: slice.baseRef,
      filesScanned: 0,
    });
  }

  const theaterFindings = await auditTestFiles(slice.testFiles, options.cwd);

  if (options.auditOnly || slice.sourceFiles.length === 0) {
    const preScore = computeTruthScore({
      total: 0,
      killed: 0,
      timeout: 0,
      theaterFindings: theaterFindings.filter((f) => f.tier === 'CRITICAL').length,
    });
    const baselineDelta = computeBaselineDelta(preScore, baselineSnapshot);
    const fin = finalizeVerdict({
      theaterFindings,
      outcomes: [],
      strict,
      hookMode,
      baselineDelta,
      ratchet: options.ratchet,
      minScore: options.minScore,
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
    });
    if (options.writeBaselinePath) {
      writeBaselineSnapshot(path.resolve(options.cwd, options.writeBaselinePath), report);
    }
    return report;
  }

  const groups = partitionDiffByWorkspace(slice, options.cwd, hasLocalRunnerConfigSync).filter(
    (g) => g.sourceFiles.length > 0,
  );
  const workspaceLabels = [...new Set(groups.map((g) => g.label))];
  const fileCache = new Map<string, string>();
  const allMutants = await planMutants(slice.sourceFiles, { maxMutants, fileCache, cwd: options.cwd });
  if (allMutants.length === 0) {
    const preScore = computeTruthScore({
      total: 0,
      killed: 0,
      timeout: 0,
      theaterFindings: theaterFindings.filter((f) => f.tier === 'CRITICAL').length,
    });
    const baselineDelta = computeBaselineDelta(preScore, baselineSnapshot);
    const fin = finalizeVerdict({
      theaterFindings,
      outcomes: [],
      strict,
      hookMode,
      baselineDelta,
      ratchet: options.ratchet,
      minScore: options.minScore,
    });
    const report = makeReport(startMs, {
      verdict: fin.verdict === 'PASS' ? 'NO_EXECUTABLE_CHANGES' : fin.verdict,
      exitCode: fin.exitCode,
      truthScore: fin.truthScore,
      mode: slice.mode,
      baseRef: slice.baseRef,
      filesScanned,
      theaterFindings,
      summary: fin.summary,
      baselineDelta,
    });
    if (options.writeBaselinePath) {
      writeBaselineSnapshot(path.resolve(options.cwd, options.writeBaselinePath), report);
    }
    return report;
  }

  const mutantCache = new MutantCache(options.cwd, Boolean(options.noCache));
  const changedSourceAbsPaths = slice.sourceFiles.map((s) => s.absPath);
  const changedTestAbsPaths = slice.testFiles.map((t) => t.absPath);
  const allOutcomes: MutantOutcome[] = [];
  let totalCacheHits = 0;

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
        baseline = await adapter.runBaseline(plan, { cwd: group.cwd, repoRoot: options.cwd });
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
        return makeReport(startMs, {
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
        });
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

      const executeOne = async (idx: number, cacheKey: string | null) => {
        const m = groupMutants[idx];
        const covering = baseline.hitMap.get(m.id)!;
        const outcome = await adapter.runMutant(m, covering, { cwd: group.cwd, repoRoot: options.cwd });
        if (outcome.status === 'SURVIVED' || outcome.status === 'NO_COVERAGE') {
          outcome.repairTarget = buildRepairTarget(outcome, options.cwd, group.cwd);
        } else if (cacheKey && (outcome.status === 'KILLED' || outcome.status === 'KILLED_TIMEOUT')) {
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

  const fin = finalizeVerdict({
    theaterFindings,
    outcomes: normalizedOutcomes,
    strict,
    hookMode,
    cacheHits: totalCacheHits,
    baselineDelta,
    ratchet: options.ratchet,
    minScore: options.minScore,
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
  });

  if (options.writeBaselinePath) {
    writeBaselineSnapshot(path.resolve(options.cwd, options.writeBaselinePath), report);
  }

  return report;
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

  const gaps = report.outcomes.filter((o) => o.status === 'SURVIVED' || o.status === 'NO_COVERAGE');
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
