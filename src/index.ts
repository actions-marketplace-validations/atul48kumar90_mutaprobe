import { auditTestFiles } from './audit.js';
import { sliceGitDiff } from './diff.js';
import { buildSchemataPlan, planMutants } from './mutants.js';
import {
  computeTruthScore,
  EXIT_CODES,
  type CheckOptions,
  type CheckReport,
  type MutantOutcome,
} from './types.js';
import { VitestAdapter, type RunnerAdapter } from './vitest.js';

export * from './types.js';
export { sliceGitDiff, parseUnifiedDiff, isTestFile, isSupportedCodeFile } from './diff.js';
export { auditTestFile, auditTestFiles } from './audit.js';
export {
  planMutantsForFile,
  planMutants,
  selectMutantBudget,
  emitSchemataForFile,
  buildSchemataPlan,
} from './mutants.js';
export { VitestAdapter, detectVitest, type RunnerAdapter, type RunnerOptions } from './vitest.js';

export type ReportFormat = 'text' | 'json' | 'markdown' | 'hook';

function emptySummary() {
  return {
    killed: 0,
    timeout: 0,
    survived: 0,
    noCoverage: 0,
    inconclusive: 0,
    criticalBlocking: 0,
  };
}

function finalizeVerdict(input: {
  theaterFindings: CheckReport['theaterFindings'];
  outcomes: MutantOutcome[];
  strict: boolean;
  hookMode: boolean;
}) {
  const summary = emptySummary();
  for (const o of input.outcomes) {
    if (o.status === 'KILLED') summary.killed += 1;
    else if (o.status === 'KILLED_TIMEOUT') summary.timeout += 1;
    else if (o.status === 'SURVIVED') summary.survived += 1;
    else if (o.status === 'NO_COVERAGE') summary.noCoverage += 1;
    else summary.inconclusive += 1;
  }

  const criticalTheater = input.theaterFindings.filter((f) => f.tier === 'CRITICAL').length;
  const highTheater = input.theaterFindings.filter((f) => f.tier === 'HIGH').length;
  const criticalMutantGaps = input.outcomes.filter(
    (o) => (o.status === 'SURVIVED' || o.status === 'NO_COVERAGE') && o.mutant.tier === 'CRITICAL',
  ).length;
  const highMutantGaps = input.outcomes.filter(
    (o) => (o.status === 'SURVIVED' || o.status === 'NO_COVERAGE') && o.mutant.tier === 'HIGH',
  ).length;

  summary.criticalBlocking =
    criticalTheater + criticalMutantGaps + (input.strict ? highTheater + highMutantGaps : 0);

  const truthScore = computeTruthScore({
    total: input.outcomes.length,
    killed: summary.killed,
    timeout: summary.timeout,
    theaterFindings: criticalTheater,
  });

  const failed = summary.criticalBlocking > 0;
  return {
    verdict: (failed ? 'FAIL' : 'PASS') as CheckReport['verdict'],
    exitCode: failed ? (input.hookMode ? EXIT_CODES.HOOK_BLOCK : EXIT_CODES.FAIL) : EXIT_CODES.PASS,
    truthScore,
    summary,
  };
}

export async function runAudit(options: CheckOptions): Promise<CheckReport> {
  return runCheck({ ...options, auditOnly: true });
}

