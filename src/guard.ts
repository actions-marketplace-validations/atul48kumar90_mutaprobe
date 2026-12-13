import type { MutantOutcome, MutantSite, MutantStatus } from './types.js';

const LOST = new Set<MutantStatus>(['SURVIVED', 'NO_COVERAGE', 'FLAKY_KILL', 'INCONCLUSIVE']);

export function sourceHash(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  return hash.toString(16);
}

export function mutantFingerprint(site: Pick<MutantSite, 'relPath' | 'line' | 'column' | 'operatorId' | 'originalText'>): string {
  const body = `${site.relPath}:${site.line}:${site.column}:${site.operatorId}`;
  return site.originalText ? `${body}#${sourceHash(site.originalText)}` : body;
}

export function killedFingerprints(outcomes: MutantOutcome[]): string[] {
  const set = new Set<string>();
  for (const outcome of outcomes) {
    if (outcome.status === 'KILLED' || outcome.status === 'KILLED_TIMEOUT') {
      set.add(mutantFingerprint(outcome.mutant));
    }
  }
  return [...set].sort();
}

export function parseFingerprint(fp: string): { file: string; line: number; column: number; operator: string; hash?: string } | null {
  const lastColon = fp.lastIndexOf(':');
  const rawHashIdx = fp.lastIndexOf('#');
  const hashIdx = rawHashIdx > lastColon ? rawHashIdx : -1;
  const body = hashIdx >= 0 ? fp.slice(0, hashIdx) : fp;
  const hash = hashIdx >= 0 ? fp.slice(hashIdx + 1) : undefined;
  if (hash !== undefined && (hash.length === 0 || !/^[0-9a-f]+$/.test(hash))) return null;
  const opColon = body.lastIndexOf(':');
  if (opColon <= 0) return null;
  const operator = body.slice(opColon + 1);
  if (!/^[A-Z0-9_]+$/.test(operator)) return null;
  const colColon = body.lastIndexOf(':', opColon - 1);
  if (colColon <= 0) return null;
  const columnStr = body.slice(colColon + 1, opColon);
  if (!/^\d+$/.test(columnStr)) return null;
  const lineColon = body.lastIndexOf(':', colColon - 1);
  if (lineColon <= 0) return null;
  const lineStr = body.slice(lineColon + 1, colColon);
  if (!/^\d+$/.test(lineStr)) return null;
  const file = body.slice(0, lineColon);
  if (!file) return null;
  return { file, line: Number(lineStr), column: Number(columnStr), operator, ...(hash ? { hash } : {}) };
}

