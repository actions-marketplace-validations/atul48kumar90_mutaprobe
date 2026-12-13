import fs from 'node:fs';
import path from 'node:path';
import { normalizePosix, pathMatchesPattern } from './diff.js';
import { readFileNoFollow } from './exec.js';
import { computeTruthScore, type MutantOutcome } from './types.js';

export interface ScopeRule {
  include: string;
  minScore: number;
}

function validateRepoPattern(raw: unknown, fieldName: string): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > 256 ||
    raw.startsWith('-') ||
    raw.startsWith('/') ||
    /[\0\r\n]/.test(raw)
  ) {
    return `${fieldName} must be a repo-relative path or glob.`;
  }
  return null;
}

export function repoRelativePath(baseDir: string | undefined, targetAbsPath: string): string | undefined {
  if (!baseDir) return undefined;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetAbsPath);
  try {
    const realRel = path.relative(fs.realpathSync(resolvedBase), fs.realpathSync(resolvedTarget));
    if (!realRel.startsWith('..') && !path.isAbsolute(realRel)) {
      return normalizePosix(realRel);
    }
  } catch {
    // fall back to un-realpathed relative check
  }
  const rawRel = path.relative(resolvedBase, resolvedTarget);
  if (!rawRel.startsWith('..') && !path.isAbsolute(rawRel)) {
    return normalizePosix(rawRel);
  }
  return undefined;
}

export function isTestExcluded(relPath: string, patterns: string[] | undefined, repoRelPath?: string): boolean {
  if (!patterns || patterns.length === 0) return false;
  const norm = normalizePosix(relPath);
  const normRepo = repoRelPath ? normalizePosix(repoRelPath) : null;
  return patterns.some(
    (pat) => pathMatchesPattern(pat, norm) || Boolean(normRepo && normRepo !== norm && pathMatchesPattern(pat, normRepo)),
  );
}

export function loadScopes(
  cwd: string,
): { ok: true; rules: ScopeRule[]; testExclude: string[] } | { ok: false; error: string } {
  const file = path.join(cwd, '.mutaprobe.json');
  const res = readFileNoFollow(file, cwd);
  if (!res.ok) {
    if (res.reason === 'missing') return { ok: true, rules: [], testExclude: [] };
    if (res.reason === 'unsafe') {
      return { ok: false, error: '.mutaprobe.json must not be a symlink outside the workspace.' };
    }
    return { ok: false, error: 'Failed to inspect .mutaprobe.json.' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(res.content);
  } catch {
    return { ok: false, error: '.mutaprobe.json is not valid JSON.' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '.mutaprobe.json must be an object.' };
  }

  const rawTestExclude = (raw as { testExclude?: unknown }).testExclude;
  const testExclude: string[] = [];
  if (rawTestExclude !== undefined) {
    if (!Array.isArray(rawTestExclude)) {
      return { ok: false, error: '.mutaprobe.json testExclude must be an array.' };
    }
    if (rawTestExclude.length > 200) {
      return { ok: false, error: '.mutaprobe.json supports at most 200 testExclude patterns.' };
    }
    for (const pat of rawTestExclude) {
      const err = validateRepoPattern(pat, 'testExclude entry');
      if (err) return { ok: false, error: err };
      testExclude.push(pat as string);
    }
  }

  const scopes = (raw as { scopes?: unknown }).scopes;
  if (scopes === undefined) return { ok: true, rules: [], testExclude };
  if (!Array.isArray(scopes)) return { ok: false, error: '.mutaprobe.json scopes must be an array.' };
  if (scopes.length > 200) return { ok: false, error: '.mutaprobe.json supports at most 200 scopes.' };
  const rules: ScopeRule[] = [];
  for (const item of scopes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'Each scope needs include and minScore.' };
    }
    const include = (item as { include?: unknown }).include;
    const minScore = (item as { minScore?: unknown }).minScore;
    const includeErr = validateRepoPattern(include, 'Scope include');
    if (includeErr) return { ok: false, error: includeErr };
    if (typeof minScore !== 'number' || !Number.isInteger(minScore) || minScore < 0 || minScore > 100) {
      return { ok: false, error: 'Scope minScore must be an integer from 0 to 100.' };
    }
    rules.push({ include: include as string, minScore });
  }
  return { ok: true, rules, testExclude };
}

export function scopeScore(rule: ScopeRule, outcomes: MutantOutcome[]): number | null {
  const matched = outcomes.filter((o) => pathMatchesPattern(rule.include, o.mutant.relPath));
  if (matched.length === 0) return null;
  let killed = 0;
  let timeout = 0;
  for (const outcome of matched) {
    if (outcome.status === 'KILLED') killed += 1;
    else if (outcome.status === 'KILLED_TIMEOUT') timeout += 1;
  }
  return computeTruthScore({ total: matched.length, killed, timeout, theaterFindings: 0 });
}
