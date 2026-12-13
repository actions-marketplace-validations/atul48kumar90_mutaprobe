import type { TestRef } from './types.js';

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A name shared by every covering ref, and not the file path itself. */
export function sharedTestName(covering: TestRef[]): string | undefined {
  if (covering.length === 0) return undefined;
  const name = covering[0].name;
  if (!name || /[\r\n]/.test(name)) return undefined;
  if (covering.some((ref) => ref.name !== name)) return undefined;
  if (covering.every((ref) => ref.file === name)) return undefined;
  return name;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

export function jestFailedFile(text: string, files: string[]): string | null {
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    const match = /^\s*FAIL\s+(.+)$/.exec(line);
    if (!match) continue;
    const clean = match[1]
      .replace(/\s+\(\d+(?:\.\d+)?\s*m?s\)\s*$/i, '')
      .replace(/\\/g, '/')
      .trim();
    const hit = files.find(
      (file) => clean === file || clean.endsWith(`/${file}`) || clean.endsWith(` ${file}`) || file.endsWith(`/${clean}`),
    );
    if (hit) return hit;
  }
  return null;
}

function parsePytestNodeId(trimmedLine: string): string | null {
  if (!trimmedLine.startsWith('FAILED ')) return null;
  const rest = trimmedLine.slice(7).trimStart();
  let depth = 0;
  let end = rest.length;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      if (depth > 0) depth -= 1;
    } else if (depth === 0 && (rest.startsWith(' - ', i) || /\s/.test(ch))) {
      end = i;
      break;
    }
  }
  const nodeId = rest.slice(0, end).trim();
  return nodeId.includes('::') ? nodeId : null;
}

export function parseKillerName(runner: 'node' | 'bun' | 'jest' | 'python', text: string): string | null {
  const lines = stripAnsi(text).split(/\r?\n/);
  if (runner === 'python') {
    for (const line of lines) {
      const nodeId = parsePytestNodeId(line.trim());
      if (nodeId) return nodeId;
    }
    return null;
  }
  if (runner === 'jest') {
    for (const line of lines) {
      const mark = /^\s*[●•]\s+(.+?)\s*$/.exec(line);
      if (mark) {
        const title = mark[1].trim();
        if (title !== 'Console') return title;
      }
    }
    return null;
  }
  if (runner === 'bun') {
    for (const line of lines) {
      const fail = /\(fail\)\s+(.+?)\s*$/.exec(line);
      if (fail) return fail[1].replace(/\s+\[\d+(?:\.\d+)?(?:s|ms|us|µs)\]$/, '').trim();
    }
    return null;
  }
  for (const line of lines) {
    const trimmed = line.trim();
    const spec = /^(?:✖|×)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?$/.exec(trimmed);
    if (spec) {
      const title = spec[1].trim();
      if (title !== 'failing tests:') return title;
    }
    const tap = /^not ok \d+ - (.+)$/.exec(trimmed);
    if (tap) return tap[1].trim();
  }
  return null;
}
