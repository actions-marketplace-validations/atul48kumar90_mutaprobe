import fs from 'node:fs';
import path from 'node:path';
import type { BaselineDelta, BaselineSnapshot, CheckReport } from './types.js';

export function readBaselineSnapshot(filePath: string): BaselineSnapshot | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<BaselineSnapshot>;
    if (raw && raw.version === 1 && typeof raw.truthScore === 'number') {
      return {
        version: 1,
        truthScore: raw.truthScore,
        mutantsGenerated: Number(raw.mutantsGenerated ?? 0),
        mutantsKilled: Number(raw.mutantsKilled ?? 0),
        theaterCount: Number(raw.theaterCount ?? 0),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
      };
    }
  } catch {
    // ignore corrupt baseline file
  }
  return null;
}

export function writeBaselineSnapshot(filePath: string, report: CheckReport): BaselineSnapshot {
  const snapshot: BaselineSnapshot = {
    version: 1,
    truthScore: report.truthScore,
    mutantsGenerated: report.mutantsGenerated,
    mutantsKilled: report.summary.killed + report.summary.timeout,
    theaterCount: report.theaterFindings.length,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`);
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
