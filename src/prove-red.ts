import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isTestFile, normalizePosix, stepUnifiedHunks } from './diff.js';
import { resolveContainedEntry, resolveContainedPath, spawnWithTimeout, writeFileNoFollow } from './exec.js';
import { ownedTests, testSpans, type TestSpan } from './facts.js';
import { hasPytest, resolvePythonBin } from './python.js';
import { detectRunner } from './runners.js';
import type { ProveRedCase, ProveRedReport } from './types.js';

export type ProveRunner = 'node' | 'vitest' | 'bun' | 'jest' | 'pytest';

const LOAD_NAMES = new Set(['SyntaxError', 'ModuleNotFoundError', 'ImportError', 'IndentationError', 'ResolveMessage', 'ResolveError']);
const LOAD_CODES = new Set(['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND']);
const LOAD_TEXT_RE = /\b(SyntaxError|ModuleNotFoundError|ImportError|IndentationError|ResolveMessage|ResolveError|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b|Cannot find module|Failed to resolve import|Failed to load url|\berror TS\d+\b/;
const ASSERTION_TEXT_RE =
  /^\s*(?:[A-Za-z_]*AssertionError|JestAssertionError|AssertionFailedError)\b|\bFailed:\s*DID NOT RAISE\b|\bexpect\([^)\n]*\)\.|^\s*E\s+(?:AssertionError\b|assert\s)/m;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 8 * 1024 * 1024,
  });
}

function validRef(ref: string): boolean {
  return Boolean(ref) && !ref.startsWith('-') && !/[\0\r\n]/.test(ref);
}

export type FailureKind = 'assertion' | 'load' | 'unknown';

export function failureKind(input: { name?: string; code?: string }): FailureKind {
  if ((input.code && LOAD_CODES.has(input.code)) || (input.name && LOAD_NAMES.has(input.name))) return 'load';
  if (input.name || input.code) return 'assertion';
  return 'unknown';
}

function resolveFailureKind(input: { name?: string; code?: string; text?: string }): FailureKind {
  const explicit = failureKind(input);
  if (explicit === 'load') return 'load';
  if (
    input.code === 'ERR_ASSERTION' ||
    input.name === 'AssertionError' ||
    input.name === 'JestAssertionError' ||
    input.name === 'AssertionFailedError'
  ) {
    return 'assertion';
  }
  if (input.text && ASSERTION_TEXT_RE.test(input.text)) return 'assertion';
  if (input.text && LOAD_TEXT_RE.test(input.text)) return 'load';
  return explicit;
}

export function classifyProveCase(input: {
  testFile: string;
  testName: string;
  headCode: number | null;
  revertedCode: number | null;
  revertedText: string;
  revertedKind?: FailureKind;
  revertedTimedOut?: boolean;
}): ProveRedCase {
  const head = input.headCode === null ? 'missing' : input.headCode === 0 ? 'pass' : 'fail';
  if (input.revertedTimedOut) {
    return {
      testFile: input.testFile,
      testName: input.testName,
      head,
      reverted: 'missing',
      verdict: head === 'fail' ? 'broken' : 'not-run',
    };
  }
  let reverted: ProveRedCase['reverted'] = 'missing';
  if (input.revertedCode !== null) {
    if (input.revertedCode === 0) reverted = 'pass';
    else if (input.revertedKind === 'load') reverted = 'build';
    else if (input.revertedKind === 'assertion') reverted = 'fail';
    else if (input.revertedKind === 'unknown') reverted = 'missing';
    else {
      const textKind = resolveFailureKind({ text: input.revertedText });
      if (textKind === 'assertion') reverted = 'fail';
      else if (textKind === 'load') reverted = 'build';
      else reverted = 'missing';
    }
  }
  let verdict: ProveRedCase['verdict'] = 'not-run';
  if (head === 'fail') verdict = 'broken';
  else if (head === 'pass' && reverted === 'pass') verdict = 'not-differential';
  else if (head === 'pass' && reverted === 'build') verdict = 'build-only';
  else if (head === 'pass' && reverted === 'fail') verdict = 'catches';
  return { testFile: input.testFile, testName: input.testName, head, reverted, verdict };
}

function summarize(cases: ProveRedCase[], error?: string): ProveRedReport {
  const catches = cases.filter((c) => c.verdict === 'catches').length;
  const notDifferential = cases.filter((c) => c.verdict === 'not-differential').length;
  const buildOnly = cases.filter((c) => c.verdict === 'build-only').length;
  const bad = cases.some(
    (c) => c.verdict === 'not-differential' || c.verdict === 'broken' || c.verdict === 'build-only' || c.verdict === 'not-run',
  );
  const ok = !error && !bad && (cases.length === 0 || catches > 0);
  return { ok, cases, catches, notDifferential, buildOnly, ...(error ? { error } : {}) };
}

export function diffLineSets(diffText: string): { added: Set<number>; removed: Set<number> } {
  const added = new Set<number>();
  const removed = new Set<number>();
  stepUnifiedHunks(diffText, {
    onAddedLine(newLine) {
      if (newLine > 0) added.add(newLine);
    },
    onRemovedLine(oldLine) {
      if (oldLine > 0) removed.add(oldLine);
    },
  });
  return { added, removed };
}

