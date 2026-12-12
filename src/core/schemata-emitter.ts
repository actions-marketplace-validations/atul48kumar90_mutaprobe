import fs from 'node:fs';
import path from 'node:path';
import MagicString from 'magic-string';
import type { MutantSite, SchemataFileResult, SchemataPlan } from './types.js';

const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);

function isTypeScriptPath(filePath: string): boolean {
  return TS_EXTS.has(path.extname(filePath).toLowerCase());
}

interface SpanGroup {
  start: number;
  end: number;
  kind: 'expr' | 'stmt';
  mutants: MutantSite[];
}

export function emitSchemataForFile(
  absPath: string,
  relPath: string,
  content: string,
  mutants: MutantSite[],
): SchemataFileResult {
  const s = new MagicString(content);
  const isTs = isTypeScriptPath(absPath);
  const gRef = isTs ? '(globalThis as any)' : 'globalThis';

  // Group mutants sharing identical (start, end, kind)
  const groupMap = new Map<string, SpanGroup>();
  for (const m of mutants) {
    const key = `${m.kind}:${m.start}:${m.end}`;
    let group = groupMap.get(key);
    if (!group) {
      group = { start: m.start, end: m.end, kind: m.kind, mutants: [] };
      groupMap.set(key, group);
    }
    group.mutants.push(m);
  }

  // Sort outermost-first (longest span first) so appendLeft / prependRight nest cleanly!
  const groups = [...groupMap.values()].sort((a, b) => {
    const lenDiff = (b.end - b.start) - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    if (a.start !== b.start) return a.start - b.start;
    // Statements wrap expressions at identical spans
    return a.kind === 'stmt' ? -1 : 1;
  });

  for (const group of groups) {
    const hitCalls = group.mutants.map((m) => `__MP_H__(${m.id})`).join(',');

    if (group.kind === 'stmt') {
      // Statement mutants drop/skip the statement when active
      const checks = group.mutants.map((m) => `${gRef}.__MP_M__!==${m.id}`).join('&&');
      s.appendLeft(group.start, `if((${hitCalls},${checks})){`);
      s.prependRight(group.end, `}`);
    } else {
      // Expression mutants chain ternary branches before falling back to original expression
      const branches = group.mutants
        .map((m) => `${gRef}.__MP_M__===${m.id}?(${m.mutatedText}):`)
        .join('');
      s.appendLeft(group.start, `((${hitCalls}),${branches}(`);
      s.prependRight(group.end, `))`);
    }
  }

  // Append hoisted helper at EOF so original line numbers 1..N stay untouched
  const helper = isTs
    ? `\nfunction __MP_H__(i: number){if((globalThis as any).__MP_M__===0)(globalThis as any).__MP_HIT__?.(i);}\n`
    : `\nfunction __MP_H__(i){if(globalThis.__MP_M__===0)globalThis.__MP_HIT__?.(i);}\n`;
  s.append(helper);

  const map = s.generateMap({
    source: relPath,
    file: relPath,
    includeContent: true,
    hires: true,
  });

  return {
    absPath,
    relPath,
    code: s.toString(),
    map: map.toString(),
    mutantIds: mutants.map((m) => m.id),
  };
}

export async function buildSchemataPlan(mutants: MutantSite[]): Promise<SchemataPlan> {
  const byAbs = new Map<string, MutantSite[]>();
  for (const m of mutants) {
    const list = byAbs.get(m.absPath) ?? [];
    list.push(m);
    byAbs.set(m.absPath, list);
  }

  const filesByAbsPath = new Map<string, SchemataFileResult>();
  for (const [absPath, fileMutants] of byAbs.entries()) {
    const content = fs.readFileSync(absPath, 'utf8');
    const relPath = fileMutants[0].relPath;
    filesByAbsPath.set(absPath, emitSchemataForFile(absPath, relPath, content, fileMutants));
  }

  return { mutants, filesByAbsPath };
}
