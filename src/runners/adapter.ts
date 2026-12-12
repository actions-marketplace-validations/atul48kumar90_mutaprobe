import fs from 'node:fs';
import path from 'node:path';
import type { BaselineResult, MutantOutcome, MutantSite, SchemataPlan, TestRef } from '../core/types.js';

export interface RunnerOptions {
  cwd: string;
  timeoutMultiplier?: number;
  minTimeoutMs?: number;
}

export interface RunnerAdapter {
  readonly name: 'vitest';
  detect(cwd: string): Promise<boolean>;
  runBaseline(plan: SchemataPlan, options: RunnerOptions): Promise<BaselineResult>;
  runMutant(mutant: MutantSite, coveringTests: TestRef[], options: RunnerOptions): Promise<MutantOutcome>;
  dispose(): Promise<void>;
}

export async function detectVitest(cwd: string): Promise<boolean> {
  const configCandidates = [
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.js',
    'vitest.config.mjs',
    'vite.config.ts',
    'vite.config.mts',
  ];
  for (const candidate of configCandidates) {
    if (fs.existsSync(path.join(cwd, candidate))) {
      return true;
    }
  }
  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        scripts?: Record<string, string>;
      };
      if (pkg.dependencies?.vitest || pkg.devDependencies?.vitest) return true;
      if (pkg.scripts?.test && /\bvitest\b/.test(pkg.scripts.test)) return true;
    } catch {
      // ignore malformed package.json
    }
  }
  return false;
}