function lcsPairs(left: string[], right: string[]): Array<[number, number]> {
  const n = left.length;
  const m = right.length;
  const scores: number[][] = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      scores[i][j] = left[i] === right[j] ? scores[i + 1][j + 1] + 1 : Math.max(scores[i + 1][j], scores[i][j + 1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (left[i] === right[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (scores[i + 1][j] >= scores[i][j + 1]) i += 1;
    else j += 1;
  }
  return pairs;
}

export function pairFingerprintStatus(previous: string[], outcomes: MutantOutcome[]): Map<string, MutantStatus | 'missing'> {
  type ParsedEntry = { fp: string; line: number; hash?: string; column: number; operator: string };
  const byFile = new Map<string, { fps: ParsedEntry[]; now: MutantOutcome[] }>();
  for (const fp of previous) {
    const parts = parseFingerprint(fp);
    if (!parts) continue;
    const group = byFile.get(parts.file) ?? { fps: [], now: [] };
    group.fps.push({ fp, line: parts.line, hash: parts.hash, column: parts.column, operator: parts.operator });
    byFile.set(parts.file, group);
  }
  for (const outcome of outcomes) {
    const group = byFile.get(outcome.mutant.relPath);
    if (group) group.now.push(outcome);
  }
  const paired = new Map<string, MutantStatus | 'missing'>();
  for (const group of byFile.values()) {
    const fps = group.fps.sort((a, b) => a.line - b.line || a.column - b.column || a.operator.localeCompare(b.operator));
    const now = group.now.sort(
      (a, b) => a.mutant.line - b.mutant.line || a.mutant.column - b.mutant.column || a.mutant.operatorId.localeCompare(b.mutant.operatorId),
    );
    const matchedFp = new Set<number>();
    const usedNow = new Set<number>();

    const runLcsPass = (
      fpFilter: (item: ParsedEntry) => boolean,
      leftKey: (item: ParsedEntry) => string,
      rightKey: (outcome: MutantOutcome) => string,
    ): void => {
      const remFps = fps.map((item, idx) => ({ item, idx })).filter((x) => !matchedFp.has(x.idx) && fpFilter(x.item));
      const remNow = now.map((o, idx) => ({ o, idx })).filter((x) => !usedNow.has(x.idx));
      if (remFps.length === 0 || remNow.length === 0) return;
      const pairs = lcsPairs(
        remFps.map((x) => leftKey(x.item)),
        remNow.map((x) => rightKey(x.o)),
      );
      for (const [li, ri] of pairs) {
        matchedFp.add(remFps[li].idx);
        usedNow.add(remNow[ri].idx);
        paired.set(remFps[li].item.fp, remNow[ri].o.status);
      }
    };

    // Pass 1: exact (line, column, operator, optional hash) before line-shift fallback
    runLcsPass(
      (item) => Boolean(item.hash),
      (item) => `${item.line}:${item.column}:${item.operator}:${item.hash}`,
      (o) => `${o.mutant.line}:${o.mutant.column}:${o.mutant.operatorId}:${sourceHash(o.mutant.originalText)}`,
    );
    runLcsPass(
      (item) => !item.hash,
      (item) => `${item.line}:${item.column}:${item.operator}`,
      (o) => `${o.mutant.line}:${o.mutant.column}:${o.mutant.operatorId}`,
    );

    // Pass 2: shifted line, preserved (operator, column, hash)
    runLcsPass(
      (item) => Boolean(item.hash),
      (item) => `${item.operator}:${item.column}:${item.hash}`,
      (o) => `${o.mutant.operatorId}:${o.mutant.column}:${sourceHash(o.mutant.originalText)}`,
    );

    // Pass 3: shifted line & column, preserved (operator, hash)
    runLcsPass(
      (item) => Boolean(item.hash),
      (item) => `${item.operator}:${item.hash}`,
      (o) => `${o.mutant.operatorId}:${sourceHash(o.mutant.originalText)}`,
    );

    for (let index = 0; index < fps.length; index++) {
      if (!matchedFp.has(index)) paired.set(fps[index].fp, 'missing');
    }
  }
  return paired;
}

export function matchShiftedSites(
  entries: Array<{ line: number; column: number; operator: string; hash?: string }>,
  sites: MutantSite[],
): number[] {
  const sortedEntries = entries.map((e, origIdx) => ({ ...e, origIdx })).sort(
    (a, b) => a.line - b.line || a.column - b.column || a.operator.localeCompare(b.operator),
  );
  const sortedSites = [...sites].sort(
    (a, b) => a.line - b.line || a.column - b.column || a.operatorId.localeCompare(b.operatorId),
  );
  const matchedLine = new Array<number>(entries.length);
  const matchedEntry = new Set<number>();
  const usedSite = new Set<number>();

  for (let i = 0; i < sortedEntries.length; i++) {
    const e = sortedEntries[i];
    const sIdx = sortedSites.findIndex(
      (s, j) =>
        !usedSite.has(j) &&
        s.line === e.line &&
        s.column === e.column &&
        s.operatorId === e.operator &&
        (!e.hash || sourceHash(s.originalText) === e.hash),
    );
    if (sIdx >= 0) {
      matchedLine[e.origIdx] = sortedSites[sIdx].line;
      matchedEntry.add(i);
      usedSite.add(sIdx);
    }
  }

  const remEntries = sortedEntries.map((e, i) => ({ e, i })).filter((x) => !matchedEntry.has(x.i) && Boolean(x.e.hash));
  const remSites = sortedSites.map((s, j) => ({ s, j })).filter((x) => !usedSite.has(x.j));
  const lcsCol = lcsPairs(
    remEntries.map((x) => `${x.e.operator}:${x.e.column}:${x.e.hash}`),
    remSites.map((x) => `${x.s.operatorId}:${x.s.column}:${sourceHash(x.s.originalText)}`),
  );
  for (const [ri, rj] of lcsCol) {
    const entryIdx = remEntries[ri].i;
    const siteIdx = remSites[rj].j;
    matchedLine[sortedEntries[entryIdx].origIdx] = sortedSites[siteIdx].line;
    matchedEntry.add(entryIdx);
    usedSite.add(siteIdx);
  }

  const remEntries2 = sortedEntries.map((e, i) => ({ e, i })).filter((x) => !matchedEntry.has(x.i) && Boolean(x.e.hash));
  const remSites2 = sortedSites.map((s, j) => ({ s, j })).filter((x) => !usedSite.has(x.j));
  const lcsOp = lcsPairs(
    remEntries2.map((x) => `${x.e.operator}:${x.e.hash}`),
    remSites2.map((x) => `${x.s.operatorId}:${sourceHash(x.s.originalText)}`),
  );
  for (const [ri, rj] of lcsOp) {
    const entryIdx = remEntries2[ri].i;
    const siteIdx = remSites2[rj].j;
    matchedLine[sortedEntries[entryIdx].origIdx] = sortedSites[siteIdx].line;
    matchedEntry.add(entryIdx);
    usedSite.add(siteIdx);
  }

  for (let i = 0; i < sortedEntries.length; i++) {
    if (!matchedEntry.has(i)) matchedLine[sortedEntries[i].origIdx] = sortedEntries[i].line;
  }
  return matchedLine;
}

export function lostFromPaired(previous: string[], paired: Map<string, MutantStatus | 'missing'>): string[] {
  return previous.filter((fp) => {
    const status = paired.get(fp);
    return status !== undefined && status !== 'missing' && LOST.has(status);
  });
}

export function lostFingerprints(previous: string[], outcomes: MutantOutcome[]): string[] {
  return lostFromPaired(previous, pairFingerprintStatus(previous, outcomes));
}

export function fingerprintExecuted(fp: string, previous: string[], outcomes: MutantOutcome[]): boolean {
  const status = pairFingerprintStatus(previous, outcomes).get(fp);
  return status !== undefined && status !== 'missing';
}
