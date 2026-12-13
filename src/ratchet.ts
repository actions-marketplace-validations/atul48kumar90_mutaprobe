import path from 'node:path';
import { readFileNoFollow, writeFileNoFollow } from './exec.js';
import { killedFingerprints, pairFingerprintStatus } from './guard.js';
import type { BaselineDelta, BaselineSnapshot, CheckReport } from './types.js';

export function readBaselineSnapshot(filePath: string, cwd?: string): BaselineSnapshot | null {
  const res = readFileNoFollow(filePath, cwd);
  if (!res.ok) return null;
  try {
    const raw = JSON.parse(res.content) as Partial<BaselineSnapshot>;
    if (
      raw &&
      raw.version === 1 &&
      typeof raw.truthScore === 'number' &&
      Number.isFinite(raw.truthScore) &&
      raw.truthScore >= 0 &&
      raw.truthScore <= 100
    ) {
      const prints = Array.isArray(raw.killedFingerprints)
        ? raw.killedFingerprints.filter((item): item is string => typeof item === 'string')
        : undefined;
      return {
        version: 1,
        truthScore: raw.truthScore,
        mutantsGenerated: Number.isFinite(Number(raw.mutantsGenerated)) ? Number(raw.mutantsGenerated) : 0,
        mutantsKilled: Number.isFinite(Number(raw.mutantsKilled)) ? Number(raw.mutantsKilled) : 0,
        theaterCount: Number.isFinite(Number(raw.theaterCount)) ? Number(raw.theaterCount) : 0,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        ...(Array.isArray(raw.killedFingerprints) ? { killedFingerprints: prints } : {}),
      };
    }
  } catch {
    // ignore corrupt baseline JSON
  }
  return null;
}

export function writeBaselineSnapshot(
  filePath: string,
  report: CheckReport,
  cwd?: string,
  preserveFingerprints?: string[],
): BaselineSnapshot | null {
  const fingerprints = new Set(killedFingerprints(report.outcomes));
  if (preserveFingerprints && preserveFingerprints.length > 0) {
    if (report.verdict !== 'PASS') {
      for (const fp of preserveFingerprints) fingerprints.add(fp);
    } else {
      const paired = pairFingerprintStatus(preserveFingerprints, report.outcomes);
      for (const fp of preserveFingerprints) {
        if (paired.get(fp) === 'missing') fingerprints.add(fp);
      }
    }
  }
  const snapshot: BaselineSnapshot = {
    version: 1,
    truthScore: report.truthScore,
    mutantsGenerated: report.mutantsGenerated,
    mutantsKilled: report.summary.killed + report.summary.timeout,
    theaterCount: report.theaterFindings.length,
    updatedAt: new Date().toISOString(),
    killedFingerprints: [...fingerprints].sort(),
  };
  const resolvedPath = cwd ? path.resolve(cwd, filePath) : path.resolve(filePath);
  if (!writeFileNoFollow(resolvedPath, `${JSON.stringify(snapshot, null, 2)}\n`, cwd)) return null;
  return snapshot;
}

export function computeBaselineDelta(
  truthScore: number,
  baseline: BaselineSnapshot | null,
): BaselineDelta | undefined {
  if (!baseline) return undefined;
  const delta = truthScore - baseline.truthScore;
  return {
    previousScore: baseline.truthScore,
    delta,
    regressed: delta < 0,
  };
}
