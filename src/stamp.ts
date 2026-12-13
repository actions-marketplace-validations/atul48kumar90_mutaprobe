import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readFileNoFollow, readPackageVersion, resolveContainedEntry, resolveSafeGitDir, writeFileNoFollow } from './exec.js';
import type { CheckReport, DiffMode, RunStamp } from './types.js';

function gitTop(cwd: string): string | null {
  return resolveSafeGitDir(cwd)?.top ?? null;
}

function gitDir(cwd: string): string | null {
  return resolveSafeGitDir(cwd)?.gitDir ?? null;
}

export function headSha(cwd: string): string | null {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function gitBytes(cwd: string, args: string[]): Buffer {
  return execFileSync('git', args, {
    cwd,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function untrackedFiles(top: string): string[] {
  return execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: top,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .split('\0')
    .filter(Boolean)
    .sort();
}

function hashUntracked(top: string, hash: ReturnType<typeof createHash>): void {
  for (const rel of untrackedFiles(top)) {
    const abs = resolveContainedEntry(top, rel);
    if (!abs) continue;
    let listed: fs.Stats;
    try {
      listed = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (listed.isSymbolicLink()) {
      let target: string;
      try {
        target = fs.readlinkSync(abs);
      } catch {
        continue;
      }
      const buf = Buffer.from(target, 'utf8');
      hash.update('\0');
      hash.update(rel);
      hash.update('\0L');
      hash.update(String(buf.length));
      hash.update('\0');
      hash.update(buf);
      continue;
    }
    if (!listed.isFile()) continue;
    const buf = fs.readFileSync(abs);
    hash.update('\0');
    hash.update(rel);
    hash.update('\0F');
    hash.update(String(buf.length));
    hash.update('\0');
    hash.update(buf);
  }
}

export function worktreeDigest(cwd: string, mode: DiffMode = 'working'): string | null {
  if (mode === 'files') return null;
  const top = gitTop(cwd);
  if (!top) return null;
  try {
    const hash = createHash('sha256');
    hash.update(mode);
    hash.update('\0');
    if (mode === 'range') {
      const dirty = gitBytes(top, ['status', '--porcelain', '-uall']);
      if (dirty.length > 0) return null;
      hash.update('clean');
      return hash.digest('hex');
    }
    if (mode === 'staged') {
      const unstaged = gitBytes(top, ['diff', '--binary']);
      if (unstaged.length > 0 || untrackedFiles(top).length > 0) return null;
      hash.update(gitBytes(top, ['diff', '--cached', '--binary']));
      return hash.digest('hex');
    }
    const statusRaw = gitBytes(top, ['status', '--porcelain', '-z', '-uall']).toString('utf8');
    const tokens = statusRaw.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry) continue;
      const x = entry[0];
      const y = entry[1];
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
      if (x !== ' ' && x !== '?' && x !== '!' && y !== ' ') return null;
    }
    const cached = gitBytes(top, ['diff', '--cached', '--binary']);
    const headDiff = gitBytes(top, ['diff', 'HEAD', '--binary']);
    hash.update(String(cached.length));
    hash.update('\0');
    hash.update(cached);
    hash.update(String(headDiff.length));
    hash.update('\0');
    hash.update(headDiff);
    hashUntracked(top, hash);
    return hash.digest('hex');
  } catch {
    return null;
  }
}

export function stampPath(cwd: string): string | null {
  const dir = gitDir(cwd);
  return dir ? path.join(dir, 'mutaprobe-stamp.json') : null;
}

export function writeRunStamp(cwd: string, report: CheckReport): RunStamp | null {
  const dir = gitDir(cwd);
  if (!dir) return null;
  const file = path.join(dir, 'mutaprobe-stamp.json');
  const sha = headSha(cwd);
  const tree = worktreeDigest(cwd, report.mode);
  if (!sha || !tree) return null;
  const stamp: RunStamp = {
    version: 1,
    sha,
    tree,
    mode: report.mode,
    verdict: report.verdict,
    exitCode: report.exitCode,
    truthScore: report.verdict === 'VOID' ? null : report.truthScore,
    toolVersion: readPackageVersion(),
  };
  if (!writeFileNoFollow(file, `${JSON.stringify(stamp)}\n`, dir)) return null;
  return stamp;
}

export function readRunStamp(cwd: string): RunStamp | null {
  const dir = gitDir(cwd);
  if (!dir) return null;
  const file = path.join(dir, 'mutaprobe-stamp.json');
  const res = readFileNoFollow(file, dir);
  if (!res.ok) return null;
  try {
    const raw = JSON.parse(res.content) as Partial<RunStamp>;
    if (
      raw?.version !== 1 ||
      typeof raw.sha !== 'string' ||
      typeof raw.tree !== 'string' ||
      typeof raw.exitCode !== 'number' ||
      (raw.mode !== 'working' && raw.mode !== 'staged' && raw.mode !== 'range') ||
      typeof raw.verdict !== 'string'
    ) {
      return null;
    }
    return raw as RunStamp;
  } catch {
    return null;
  }
}

export function stampMatchesHead(cwd: string, head: string): boolean {
  if (!/^[0-9a-f]{40}$/i.test(head)) return false;
  const stamp = readRunStamp(cwd);
  return Boolean(
    stamp &&
      stamp.mode !== 'files' &&
      stamp.exitCode === 0 &&
      (stamp.verdict === 'PASS' || stamp.verdict === 'NO_EXECUTABLE_CHANGES') &&
      stamp.sha === head &&
      stamp.tree === worktreeDigest(cwd, stamp.mode),
  );
}
