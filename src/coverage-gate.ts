import type { SchemataPlan, TestRef } from './types.js';

export function diffCoverage(
  plan: SchemataPlan,
  hitMap: Map<number, TestRef[]>,
  changedLines: Map<string, Set<number>>,
): { uncovered: string[]; executable: number } {
  const executable = new Set<string>();
  const covered = new Set<string>();
  for (const mutant of plan.mutants) {
    const lines = changedLines.get(mutant.relPath);
    if (!lines || !lines.has(mutant.line)) continue;
    const key = `${mutant.relPath}:${mutant.line}`;
    executable.add(key);
    const hits = hitMap.get(mutant.id);
    if (hits && hits.length > 0) covered.add(key);
  }
  const uncovered = [...executable].filter((key) => !covered.has(key)).sort();
  return { uncovered, executable: executable.size };
}

export function diffCoverageBlocks(coverage: { uncovered: string[]; executable: number }): boolean {
  return coverage.executable > 0 && coverage.uncovered.length === coverage.executable;
}