function pythonSpans(content: string, pyBin = 'python3'): TestSpan[] {
  const script = `import ast, json, sys
src = sys.stdin.read()
try:
    tree = ast.parse(src)
except SyntaxError:
    print("[]")
    raise SystemExit
out = []
for node in ast.walk(tree):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test_"):
        dec_lines = [getattr(dec, "lineno", node.lineno) for dec in node.decorator_list]
        table_starts = []
        table_ends = []
        for dec in node.decorator_list:
            name = dec.func if isinstance(dec, ast.Call) else dec
            parts = []
            while isinstance(name, ast.Attribute):
                parts.append(name.attr)
                name = name.value
            if "parametrize" in parts:
                table_starts.append(dec.lineno)
                table_ends.append(getattr(dec, "end_lineno", dec.lineno))
        item = {"name": node.name, "start": min([node.lineno, *dec_lines]), "end": getattr(node, "end_lineno", node.lineno)}
        if table_starts:
            item["tableStart"] = min(table_starts)
            item["tableEnd"] = max(table_ends)
        out.append(item)
print(json.dumps(out))
`;
  try {
    const out = execFileSync(pyBin, ['-I', '-c', script], { input: content, encoding: 'utf8' });
    const parsed = JSON.parse(out) as TestSpan[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function spansFor(content: string, python: boolean, fileName = 't.ts', pyBin = 'python3'): TestSpan[] {
  return python ? pythonSpans(content, pyBin) : testSpans(content, fileName);
}

export function titlesOwningAddedLines(
  content: string,
  added: Set<number>,
  python: boolean,
  fileName = 't.ts',
  pyBin = 'python3',
): string[] {
  return ownedTests(spansFor(content, python, fileName, pyBin), added).map((item) => item.name);
}

export function testsOwningLines(
  content: string,
  lines: Set<number>,
  python: boolean,
  fileName = 't.ts',
  pyBin = 'python3',
): Array<{ name: string; table: boolean }> {
  return ownedTests(spansFor(content, python, fileName, pyBin), lines);
}

function proveFileArg(rel: string): string | null {
  const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm.startsWith('/') || norm.split('/').some((seg) => !seg || seg === '..' || seg.startsWith('-'))) {
    return null;
  }
  return `./${norm}`;
}

export async function detectProveRunner(cwd: string): Promise<ProveRunner> {
  const detected = await detectRunner(cwd);
  if (detected === 'python') return 'pytest';
  if (detected === 'vitest' || detected === 'jest' || detected === 'bun' || detected === 'node') return detected;
  return 'node';
}

type TestPoint = { name: string; title?: string; passed: boolean; skipped?: boolean; kind?: FailureKind };
type FileRun = { points: TestPoint[]; loadError: boolean; timedOut: boolean; text: string };

function summarizeSubtestFailure(children: TestPoint[]): FailureKind {
  const failing = children.filter((point) => !point.passed && !point.skipped);
  if (failing.length === 0) return 'unknown';
  if (failing.every((point) => point.kind === 'load')) return 'load';
  if (failing.some((point) => point.kind === 'assertion')) return 'assertion';
  return 'unknown';
}

type NodeReporterEvent = {
  type?: string;
  name?: string;
  nesting?: number;
  skip?: boolean;
  todo?: boolean;
  failureType?: string;
  code?: string;
  errName?: string;
  causeName?: string;
  causeCode?: string;
  causeMsg?: string;
};

function parseNodeReport(raw: string): { points: TestPoint[]; stderr: string } {
  let data: { events?: NodeReporterEvent[]; stderr?: string };
  try {
    data = JSON.parse(raw) as typeof data;
  } catch {
    return { points: [], stderr: '' };
  }
  let stderr = typeof data.stderr === 'string' ? data.stderr : '';
  const extraDiag: string[] = [];
  const points: TestPoint[] = [];
  const openPoints: Array<{ nesting: number; point: TestPoint }> = [];
  for (const ev of Array.isArray(data.events) ? data.events : []) {
    const nesting = typeof ev.nesting === 'number' ? ev.nesting : 0;
    const children: TestPoint[] = [];
    while (openPoints.length > 0 && openPoints[openPoints.length - 1].nesting > nesting) {
      children.push(openPoints.pop()!.point);
    }
    const name = typeof ev.name === 'string' ? ev.name.trim() : '';
    if (!name) continue;
    const skipped = Boolean(ev.skip || ev.todo);
    const passed = ev.type === 'test:pass' && !skipped;
    let kind: FailureKind | undefined;
    if (ev.type === 'test:fail' && !skipped) {
      if (ev.causeMsg) {
        const label = ev.causeName ?? ev.errName ?? 'Error';
        const codeTag = ev.causeCode ?? ev.code ? ` [${ev.causeCode ?? ev.code}]` : '';
        extraDiag.push(`${label}${codeTag}: ${ev.causeMsg}`);
      }
      if (ev.failureType === 'subtestsFailed') {
        kind = summarizeSubtestFailure(children);
      } else {
        const text =
          ev.causeName || ev.causeCode ? ev.causeMsg : [ev.causeMsg, stderr].filter(Boolean).join('\n');
        const resolved = resolveFailureKind({
          name: ev.causeName ?? ev.errName,
          code: ev.causeCode ?? ev.code,
          text,
        });
        kind = resolved !== 'unknown' ? resolved : ev.failureType === 'testCodeFailure' ? 'assertion' : 'unknown';
      }
    }
    const point: TestPoint = {
      name,
      passed,
      ...(skipped ? { skipped: true } : {}),
      ...(kind ? { kind } : {}),
    };
    points.push(point);
    openPoints.push({ nesting, point });
  }
  if (extraDiag.length > 0) {
    stderr = [stderr, ...extraDiag].filter(Boolean).join('\n');
  }
  return { points, stderr };
}

function nodeReporterHref(auxDir: string): string {
  const file = path.join(auxDir, 'mutaprobe-node-reporter.mjs');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(
      file,
      `import fs from 'node:fs';
export default async function* reporter(source) {
  const events = [];
  let stderr = '';
  try {
    for await (const ev of source) {
      if (ev.type === 'test:stderr' && typeof ev.data?.message === 'string') {
        stderr += ev.data.message;
      } else if (ev.type === 'test:pass' || ev.type === 'test:fail') {
        const err = ev.data?.details?.error;
        const cause = err?.cause;
        events.push({
          type: ev.type,
          name: ev.data?.name || '',
          nesting: typeof ev.data?.nesting === 'number' ? ev.data.nesting : 0,
          skip: Boolean(ev.data?.skip),
          todo: Boolean(ev.data?.todo),
          failureType: err?.failureType,
          code: err?.code,
          errName: err?.name,
          causeName: cause?.name,
          causeCode: cause?.code,
          causeMsg: cause?.message ?? err?.message,
        });
      }
    }
  } finally {
    if (process.env.MP_PROVE_REPORT) {
      fs.writeFileSync(process.env.MP_PROVE_REPORT, JSON.stringify({ events, stderr }));
    }
  }
}
`,
    );
  }
  return pathToFileURL(file).href;
}

function parseJestJson(raw: string): TestPoint[] {
  let data: {
    testResults?: Array<{
      assertionResults?: Array<{
        fullName?: string;
        title?: string;
        status?: string;
        errorName?: string;
        errorCode?: string;
        failureMessages?: string[];
      }>;
    }>;
  };
  try {
    data = JSON.parse(raw) as typeof data;
  } catch {
    return [];
  }
  const points: TestPoint[] = [];
  for (const file of data.testResults ?? []) {
    for (const test of file.assertionResults ?? []) {
      const title = test.title || '';
      const name = test.fullName || title;
      if (!name) continue;
      const skipped = test.status === 'pending' || test.status === 'skipped' || test.status === 'todo';
      if (skipped) {
        points.push({ name, ...(title ? { title } : {}), passed: false, skipped: true });
        continue;
      }
      const passed = test.status === 'passed';
      let kind: FailureKind | undefined;
      if (!passed) {
        const msg = Array.isArray(test.failureMessages) ? test.failureMessages.join('\n') : '';
        const resolved = resolveFailureKind({ name: test.errorName, code: test.errorCode, text: msg });
        kind = resolved === 'unknown' ? 'assertion' : resolved;
      }
      points.push({ name, ...(title ? { title } : {}), passed, ...(kind ? { kind } : {}) });
    }
  }
  return points;
}

function decodeXml(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (m, dec) => {
      const cp = Number(dec);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&amp;/g, '&');
}

function parseJunit(xml: string): TestPoint[] {
  const points: TestPoint[] = [];
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    const rawName = /\bname="([^"]*)"/.exec(match[1])?.[1];
    if (!rawName) continue;
    const name = decodeXml(rawName);
    const body = match[2] ?? '';
    if (/<skipped\b/.test(body)) {
      points.push({ name, passed: false, skipped: true });
      continue;
    }
    const failed = /<(failure|error)\b/.test(body);
    const rawType = /<(?:failure|error)\b[^>]*\btype="([^"]*)"/.exec(body)?.[1];
    const type = rawType ? decodeXml(rawType) : undefined;
    let kind: FailureKind | undefined;
    if (failed) {
      const resolved = resolveFailureKind({ name: type?.split('.').pop(), text: decodeXml(body) });
      kind = resolved === 'unknown' ? 'assertion' : resolved;
    }
    points.push({ name, passed: !failed, ...(kind ? { kind } : {}) });
  }
  return points;
}

