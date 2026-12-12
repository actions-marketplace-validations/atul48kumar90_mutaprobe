export * from './core/types.js';
export { sliceGitDiff, parseUnifiedDiff, isTestFile, isSupportedCodeFile } from './core/diff-slicer.js';
export { auditTestFile, auditTestFiles } from './core/theater-auditor.js';
export { planMutantsForFile, planMutants, selectMutantBudget } from './core/mutant-planner.js';
export { emitSchemataForFile, buildSchemataPlan } from './core/schemata-emitter.js';
export { runAudit, runCheck } from './core/orchestrator.js';
export { formatReport, type ReportFormat } from './core/reporter.js';
export { VitestAdapter } from './runners/vitest-adapter.js';
export { detectVitest, type RunnerAdapter, type RunnerOptions } from './runners/adapter.js';
