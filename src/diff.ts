import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DiffMode, DiffSlice, FileDiffSpan } from './types.js';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py']);
const IGNORED_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.tox',
]);
const JS_TEST_FILE_PATTERN =
  /(^|\/)(__tests__|tests?)\/.*\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$|\.(test|spec|test-d|spec-d|tst|e2e|integration)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const PY_TEST_FILE_PATTERN = /(^|\/)(test_[^/]+\.py|[^/]+_test\.py)$/;
const PY_NON_TEST_BASENAMES = new Set(['__init__.py', 'conftest.py', 'setup.py']);
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

export function normalizePosix(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

const MAX_IGNORE_PATTERNS = 200;
const MAX_PATTERN_LEN = 256;

export function loadIgnorePatterns(cwd: string, extra: string[] = []): string[] {
  const patterns: string[] = [];
  const ignorePath = path.join(cwd, '.mutaprobeignore');
  if (fs.existsSync(ignorePath)) {
    try {
      for (const line of fs.readFileSync(ignorePath, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#') && trimmed.length <= MAX_PATTERN_LEN) {
          patterns.push(trimmed);
          if (patterns.length >= MAX_IGNORE_PATTERNS) break;
        }
      }
    } catch {
      // ignore unreadable .mutaprobeignore
    }
  }
  for (const p of extra) {
    const trimmed = p.trim();
    if (trimmed && trimmed.length <= MAX_PATTERN_LEN) patterns.push(trimmed);
  }
  return patterns;
}

/**
 * Deterministic O(P * S) glob matcher (no RegExp compilation, immune to ReDoS).
 * Supports `*` (single path segment), `**` (zero or more segments/chars), and `?` (single non-slash char).
 */
function matchGlobLinear(pattern: string, text: string): boolean {
  const clean = normalizePosix(pattern)
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\*{3,}/g, '**')
    .replace(/(?:\*\*\/){2,}/g, '**/');
  if (!clean) return false;

  // Tokenize pattern into linear steps: 'GLOBSTAR' (**), 'GLOBSTAR_DIR' (**/), 'STAR' (*), 'QMARK' (?), or literal char
  const tokens: Array<{ kind: 'GS' | 'GSD' | 'ST' | 'QM' | 'CH'; ch?: string }> = [];
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          tokens.push({ kind: 'GSD' });
          i += 2;
        } else {
          tokens.push({ kind: 'GS' });
          i += 1;
        }
      } else {
        tokens.push({ kind: 'ST' });
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'QM' });
    } else {
      tokens.push({ kind: 'CH', ch });
    }
  }

  const m = tokens.length;
  const n = text.length;
  // dp[i][j] = tokens[0..i) matches text[0..j); computed row-by-row in O(m * n)
  let prev = new Uint8Array(n + 1);
  prev[0] = 1;
  for (let i = 0; i < m; i++) {
    const tok = tokens[i];
    const curr = new Uint8Array(n + 1);
    if (tok.kind === 'GS') {
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (prev[j]) seen = 1;
        curr[j] = seen;
      }
    } else if (tok.kind === 'GSD') {
      // Matches empty string OR any prefix ending with '/'
      let seen = 0;
      for (let j = 0; j <= n; j++) {
        if (prev[j]) {
          curr[j] = 1;
          seen = 1;
        } else if (seen && j > 0 && text[j - 1] === '/') {
          curr[j] = 1;
        }
      }
    } else if (tok.kind === 'ST') {
      let run = 0;
      for (let j = 0; j <= n; j++) {
        if (j > 0 && text[j - 1] === '/') run = 0;
        if (prev[j]) run = 1;
        curr[j] = run;
      }
    } else if (tok.kind === 'QM') {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && text[j - 1] !== '/') curr[j] = 1;
      }
    } else {
      const c = tok.ch!;
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && text[j - 1] === c) curr[j] = 1;
      }
    }
    prev = curr;
  }

  // Match full path OR directory prefix (`pattern` matches `pattern/...`)
  if (prev[n]) return true;
  for (let j = 1; j < n; j++) {
    if (prev[j] && text[j] === '/') return true;
  }
  return false;
}

export function isIgnoredPath(relPath: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const normalized = normalizePosix(relPath).replace(/^\/+/, '');
  for (const pat of patterns) {
    const clean = normalizePosix(pat).replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) continue;
    if (!clean.includes('/') && !clean.includes('*') && !clean.includes('?')) {
      if (normalized === clean || normalized.split('/').includes(clean)) return true;
    }
    if (matchGlobLinear(clean, normalized)) return true;
  }
  return false;
}

export function isPythonFile(relPath: string): boolean {
  return normalizePosix(relPath).toLowerCase().endsWith('.py');
}

export function isSupportedCodeFile(relPath: string): boolean {
  const normalized = normalizePosix(relPath);
  if (normalized.endsWith('.d.ts') || normalized.endsWith('.d.mts') || normalized.endsWith('.d.cts')) {
    return false;
  }
  if (normalized.split('/').some((seg) => IGNORED_SEGMENTS.has(seg))) return false;
  return CODE_EXTENSIONS.has(path.extname(normalized));
}

export function isTestFile(relPath: string): boolean {
  const normalized = normalizePosix(relPath);
  if (isPythonFile(normalized)) {
    const base = path.posix.basename(normalized);
    if (PY_NON_TEST_BASENAMES.has(base)) return false;
    return PY_TEST_FILE_PATTERN.test(normalized) || /(^|\/)tests?\/.*\.py$/.test(normalized);
  }
  return JS_TEST_FILE_PATTERN.test(normalized);
}