function pointsNamed(points: TestPoint[], title: string): TestPoint[] {
  return points.filter(
    (point) =>
      point.title === title ||
      point.name === title ||
      point.name.endsWith(` › ${title}`) ||
      point.name.endsWith(` > ${title}`) ||
      point.name.startsWith(`${title}[`),
  );
}

function verdictForPoints(file: string, title: string, head: FileRun, reverted: FileRun, points: { head: TestPoint[]; reverted: TestPoint[] }): ProveRedCase {
  if (head.timedOut || head.loadError || points.head.some((point) => !point.passed && !point.skipped)) {
    return { testFile: file, testName: title, head: 'fail', reverted: 'missing', verdict: 'broken' };
  }
  const activeHead = points.head.filter((point) => !point.skipped);
  if (activeHead.length === 0) {
    return { testFile: file, testName: title, head: 'missing', reverted: 'missing', verdict: 'not-run' };
  }
  if (reverted.loadError) {
    return { testFile: file, testName: title, head: 'pass', reverted: 'build', verdict: 'build-only' };
  }
  const activeReverted = points.reverted.filter((point) => !point.skipped);
  if (reverted.timedOut || activeReverted.length === 0) {
    return { testFile: file, testName: title, head: 'pass', reverted: 'missing', verdict: 'not-run' };
  }
  const flips = activeReverted.filter((point) => !point.passed && activeHead.some((item) => item.name === point.name && item.passed));
  if (flips.length === 0) {
    return {
      testFile: file,
      testName: title,
      head: 'pass',
      reverted: activeReverted.some((point) => !point.passed) ? 'fail' : 'pass',
      verdict: 'not-differential',
    };
  }
  if (flips.some((point) => (point.kind ?? 'unknown') === 'unknown')) {
    return { testFile: file, testName: title, head: 'pass', reverted: 'missing', verdict: 'not-run' };
  }
  if (flips.every((point) => point.kind === 'load')) {
    return { testFile: file, testName: title, head: 'pass', reverted: 'build', verdict: 'build-only' };
  }
  return { testFile: file, testName: title, head: 'pass', reverted: 'fail', verdict: 'catches' };
}

