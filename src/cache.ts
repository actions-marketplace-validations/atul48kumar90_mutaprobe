import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MutantOutcome, MutantSite, RunnerName, TestRef } from './types.js';

const CACHE_SCHEMA_VERSION = '1';
const MAX_CACHE_ENTRIES = 5000;

interface CachedEntry {
  status: 'KILLED' | 'KILLED_TIMEOUT';
  killedBy?: TestRef;
  ts: number;
}

interface CachePayload {
  version: string;
  entries: Record<string, CachedEntry>;
}

export function resolveCachePath(cwd: string): string | null {
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!gitDir) return null;
    const absGitDir = path.isAbsolute(gitDir) ? gitDir : path.resolve(cwd, gitDir);
    if (!fs.existsSync(absGitDir)) return null;
    return path.join(absGitDir, 'mutaprobe-cache.json');
  } catch {
    return null;
  }
}

function sha256(parts: string[]): string {
  const h = crypto.createHash('sha256');
  for (const p of parts) {
    h.update(p);
    h.update('\0');
  }
  return h.digest('hex').slice(0, 32);
}

export class MutantCache {
  private cachePath: string | null;
  private entries = new Map<string, CachedEntry>();
  private dirty = false;
  private fileHashCache = new Map<string, string>();

  constructor(cwd: string, disabled = false) {
    this.cachePath = disabled ? null : resolveCachePath(cwd);
    this.load();
  }

  private load(): void {
    if (!this.cachePath || !fs.existsSync(this.cachePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.cachePath, 'utf8')) as CachePayload;
      if (raw?.version !== CACHE_SCHEMA_VERSION || !raw.entries || typeof raw.entries !== 'object') {
        return;
      }
      let loaded = 0;
      for (const k of Object.keys(raw.entries)) {
        if (loaded >= MAX_CACHE_ENTRIES) break;
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        const v = raw.entries[k];
        if (
          v &&
          typeof v === 'object' &&
          (v.status === 'KILLED' || v.status === 'KILLED_TIMEOUT') &&
          typeof v.ts === 'number' &&
          Number.isFinite(v.ts)
        ) {
          const killedBy =
            v.killedBy &&
            typeof v.killedBy === 'object' &&
            typeof v.killedBy.file === 'string' &&
            typeof v.killedBy.name === 'string'
              ? { file: v.killedBy.file.slice(0, 512), name: v.killedBy.name.slice(0, 512) }
              : undefined;
          this.entries.set(k, { status: v.status, killedBy, ts: v.ts });
          loaded += 1;
        }
      }
    } catch {
      // ignore corrupt cache file
    }
  }

  private hashFile(absPath: string): string {
    const cached = this.fileHashCache.get(absPath);
    if (cached !== undefined) return cached;
    let digest = 'MISSING';
    try {
      digest = crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex').slice(0, 24);
    } catch {
      // missing file
    }
    this.fileHashCache.set(absPath, digest);
    return digest;
  }

  computeKey(input: {
    adapterName: RunnerName;
    mutant: MutantSite;
    coveringTests: TestRef[];
    changedSourceAbsPaths: string[];
    packageRoot: string;
  }): string {
    const { adapterName, mutant, coveringTests, changedSourceAbsPaths, packageRoot } = input;
    const uniqueTestFiles = [...new Set(coveringTests.map((t) => path.resolve(packageRoot, t.file)))].sort();
    const sortedSources = [...new Set(changedSourceAbsPaths.map((p) => path.resolve(p)))].sort();

    const parts: string[] = [
      CACHE_SCHEMA_VERSION,
      adapterName,
      mutant.relPath,
      mutant.operatorId,
      String(mutant.line),
      mutant.originalText,
      mutant.mutatedText,
      this.hashFile(mutant.absPath),
      this.hashFile(path.join(packageRoot, 'package.json')),
      this.hashFile(path.join(packageRoot, 'pyproject.toml')),
    ];
    for (const s of sortedSources) {
      parts.push(`S:${s}:${this.hashFile(s)}`);
    }
    for (const tf of uniqueTestFiles) {
      parts.push(`T:${tf}:${this.hashFile(tf)}`);
    }
    return sha256(parts);
  }

  get(key: string, mutant: MutantSite, coveringTests: TestRef[]): MutantOutcome | null {
    if (!this.cachePath) return null;
    const hit = this.entries.get(key);
    if (!hit) return null;
    hit.ts = Date.now();
    return {
      mutant,
      status: hit.status,
      killedBy: hit.killedBy,
      coveringTests,
      durationMs: 0,
      cached: true,
    };
  }

  set(key: string, outcome: MutantOutcome): void {
    if (!this.cachePath) return;
    if (outcome.status !== 'KILLED' && outcome.status !== 'KILLED_TIMEOUT') return;
    this.entries.set(key, {
      status: outcome.status,
      killedBy: outcome.killedBy,
      ts: Date.now(),
    });
    this.dirty = true;
  }

  save(): void {
    if (!this.cachePath || !this.dirty) return;
    try {
      // Bound cache size by recency
      let pairs = [...this.entries.entries()];
      if (pairs.length > MAX_CACHE_ENTRIES) {
        pairs.sort((a, b) => b[1].ts - a[1].ts);
        pairs = pairs.slice(0, MAX_CACHE_ENTRIES);
      }
      const payload: CachePayload = {
        version: CACHE_SCHEMA_VERSION,
        entries: Object.fromEntries(pairs),
      };
      const tmpPath = `${this.cachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload));
      fs.renameSync(tmpPath, this.cachePath);
      this.dirty = false;
    } catch {
      // non-fatal cache write error
    }
  }
}