function splitAndSort(
  byPath: Map<string, FileDiffSpan>,
  mode: DiffMode,
  baseRef?: string,
  ignorePatterns: string[] = [],
): DiffSlice {
  const sourceFiles: FileDiffSpan[] = [];
  const testFiles: FileDiffSpan[] = [];

  for (const relPath of [...byPath.keys()].sort()) {
    if (isIgnoredPath(relPath, ignorePatterns)) continue;
    const span = byPath.get(relPath)!;
    if (span.addedLines.size === 0 && span.removedLines.length === 0) continue;
    if (span.isTest) testFiles.push(span);
    else sourceFiles.push(span);
  }

  return { mode, baseRef, sourceFiles, testFiles };
}

export function parseUnifiedDiff(
  rawDiff: string,
  cwd: string,
  mode: DiffMode,
  baseRef?: string,
  ignorePatterns: string[] = [],
): DiffSlice {
  const byPath = new Map<string, FileDiffSpan>();
  let current: FileDiffSpan | null = null;
  let nextNewLine = 0;

  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      current = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        current = null;
        continue;
      }
      const relPath = normalizePosix(target.startsWith('b/') ? target.slice(2) : target);
      if (!isSupportedCodeFile(relPath)) {
        current = null;
        continue;
      }
      let span = byPath.get(relPath);
      if (!span) {
        span = {
          absPath: path.resolve(cwd, relPath),
          relPath,
          isTest: isTestFile(relPath),
          addedLines: new Set<number>(),
          removedLines: [],
        };
        byPath.set(relPath, span);
      }
      current = span;
      continue;
    }
    if (!current) continue;

    if (line.startsWith('@@ ')) {
      const match = HUNK_HEADER_RE.exec(line);
      if (match) nextNewLine = Number(match[1]);
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (nextNewLine > 0) {
        current.addedLines.add(nextNewLine);
        nextNewLine += 1;
      }
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      current.removedLines.push(line.slice(1));
    }
  }

  return splitAndSort(byPath, mode, baseRef, ignorePatterns);
}

function addFullFileSpan(byPath: Map<string, FileDiffSpan>, cwd: string, relPath: string): void {
  const normalized = normalizePosix(relPath);
  if (!isSupportedCodeFile(normalized)) return;
  const absPath = path.resolve(cwd, normalized);
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return;
  const content = fs.readFileSync(absPath, 'utf8');
  const trimmed = content.endsWith('\n') ? content.slice(0, -1) : content;
  const lineCount = trimmed === '' ? 0 : trimmed.split(/\r?\n/).length;
  const addedLines = new Set<number>();
  for (let i = 1; i <= lineCount; i++) addedLines.add(i);
  byPath.set(normalized, {
    absPath,
    relPath: normalized,
    isTest: isTestFile(normalized),
    addedLines,
    removedLines: [],
  });
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function hasHeadCommit(cwd: string): boolean {
  try {
    runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

export async function sliceGitDiff(options: {
  cwd: string;
  mode: DiffMode;
  baseRef?: string;
  files?: string[];
  ignore?: string[];
}): Promise<DiffSlice> {
  const { cwd, mode, baseRef, files } = options;
  const ignorePatterns = loadIgnorePatterns(cwd, options.ignore);

  if (mode === 'files' && files && files.length > 0) {
    const byPath = new Map<string, FileDiffSpan>();
    for (const file of files) {
      const relPath = path.isAbsolute(file) ? path.relative(cwd, file) : file;
      addFullFileSpan(byPath, cwd, relPath);
    }
    return splitAndSort(byPath, mode, baseRef, ignorePatterns);
  }

  if (mode === 'staged') {
    const rawDiff = runGit(cwd, ['diff', '--cached', '-U0', '--no-color', '--diff-filter=AM']);
    return parseUnifiedDiff(rawDiff, cwd, mode, baseRef, ignorePatterns);
  }

  if (mode === 'range') {
    const ref = (baseRef ?? 'origin/main').trim();
    if (!ref || ref.startsWith('-') || /[\0\r\n]/.test(ref)) {
      throw new Error(`Invalid git base ref "${ref}".`);
    }
    const rawDiff = runGit(cwd, ['diff', '-U0', '--no-color', '--diff-filter=AM', `${ref}...HEAD`, '--']);
    return parseUnifiedDiff(rawDiff, cwd, mode, ref, ignorePatterns);
  }

  const rawDiff = hasHeadCommit(cwd)
    ? runGit(cwd, ['diff', 'HEAD', '-U0', '--no-color', '--diff-filter=AM'])
    : runGit(cwd, ['diff', '--cached', '-U0', '--no-color', '--diff-filter=AM']);

  const parsed = parseUnifiedDiff(rawDiff, cwd, mode, baseRef, ignorePatterns);
  const byPath = new Map<string, FileDiffSpan>();
  for (const s of [...parsed.sourceFiles, ...parsed.testFiles]) {
    byPath.set(s.relPath, s);
  }

  const untracked = runGit(cwd, ['ls-files', '--others', '--exclude-standard'])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const relPath of untracked) {
    const norm = normalizePosix(relPath);
    if (!byPath.has(norm) && !isIgnoredPath(norm, ignorePatterns)) {
      addFullFileSpan(byPath, cwd, norm);
    }
  }

  return splitAndSort(byPath, mode, baseRef, ignorePatterns);
}