export function judgeScopedTests(input: {
  file: string;
  titles: string[];
  tables?: string[];
  head: FileRun;
  reverted: FileRun;
}): ProveRedCase[] {
  const tableBroken = input.head.timedOut || input.head.loadError;
  const tableCases: ProveRedCase[] = (input.tables ?? []).map((table) => ({
    testFile: input.file,
    testName: table,
    head: tableBroken ? ('fail' as const) : ('missing' as const),
    reverted: 'missing' as const,
    verdict: tableBroken ? ('broken' as const) : ('not-run' as const),
  }));
  if (tableCases.length > 0 && input.titles.length === 0) return tableCases;
  if (input.titles.length === 0) {
    return [verdictForPoints(input.file, input.file, input.head, input.reverted, { head: input.head.points, reverted: input.reverted.points })];
  }
  return [
    ...tableCases,
    ...input.titles.map((title) =>
      verdictForPoints(input.file, title, input.head, input.reverted, {
        head: pointsNamed(input.head.points, title),
        reverted: pointsNamed(input.reverted.points, title),
      }),
    ),
  ];
}

function jestReporterPath(auxDir: string): string {
  const file = path.join(auxDir, 'mutaprobe-jest-reporter.cjs');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(
      file,
      `const fs = require('node:fs');
class MpReporter {
  onRunComplete(_contexts, results) {
    const assertionResults = [];
    for (const file of results.testResults || []) {
      for (const test of file.testResults || []) {
        const rawErr = Array.isArray(test.failureDetails) ? test.failureDetails.find(Boolean) : null;
        const err = rawErr && rawErr.error ? rawErr.error : rawErr;
        assertionResults.push({
          title: test.title || '',
          fullName: test.fullName || '',
          status: test.status,
          errorName: err && (err.matcherResult ? 'AssertionError' : (err.name || (err.constructor && err.constructor.name))),
          errorCode: err && err.code,
          failureMessages: Array.isArray(test.failureMessages) ? test.failureMessages : [],
        });
      }
    }
    if (process.env.MP_PROVE_REPORT) {
      fs.writeFileSync(process.env.MP_PROVE_REPORT, JSON.stringify({ testResults: [{ assertionResults }] }));
    }
  }
}
module.exports = MpReporter;
`,
    );
  }
  return file;
}