export async function runCheck(
  options: CheckOptions,
  adapterFactory: () => RunnerAdapter = () => new VitestAdapter(),
): Promise<CheckReport> {
  const startMs = performance.now();
  const mode = options.files && options.files.length > 0 ? 'files' : options.mode ?? 'working';
  const strict = options.strict ?? false;
  const hookMode = options.hookMode ?? false;
  const maxMutants = options.maxMutants ?? 30;

  let slice;
  try {
    slice = await sliceGitDiff({
      cwd: options.cwd,
      mode,
      baseRef: options.baseRef,
      files: options.files,
    });
  } catch (err) {
    return {
      verdict: 'CONFIG_ERROR',
      exitCode: EXIT_CODES.CONFIG_ERROR,
      truthScore: 0,
      mode,
      baseRef: options.baseRef,
      filesScanned: 0,
      mutantsGenerated: 0,
      mutantsTested: 0,
      elapsedMs: Math.round(performance.now() - startMs),
      theaterFindings: [],
      outcomes: [],
      summary: emptySummary(),
      errorMessage: `Failed to read git diff: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const filesScanned = slice.sourceFiles.length + slice.testFiles.length;
  if (filesScanned === 0) {
    return {
      verdict: 'NO_EXECUTABLE_CHANGES',
      exitCode: EXIT_CODES.PASS,
      truthScore: 100,
      mode: slice.mode,
      baseRef: slice.baseRef,
      filesScanned: 0,
      mutantsGenerated: 0,
      mutantsTested: 0,
      elapsedMs: Math.round(performance.now() - startMs),
      theaterFindings: [],
      outcomes: [],
      summary: emptySummary(),
    };
  }

  const theaterFindings = await auditTestFiles(slice.testFiles);

  if (options.auditOnly || slice.sourceFiles.length === 0) {
    const fin = finalizeVerdict({ theaterFindings, outcomes: [], strict, hookMode });
    return {
      verdict:
        !options.auditOnly && slice.sourceFiles.length === 0 && fin.verdict === 'PASS'
          ? 'NO_EXECUTABLE_CHANGES'
          : fin.verdict,
      exitCode: fin.exitCode,
      truthScore: fin.truthScore,
      mode: slice.mode,
      baseRef: slice.baseRef,
      filesScanned,
      mutantsGenerated: 0,
      mutantsTested: 0,
      elapsedMs: Math.round(performance.now() - startMs),
      theaterFindings,
      outcomes: [],
      summary: fin.summary,
    };
  }

  const mutants = await planMutants(slice.sourceFiles, { maxMutants });
  if (mutants.length === 0) {
    const fin = finalizeVerdict({ theaterFindings, outcomes: [], strict, hookMode });
    return {
      verdict: fin.verdict === 'PASS' ? 'NO_EXECUTABLE_CHANGES' : fin.verdict,
      exitCode: fin.exitCode,
      truthScore: fin.truthScore,
      mode: slice.mode,
      baseRef: slice.baseRef,
      filesScanned,
      mutantsGenerated: 0,
      mutantsTested: 0,
      elapsedMs: Math.round(performance.now() - startMs),
      theaterFindings,
      outcomes: [],
      summary: fin.summary,
    };
  }

  const plan = await buildSchemataPlan(mutants);
  const adapter = adapterFactory();
  const outcomes: MutantOutcome[] = [];

  try {
    let baseline;
    try {
      baseline = await adapter.runBaseline(plan, { cwd: options.cwd });
    } catch (err) {
      return {
        verdict: 'CONFIG_ERROR',
        exitCode: EXIT_CODES.CONFIG_ERROR,
        truthScore: 0,
        mode: slice.mode,
        baseRef: slice.baseRef,
        filesScanned,
        mutantsGenerated: mutants.length,
        mutantsTested: 0,
        elapsedMs: Math.round(performance.now() - startMs),
        theaterFindings,
        outcomes: [],
        summary: emptySummary(),
        errorMessage: `Vitest runner failed to start (${err instanceof Error ? err.message : String(err)}). Use "mutaprobe audit" for non-Vitest repos.`,
      };
    }
    if (!baseline.ok) {
      return {
        verdict: 'BASELINE_FAILED',
        exitCode: EXIT_CODES.BASELINE_FAILED,
        truthScore: 0,
        mode: slice.mode,
        baseRef: slice.baseRef,
        filesScanned,
        mutantsGenerated: mutants.length,
        mutantsTested: 0,
        elapsedMs: Math.round(performance.now() - startMs),
        theaterFindings,
        outcomes: [],
        summary: emptySummary(),
        errorMessage: baseline.errorMessage ?? 'Baseline tests failed before mutation.',
      };
    }

    for (const mutant of mutants) {
      const coveringTests = baseline.hitMap.get(mutant.id) ?? [];
      if (coveringTests.length === 0) {
        outcomes.push({ mutant, status: 'NO_COVERAGE', coveringTests: [], durationMs: 0 });
        continue;
      }
      outcomes.push(await adapter.runMutant(mutant, coveringTests, { cwd: options.cwd }));
    }
  } finally {
    await adapter.dispose();
  }

  const fin = finalizeVerdict({ theaterFindings, outcomes, strict, hookMode });
  return {
    verdict: fin.verdict,
    exitCode: fin.exitCode,
    truthScore: fin.truthScore,
    mode: slice.mode,
    baseRef: slice.baseRef,
    filesScanned,
    mutantsGenerated: mutants.length,
    mutantsTested: outcomes.filter((o) => o.status !== 'NO_COVERAGE').length,
    elapsedMs: Math.round(performance.now() - startMs),
    theaterFindings,
    outcomes,
    summary: fin.summary,
  };
}

function escapeMd(text: string): string {
  const flat = text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  return flat.length > 100 ? `${flat.slice(0, 99)}…` : flat;
}

function compactText(text: string, maxLen = 100): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

export function formatReport(report: CheckReport, format: ReportFormat): string {
  if (format === 'json') return JSON.stringify(report, null, 2);

  const gaps = report.outcomes.filter((o) => o.status === 'SURVIVED' || o.status === 'NO_COVERAGE');

  if (format === 'hook') {
    const lines = [
      `[mutaprobe] ${report.verdict} (truth=${report.truthScore}%, ${report.elapsedMs}ms, files=${report.filesScanned})`,
    ];
    for (const f of report.theaterFindings.slice(0, 8)) {
      lines.push(`- [${f.tier}] ${f.ruleId} ${f.file}:${f.line} — ${f.message}`);
    }
    for (const g of gaps.slice(0, 8)) {
      lines.push(
        `- [${g.mutant.tier}] ${g.status} ${g.mutant.relPath}:${g.mutant.line} (${g.mutant.operatorId}): ${g.mutant.fixHint}`,
      );
    }
    if (report.errorMessage) lines.push(`- ERROR: ${report.errorMessage}`);
    lines.push('Fix these test gaps with real behavioral assertions before finishing.');
    return lines.slice(0, 24).join('\n');
  }

  if (format === 'markdown') {
    const icon =
      report.verdict === 'PASS' || report.verdict === 'NO_EXECUTABLE_CHANGES' ? '✅' : '❌';
    const lines = [
      '<!-- mutaprobe-report -->',
      `## ${icon} mutaprobe — Test Truth Score: ${report.truthScore}%`,
      '',
      `**Verdict:** \`${report.verdict}\` · **Mode:** \`${report.mode}\`${report.baseRef ? ` (\`${report.baseRef}\`)` : ''} · **Files:** ${report.filesScanned} · **Mutants:** ${report.summary.killed + report.summary.timeout}/${report.mutantsGenerated} killed (${report.summary.survived} survived, ${report.summary.noCoverage} uncovered) · **Time:** ${report.elapsedMs}ms`,
      '',
    ];
    if (report.errorMessage) lines.push(`> **Error:** ${report.errorMessage}`, '');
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
        lines.push(
          `| **${g.mutant.tier}** | \`${g.status}\` | \`${g.mutant.relPath}:${g.mutant.line}\` | ${mut} | ${escapeMd(g.mutant.fixHint)} |`,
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
    `mutaprobe ${report.verdict}  score=${report.truthScore}%  mutants=${report.summary.killed + report.summary.timeout}/${report.mutantsGenerated} killed (${report.summary.survived} survived, ${report.summary.noCoverage} uncovered)  theater=${report.theaterFindings.length}  time=${report.elapsedMs}ms`,
  ];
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
    }
  }
  return lines.join('\n');
}
