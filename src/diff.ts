import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DiffMode, DiffSlice, FileDiffSpan } from './types.js';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORED_SEGMENTS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git']);
const TEST_FILE_PATTERN =
  /(^|\/)(__tests__|tests?)\/.*\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$|\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

export function normalizePosix(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isSupportedCodeFile(relPath: string): boolean {
  const normalized = normalizePosix(relPath);
  if (normalized.endsWith('.d.ts') || normalized.endsWith('.d.mts') || normalized.endsWith('.d.cts')) {
    return false;
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => IGNORED_SEGMENTS.has(seg))) {
    return false;
  }
  return CODE_EXTENSIONS.has(path.extname(normalized));
}

export function isTestFile(relPath: string): boolean {
  return TEST_FILE_PATTERN.test(normalizePosix(relPath));
}

export function parseUnifiedDiff(
  rawDiff: string,
  cwd: string,
  mode: DiffMode,
  baseRef?: string,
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

  return splitAndSort(byPath, mode, baseRef);
}

function splitAndSort(
  byPath: Map<string, FileDiffSpan>,
  mode: DiffMode,
  baseRef?: string,
): DiffSlice {
  const sourceFiles: FileDiffSpan[] = [];
  const testFiles: FileDiffSpan[] = [];

  for (const relPath of [...byPath.keys()].sort()) {
    const span = byPath.get(relPath)!;
    if (span.addedLines.size === 0 && span.removedLines.length === 0) continue;
    if (span.isTest) testFiles.push(span);
    else sourceFiles.push(span);
  }

  return { mode, baseRef, sourceFiles, testFiles };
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
}): Promise<DiffSlice> {
  const { cwd, mode, baseRef, files } = options;

  if (mode === 'files' && files && files.length > 0) {
    const byPath = new Map<string, FileDiffSpan>();
    for (const file of files) {
      const relPath = path.isAbsolute(file) ? path.relative(cwd, file) : file;
      addFullFileSpan(byPath, cwd, relPath);
    }
    return splitAndSort(byPath, mode, baseRef);
  }

  let rawDiff = '';
  if (mode === 'staged') {
    rawDiff = runGit(cwd, ['diff', '--cached', '-U0', '--no-color', '--diff-filter=AM']);
    return parseUnifiedDiff(rawDiff, cwd, mode, baseRef);
  }

  if (mode === 'range') {
    const ref = (baseRef ?? 'origin/main').trim();
    if (!ref || ref.startsWith('-') || /[\0\r\n]/.test(ref)) {
      throw new Error(`Invalid git base ref "${ref}".`);
    }
    rawDiff = runGit(cwd, ['diff', '-U0', '--no-color', '--diff-filter=AM', `${ref}...HEAD`, '--']);
    return parseUnifiedDiff(rawDiff, cwd, mode, ref);
  }

  if (hasHeadCommit(cwd)) {
    rawDiff = runGit(cwd, ['diff', 'HEAD', '-U0', '--no-color', '--diff-filter=AM']);
  } else {
    rawDiff = runGit(cwd, ['diff', '--cached', '-U0', '--no-color', '--diff-filter=AM']);
  }

  const parsed = parseUnifiedDiff(rawDiff, cwd, mode, baseRef);
  const byPath = new Map<string, FileDiffSpan>();
  for (const s of [...parsed.sourceFiles, ...parsed.testFiles]) {
    byPath.set(s.relPath, s);
  }

  const untracked = runGit(cwd, ['ls-files', '--others', '--exclude-standard'])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const relPath of untracked) {
    if (!byPath.has(normalizePosix(relPath))) {
      addFullFileSpan(byPath, cwd, relPath);
    }
  }

  return splitAndSort(byPath, mode, baseRef);
}