function nodeTsLoaderHref(auxDir: string): string {
  const reg = path.join(auxDir, 'ts-register.mjs');
  if (fs.existsSync(reg)) return pathToFileURL(reg).href;
  const req = createRequire(import.meta.url);
  const tsEntry = pathToFileURL(req.resolve('typescript')).href;
  const hook = path.join(auxDir, 'ts-hook.mjs');
  fs.writeFileSync(
    hook,
    `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from ${JSON.stringify(tsEntry)};
const typescript = ts.default ?? ts;
function tryResolveTsVariant(specifier, parentFile) {
  const rawTarget = path.resolve(path.dirname(parentFile), specifier);
  const candidates = specifier.endsWith('.js')
    ? [rawTarget.slice(0, -3) + '.ts', rawTarget.slice(0, -3) + '.tsx']
    : specifier.endsWith('.mjs')
      ? [rawTarget.slice(0, -4) + '.mts']
      : specifier.endsWith('.cjs')
        ? [rawTarget.slice(0, -4) + '.cts']
        : [rawTarget + '.ts', rawTarget + '.tsx', rawTarget + '.mts', rawTarget + '.js', path.join(rawTarget, 'index.ts'), path.join(rawTarget, 'index.js')];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return pathToFileURL(cand).href;
  }
  return null;
}
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const hit = tryResolveTsVariant(specifier, fileURLToPath(context.parentURL));
      if (hit) return { url: hit, shortCircuit: true };
    }
    throw err;
  }
}
export async function load(url, context, nextLoad) {
  if (!url.startsWith('file:')) return nextLoad(url, context);
  const pathname = fileURLToPath(url);
  if (!/\\.(?:[cm]?tsx?)$/.test(pathname)) return nextLoad(url, context);
  const source = fs.readFileSync(pathname, 'utf8');
  const jsx = pathname.endsWith('x');
  const out = typescript.transpileModule(source, {
    fileName: pathname,
    compilerOptions: { module: typescript.ModuleKind.ESNext, target: typescript.ScriptTarget.ES2022, jsx: jsx ? typescript.JsxEmit.ReactJSX : typescript.JsxEmit.None, esModuleInterop: true },
  });
  return { format: 'module', source: out.outputText, shortCircuit: true };
}
`,
  );
  fs.writeFileSync(
    reg,
    `import { register } from 'node:module';
register(${JSON.stringify(pathToFileURL(hook).href)}, { parentURL: import.meta.url });
`,
  );
  return pathToFileURL(reg).href;
}

