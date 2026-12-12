export type Severity = 'CRITICAL' | 'HIGH';

export type DiffMode = 'working' | 'staged' | 'range' | 'files';

export interface FileDiffSpan {
  absPath: string;
  relPath: string;
  isTest: boolean;
  addedLines: Set<number>;
  removedLines: string[];
}

export interface DiffSlice {
  mode: DiffMode;
  baseRef?: string;
  sourceFiles: FileDiffSpan[];
  testFiles: FileDiffSpan[];
}

export type TheaterRuleId =
  | 'SELF_MOCKING_TARGET'
  | 'ZERO_ASSERTION_TEST'
  | 'ASSERTION_REMOVED_IN_DIFF'
  | 'ASSERTION_WEAKENED_IN_DIFF'
  | 'COMMENTED_OUT_ASSERTION'
  | 'SWALLOWED_ERROR_IN_TEST'
  | 'TEST_SKIPPED_OR_FOCUSED'
  | 'TAUTOLOGY_ASSERTION'
  | 'WEAK_ASSERTION_ONLY'
  | 'MOCK_ONLY_ASSERTION'
  | 'MOCK_ECHO_ASSERTION'
  | 'SNAPSHOT_ONLY_ASSERTION';

export interface TheaterFinding {
  ruleId: TheaterRuleId;
  tier: Severity;
  file: string;
  line: number;
  message: string;
  snippet?: string;
}

export type MutantOperatorId =
  | 'GUARD_FORCE_TRUE'
  | 'GUARD_FORCE_FALSE'
  | 'EARLY_RETURN_DROP'
  | 'THROW_DROP'
  | 'AWAIT_DROP'
  | 'CATCH_SWALLOW'
  | 'ASYNC_PROMISE_DROP'
  | 'BOUNDARY_SHIFT'
  | 'EQUALITY_FLIP'
  | 'LOGICAL_OR_RETURN_FLIP'
  | 'ARRAY_METHOD_FLIP'
  | 'TERNARY_BRANCH_FLIP';

export type MutantKind = 'expr' | 'stmt';

export interface MutantSite {
  id: number;
  operatorId: MutantOperatorId;
  tier: Severity;
  kind: MutantKind;
  absPath: string;
  relPath: string;
  line: number;
  column: number;
  start: number;
  end: number;
  originalText: string;
  mutatedText: string;
  isTopLevel: boolean;
  fixHint: string;
}

export interface SchemataFileResult {
  absPath: string;
  relPath: string;
  code: string;
  map: string;
  mutantIds: number[];
}

export interface SchemataPlan {
  mutants: MutantSite[];
  filesByAbsPath: Map<string, SchemataFileResult>;
}

export interface TestRef {
  file: string;
  name: string;
}

export type MutantStatus =
  | 'KILLED'
  | 'KILLED_TIMEOUT'
  | 'SURVIVED'
  | 'NO_COVERAGE'
  | 'INCONCLUSIVE';

export interface RepairTarget {
  suggestedTestFile?: string;
  coveringTestNames?: string[];
}

export interface MutantOutcome {
  mutant: MutantSite;
  status: MutantStatus;
  killedBy?: TestRef;
  coveringTests: TestRef[];
  durationMs: number;
  cached?: boolean;
  repairTarget?: RepairTarget;
}

export interface BaselineDelta {
  previousScore: number;
  delta: number;
  regressed: boolean;
}

export interface BaselineSnapshot {
  version: 1;
  truthScore: number;
  mutantsGenerated: number;
  mutantsKilled: number;
  theaterCount: number;
  updatedAt: string;
}

export type RunnerName = 'vitest' | 'node' | 'bun' | 'jest' | 'python';
export type RunnerOption = 'auto' | RunnerName | 'pytest';

export interface BaselineResult {
  ok: boolean;
  durationMs: number;
  hitMap: Map<number, TestRef[]>;
  testDurationsMs: Map<string, number>;
  errorMessage?: string;
}

export type CheckVerdict =
  | 'PASS'
  | 'FAIL'
  | 'NO_EXECUTABLE_CHANGES'
  | 'BASELINE_FAILED'
  | 'CONFIG_ERROR';

export const EXIT_CODES = {
  PASS: 0,
  FAIL: 1,
  HOOK_BLOCK: 2,
  BASELINE_FAILED: 3,
  CONFIG_ERROR: 4,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export interface CheckOptions {
  cwd: string;
  mode?: DiffMode;
  baseRef?: string;
  files?: string[];
  ignore?: string[];
  runner?: RunnerOption;
  maxMutants?: number;
  strict?: boolean;
  hookMode?: boolean;
  auditOnly?: boolean;
  preSliced?: DiffSlice;
  noCache?: boolean;
  baselinePath?: string;
  writeBaselinePath?: string;
  ratchet?: boolean;
  minScore?: number;
}

export interface CheckReport {
  verdict: CheckVerdict;
  exitCode: ExitCode;
  truthScore: number;
  mode: DiffMode;
  baseRef?: string;
  filesScanned: number;
  mutantsGenerated: number;
  mutantsTested: number;
  elapsedMs: number;
  theaterFindings: TheaterFinding[];
  outcomes: MutantOutcome[];
  summary: {
    killed: number;
    timeout: number;
    survived: number;
    noCoverage: number;
    inconclusive: number;
    criticalBlocking: number;
    cacheHits?: number;
  };
  baselineDelta?: BaselineDelta;
  workspaces?: string[];
  errorMessage?: string;
}

export function computeTruthScore(input: {
  total: number;
  killed: number;
  timeout: number;
  theaterFindings: number;
}): number {
  if (input.total === 0) {
    return input.theaterFindings === 0 ? 100 : 0;
  }
  return Math.floor((100 * (input.killed + input.timeout)) / input.total);
}
