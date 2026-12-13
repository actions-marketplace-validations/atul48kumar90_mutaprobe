import path from 'node:path';
import { pathMatchesPattern } from './diff.js';
import { readFileNoFollow } from './exec.js';
import { computeTruthScore, type MutantOutcome } from './types.js';

export interface ScopeRule {
  include: string;
  minScore: number;
}

export function loadScopes(cwd: string): { ok: true; rules: ScopeRule[] } | { ok: false; error: string } {
  const file = path.join(cwd, '.mutaprobe.json');
  const res = readFileNoFollow(file, cwd);
  if (!res.ok) {
    if (res.reason === 'missing') return { ok: true, rules: [] };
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
  const scopes = (raw as { scopes?: unknown }).scopes;
  if (scopes === undefined) return { ok: true, rules: [] };
  if (!Array.isArray(scopes)) return { ok: false, error: '.mutaprobe.json scopes must be an array.' };
  if (scopes.length > 200) return { ok: false, error: '.mutaprobe.json supports at most 200 scopes.' };
  const rules: ScopeRule[] = [];
  for (const item of scopes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'Each scope needs include and minScore.' };
    }
    const include = (item as { include?: unknown }).include;
    const minScore = (item as { minScore?: unknown }).minScore;
    if (
      typeof include !== 'string' ||
      include.length === 0 ||
      include.length > 256 ||
      include.startsWith('-') ||
      include.startsWith('/') ||
      /[\0\r\n]/.test(include)
    ) {
      return { ok: false, error: 'Scope include must be a repo-relative path or glob.' };
    }
    if (typeof minScore !== 'number' || !Number.isInteger(minScore) || minScore < 0 || minScore > 100) {
      return { ok: false, error: 'Scope minScore must be an integer from 0 to 100.' };
    }
    rules.push({ include, minScore });
  }
  return { ok: true, rules };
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