function findLocalBinEntry(cwd: string, relEntry: string): string | null {
  let dir = path.resolve(cwd);
  while (true) {
    const cand = path.join(dir, 'node_modules', relEntry);
    if (fs.existsSync(cand)) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function runTestFile(
  runner: ProveRunner,
  cwd: string,
  file: string,
  auxDir: string,
  origCwd: string,
  origRepoTop?: string,
  worktreeRepoTop?: string,
): Promise<FileRun> {
  const fileArg = proveFileArg(file);
  if (!fileArg || !resolveContainedPath(cwd, file)) return { points: [], loadError: true, timedOut: false, text: '' };
  let useUnittestJson = false;
  const tsFile = /\.(?:[cm]?tsx?)$/.test(fileArg);
  let command = process.execPath;
  let args: string[] = [];
  if (runner === 'node') {
    args = [
      ...(tsFile ? ['--import', nodeTsLoaderHref(auxDir)] : []),
      '--test',
      `--test-reporter=${nodeReporterHref(auxDir)}`,
      '--',
      fileArg,
    ];
  }
  const reportExt = runner === 'bun' ? 'xml' : 'json';
  let reportPath = path.join(auxDir, `mutaprobe-red-${process.pid}-${Math.random().toString(16).slice(2)}.${reportExt}`);
  if (runner === 'bun') {
    command = 'bun';
    args = ['test', '--reporter=junit', `--reporter-outfile=${reportPath}`, fileArg];
  } else if (runner === 'jest') {
    const jestEntry = findLocalBinEntry(cwd, path.join('jest', 'bin', 'jest.js')) ?? findLocalBinEntry(origCwd, path.join('jest', 'bin', 'jest.js'));
    const reporter = jestReporterPath(auxDir);
    if (jestEntry) {
      command = process.execPath;
      args = [jestEntry, '--runInBand', '--runTestsByPath', '--reporters', reporter, fileArg];
    } else {
      command = 'npx';
      args = ['--no-install', 'jest', '--runInBand', '--runTestsByPath', '--reporters', reporter, fileArg];
    }
  } else if (runner === 'pytest') {
    const pyBin = resolvePythonBin(path.resolve(origCwd), origRepoTop) ?? resolvePythonBin(cwd, worktreeRepoTop) ?? 'python3';
    command = pyBin;
    if (hasPytest(pyBin, origCwd)) {
      reportPath = path.join(auxDir, `mutaprobe-red-${process.pid}-${Math.random().toString(16).slice(2)}.xml`);
      args = ['-B', '-m', 'pytest', '-q', '--tb=no', `--junitxml=${reportPath}`, '--', fileArg];
    } else {
      useUnittestJson = true;
      const unittestHelper = path.join(auxDir, 'unittest-prove.py');
      if (!fs.existsSync(unittestHelper)) {
        fs.writeFileSync(
          unittestHelper,
          `import asyncio, importlib.util, inspect, json, os, sys, unittest
test_file = sys.argv[1]
report_path = sys.argv[2]
cwd = os.getcwd()
for p in (cwd, os.path.join(cwd, "src")):
    if os.path.isdir(p) and p not in sys.path:
        sys.path.insert(0, p)
loader = unittest.TestLoader()
abs_file = os.path.abspath(test_file)
test_dir = os.path.dirname(abs_file)
pkg_dir = top_dir = test_dir
while os.path.exists(os.path.join(pkg_dir, "__init__.py")):
    parent = os.path.dirname(pkg_dir)
    if parent == pkg_dir:
        break
    top_dir = pkg_dir = parent
suite = loader.discover(start_dir=test_dir, pattern=os.path.basename(abs_file), top_level_dir=top_dir)
results = []
if loader.errors:
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump({"testResults": [{"assertionResults": []}]}, f)
    sys.exit(2)
class _Res(unittest.TestResult):
    def addSuccess(self, test):
        results.append({"title": test.id().split(".")[-1], "fullName": test.id(), "status": "passed"})
    def addFailure(self, test, err):
        results.append({"title": test.id().split(".")[-1], "fullName": test.id(), "status": "failed", "errorName": err[0].__name__})
    def addError(self, test, err):
        results.append({"title": test.id().split(".")[-1], "fullName": test.id(), "status": "failed", "errorName": err[0].__name__})
if suite.countTestCases() > 0:
    res = _Res()
    suite.run(res)
    ok = res.wasSuccessful()
else:
    spec = importlib.util.spec_from_file_location("_mp_prove_mod", abs_file)
    if spec is None or spec.loader is None:
        with open(report_path, "w", encoding="utf-8") as f:
            json.dump({"testResults": [{"assertionResults": []}]}, f)
        sys.exit(2)
    mod = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(mod)
    except Exception:
        with open(report_path, "w", encoding="utf-8") as f:
            json.dump({"testResults": [{"assertionResults": []}]}, f)
        sys.exit(2)
    ok = True
    for name in sorted(dir(mod)):
        if name.startswith("test_") and callable(getattr(mod, name)):
            fn = getattr(mod, name)
            try:
                if inspect.iscoroutinefunction(fn):
                    asyncio.run(fn())
                else:
                    fn()
                results.append({"title": name, "fullName": name, "status": "passed"})
            except Exception as exc:
                ok = False
                results.append({"title": name, "fullName": name, "status": "failed", "errorName": type(exc).__name__})
with open(report_path, "w", encoding="utf-8") as f:
    json.dump({"testResults": [{"assertionResults": results}]}, f)
sys.exit(0 if ok else 1)
`,
        );
      }
      args = ['-B', unittestHelper, fileArg, reportPath];
    }
  } else if (runner === 'vitest') {
    const vitestEntry = findLocalBinEntry(cwd, path.join('vitest', 'vitest.mjs')) ?? findLocalBinEntry(origCwd, path.join('vitest', 'vitest.mjs'));
    if (vitestEntry) {
      command = process.execPath;
      args = [vitestEntry, 'run', '--reporter=json', `--outputFile=${reportPath}`, fileArg];
    } else {
      command = 'npx';
      args = ['--no-install', 'vitest', 'run', '--reporter=json', `--outputFile=${reportPath}`, fileArg];
    }
  }
  try {
    const res = await spawnWithTimeout({ command, args, cwd, timeoutMs: 60_000, env: { MP_PROVE_REPORT: reportPath } });
    if (res.timedOut) return { points: [], loadError: false, timedOut: true, text: `${res.stdout}\n${res.stderr}` };
    let text = `${res.stdout}\n${res.stderr}`;
    let points: TestPoint[] = [];
    if (fs.existsSync(reportPath)) {
      const raw = fs.readFileSync(reportPath, 'utf8');
      if (runner === 'node') {
        const parsed = parseNodeReport(raw);
        points = parsed.points;
        if (parsed.stderr) text = `${text}\n${parsed.stderr}`;
      } else {
        points = (runner === 'pytest' && !useUnittestJson) || runner === 'bun' ? parseJunit(raw) : parseJestJson(raw);
      }
    }
    const exitCode = res.exitCode ?? 1;
    const normFile = normalizePosix(file);
    const absNorm = normalizePosix(path.resolve(cwd, file));
    let realNorm = absNorm;
    try {
      realNorm = normalizePosix(fs.realpathSync(path.resolve(cwd, file)));
    } catch {
      // missing file
    }
    const isFileLevelName = (n: string) => {
      const nn = normalizePosix(n);
      return nn === normFile || nn === absNorm || nn === realNorm;
    };
    const hasLoadText = LOAD_TEXT_RE.test(text);
    const onlyFileLevelLoadFail =
      runner === 'node' &&
      exitCode !== 0 &&
      points.length > 0 &&
      points.every((p) => !p.passed && (p.kind === 'load' || (hasLoadText && isFileLevelName(p.name))));
    const loadError =
      (runner === 'pytest' && exitCode === 2) ||
      (exitCode !== 0 && points.length === 0) ||
      onlyFileLevelLoadFail;
    return { points, loadError, timedOut: false, text };
  } finally {
    if (fs.existsSync(reportPath)) fs.rmSync(reportPath, { force: true });
  }
}

export async function runProveRed(input: {
  cwd: string;
  baseRef: string;
  runner?: ProveRunner;
}): Promise<ProveRedReport> {
  if (!validRef(input.baseRef)) {
    return summarize([], `Invalid git base ref "${input.baseRef}".`);
  }
  let baseSha = '';
  try {
    baseSha = git(input.cwd, ['merge-base', input.baseRef, 'HEAD']).trim();
  } catch {
    try {
      baseSha = git(input.cwd, ['rev-parse', '--verify', input.baseRef]).trim();
    } catch {
      return summarize([], `--prove-red requires a git base that exists (${input.baseRef}).`);
    }
  }

  let repoTop = input.cwd;
  try {
    repoTop = git(input.cwd, ['rev-parse', '--show-toplevel']).trim() || input.cwd;
  } catch {
    repoTop = input.cwd;
  }
  let realTop = path.resolve(repoTop);
  let realCwd = path.resolve(input.cwd);
  try {
    realTop = fs.realpathSync(repoTop);
    realCwd = fs.realpathSync(input.cwd);
  } catch {
    // keep resolved paths
  }
  const subRel = path.relative(realTop, realCwd);
  const subRelPosix = subRel && !subRel.startsWith('..') && !path.isAbsolute(subRel) ? subRel.replace(/\\/g, '/') : '';

  let nameStatus = '';
  try {
    nameStatus = git(input.cwd, ['diff', '--relative', '--name-status', '-M', baseSha, 'HEAD']);
  } catch (err) {
    return summarize([], err instanceof Error ? err.message : String(err));
  }

  const testFiles: string[] = [];
  const deletedTests: string[] = [];
  const addedProd: string[] = [];
  const changedProd: string[] = [];
  const renames: Array<{ from: string; to: string }> = [];
  const revertFromBase: string[] = [];
  const keepRel = (rel: string | undefined): string | null => {
    if (!rel || /[\0\r\n]/.test(rel)) return null;
    const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm || norm.startsWith('/') || norm.split('/').some((seg) => !seg || seg === '..')) return null;
    return norm;
  };
  for (const line of nameStatus.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split('\t');
    const status = cols[0] ?? '';
    const kind = status[0];
    if (kind === 'R' || kind === 'C') {
      const oldPath = keepRel(cols[1]);
      const newPath = keepRel(cols[2]);
      if (kind === 'C') {
        if (newPath && isTestFile(newPath)) testFiles.push(newPath);
        else if (newPath) addedProd.push(newPath);
      } else {
        if (newPath && isTestFile(newPath)) {
          testFiles.push(newPath);
          if (oldPath && !isTestFile(oldPath)) changedProd.push(oldPath);
        } else if (oldPath && isTestFile(oldPath)) {
          deletedTests.push(oldPath);
          if (newPath) addedProd.push(newPath);
        } else if (oldPath && newPath) {
          renames.push({ from: oldPath, to: newPath });
          revertFromBase.push(oldPath);
        }
      }
      continue;
    }
    const rel = keepRel(cols[1]);
    if (!rel) continue;
    if (isTestFile(rel)) {
      if (kind === 'D') deletedTests.push(rel);
      else testFiles.push(rel);
    } else if (kind === 'A') addedProd.push(rel);
    else if (kind === 'M' || kind === 'D' || kind === 'T') changedProd.push(rel);
  }

  const deletedCases: ProveRedCase[] = deletedTests.map((file) => ({
    testFile: file,
    testName: file,
    head: 'missing' as const,
    reverted: 'missing' as const,
    verdict: 'not-run' as const,
  }));
  const deletedError = deletedTests.length > 0 ? `Test file(s) deleted in diff: ${deletedTests.join(', ')}` : undefined;

  if (testFiles.length === 0) {
    return summarize(deletedCases, deletedError);
  }

  const runner = input.runner ?? (await detectProveRunner(input.cwd));
  const pyBin = resolvePythonBin(input.cwd, repoTop) ?? 'python3';
  const casesToRun: Array<{ file: string; name: string; table: boolean; fileLevel: boolean }> = [];
  for (const file of testFiles) {
    let diffText = '';
    try {
      diffText = git(input.cwd, ['diff', '--relative', '-U0', baseSha, 'HEAD', '--', file]);
    } catch {
      diffText = '';
    }
    const lines = diffLineSets(diffText);
    const python = file.endsWith('.py');
    const gitShowPath = subRelPosix ? `${subRelPosix}/${file}` : file;
    let headContent = '';
    let baseContent = '';
    try {
      headContent = git(repoTop, ['show', `HEAD:${gitShowPath}`]);
    } catch {
      headContent = '';
    }
    try {
      baseContent = git(repoTop, ['show', `${baseSha}:${gitShowPath}`]);
    } catch {
      baseContent = '';
    }
    const owned = new Map<string, boolean>();
    for (const item of [
      ...testsOwningLines(headContent, lines.added, python, file, pyBin),
      ...testsOwningLines(baseContent, lines.removed, python, file, pyBin),
    ]) {
      owned.set(item.name, (owned.get(item.name) ?? false) || item.table);
    }
    if (owned.size === 0) casesToRun.push({ file, name: file, table: false, fileLevel: true });
    else {
      for (const [name, table] of owned) casesToRun.push({ file, name, table, fileLevel: false });
    }
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mutaprobe-red-'));
  const auxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutaprobe-red-aux-'));
  try {
    fs.chmodSync(tmp, 0o700);
    fs.chmodSync(auxDir, 0o700);
  } catch {
    // non-POSIX
  }

  const worktreeCwd = subRelPosix ? path.join(tmp, subRelPosix) : tmp;
  const results: ProveRedCase[] = [];
  try {
    git(repoTop, ['worktree', 'add', '--detach', tmp, 'HEAD']);
    const symlinkDeps = (srcBase: string, dstBase: string) => {
      for (const linkName of ['node_modules', '.venv', 'venv']) {
        const source = path.join(srcBase, linkName);
        if (!fs.existsSync(source)) continue;
        try {
          fs.symlinkSync(source, path.join(dstBase, linkName), 'dir');
        } catch {
          // worktree already contains the path
        }
      }
    };
    symlinkDeps(repoTop, tmp);
    if (subRelPosix) symlinkDeps(input.cwd, worktreeCwd);

    const files = [...new Set(casesToRun.map((item) => item.file))];
    const runFiles = async () => {
      const out = new Map<string, FileRun>();
      for (const file of files) {
        out.set(file, await runTestFile(runner, worktreeCwd, file, auxDir, input.cwd, repoTop, tmp));
      }
      return out;
    };

    const headRuns = await runFiles();
    const allHeadBroken = files.every((file) => {
      const run = headRuns.get(file);
      if (!run || run.timedOut || run.loadError) return true;
      const scoped = casesToRun.filter((c) => c.file === file && !c.table && !c.fileLevel).map((c) => c.name);
      if (scoped.length > 0) {
        return scoped.every((title) => pointsNamed(run.points, title).some((p) => !p.passed && !p.skipped));
      }
      return run.points.length > 0 && run.points.some((p) => !p.passed && !p.skipped);
    });
    if (allHeadBroken) {
      for (const file of files) {
        const head = headRuns.get(file)!;
        const entry = casesToRun.filter((c) => c.file === file);
        const titles = entry.filter((c) => !c.table && !c.fileLevel).map((c) => c.name);
        const tables = entry.filter((c) => c.table).map((c) => c.name);
        results.push(
          ...judgeScopedTests({
            file,
            titles,
            tables,
            head,
            reverted: { points: [], loadError: false, timedOut: false, text: '' },
          }),
        );
      }
      return summarize([...deletedCases, ...results], deletedError);
    }
    let revertFailed = false;
    for (const rel of [...changedProd, ...revertFromBase]) {
      if (!resolveContainedPath(worktreeCwd, rel)) continue;
      const arg = `./${rel}`;
      try {
        git(worktreeCwd, ['checkout', baseSha, '--', arg]);
      } catch {
        revertFailed = true;
      }
    }
    if (revertFailed) {
      return summarize(
        [
          ...deletedCases,
          ...files.map((file) => ({
            testFile: file,
            testName: file,
            head: 'pass' as const,
            reverted: 'missing' as const,
            verdict: 'not-run' as const,
          })),
        ],
        deletedError ?? 'Failed to revert one or more production files to base ref.',
      );
    }
    for (const rel of addedProd) {
      const abs = resolveContainedEntry(worktreeCwd, rel);
      if (!abs) continue;
      try {
        fs.lstatSync(abs);
        fs.rmSync(abs, { force: true });
      } catch {
        // missing
      }
    }
    for (const rename of renames) {
      const dest = resolveContainedEntry(worktreeCwd, rename.to);
      if (!dest) continue;
      const gitFrom = subRelPosix ? `${subRelPosix}/${rename.from}` : rename.from;
      let body = '';
      try {
        body = git(repoTop, ['show', `${baseSha}:${gitFrom}`]);
      } catch {
        continue;
      }
      writeFileNoFollow(dest, body, worktreeCwd);
    }
    const revertedRuns = await runFiles();
    const titlesByFile = new Map<string, { titles: string[]; tables: string[] }>();
    for (const item of casesToRun) {
      const entry = titlesByFile.get(item.file) ?? { titles: [], tables: [] };
      if (item.table) entry.tables.push(item.name);
      else if (!item.fileLevel) entry.titles.push(item.name);
      titlesByFile.set(item.file, entry);
    }
    for (const file of files) {
      const empty: FileRun = { points: [], loadError: true, timedOut: false, text: '' };
      const entry = titlesByFile.get(file) ?? { titles: [], tables: [] };
      results.push(
        ...judgeScopedTests({
          file,
          titles: entry.titles,
          tables: entry.tables,
          head: headRuns.get(file) ?? empty,
          reverted: revertedRuns.get(file) ?? empty,
        }),
      );
    }
  } catch (err) {
    return summarize([...deletedCases, ...results], err instanceof Error ? err.message : String(err));
  } finally {
    fs.rmSync(auxDir, { recursive: true, force: true });
    try {
      git(repoTop, ['worktree', 'remove', '--force', tmp]);
    } catch {
      fs.rmSync(tmp, { recursive: true, force: true });
      try {
        git(repoTop, ['worktree', 'prune']);
      } catch {
        // ignore prune failure
      }
    }
  }
  return summarize([...deletedCases, ...results], deletedError);
}
