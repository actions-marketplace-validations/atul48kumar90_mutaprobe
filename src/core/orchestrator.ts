import { sliceGitDiff } from './diff-slicer.js';
import { planMutants } from './mutant-planner.js';
import { buildSchemataPlan } from './schemata-emitter.js';
import { auditTestFiles } from './theater-auditor.js';
import {
  computeTruthScore,
  EXIT_CODES,
  type CheckOptions,
  type CheckReport,
  type MutantOutcome,
} from './types.js';
import type { RunnerAdapter } from '../runners/adapter.js';
import { VitestAdapter } from '../runners/vitest-adapter.js';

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
}): {
  verdict: CheckReport['verdict'];
  exitCode: CheckReport['exitCode'];
  truthScore: number;
  summary: CheckReport['summary'];
} {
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
    verdict: failed ? 'FAIL' : 'PASS',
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

  // Phase 1: <100ms Static AST Test-Theater Audit (runner-agnostic)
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

  // Phase 2: Tiered Semantic Mutant Planning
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

  // Phase 3: Warm In-Process Schemata Execution (Vitest)
  const plan = await buildSchemataPlan(mutants);
  const adapter = adapterFactory();
  const outcomes: MutantOutcome[] = [];

  try {
    const baseline = await adapter.runBaseline(plan, { cwd: options.cwd });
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
        outcomes.push({
          mutant,
          status: 'NO_COVERAGE',
          coveringTests: [],
          durationMs: 0,
        });
        continue;
      }
      const outcome = await adapter.runMutant(mutant, coveringTests, { cwd: options.cwd });
      outcomes.push(outcome);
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
