import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { isIgnoredPath, isPythonFile, isTestFile, loadIgnorePatterns, normalizePosix } from './diff.js';
import { detectPythonTests, PythonTestAdapter } from './python.js';
import type {
  BaselineResult,
  MutantOutcome,
  MutantSite,
  RunnerName,
  SchemataPlan,
  TestRef,
} from './types.js';
import { detectVitest, VitestAdapter, type RunnerAdapter, type RunnerOptions } from './vitest.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  'fixtures',
  '__fixtures__',
  'examples',
  'docs',
  'benchmarks',
  'bench',
]);
const RUNNABLE_TEST_NAME_RE = /([._](test|spec|e2e|integration)|_(test|spec)_)\.[cm]?[jt]sx?$/i;
const JEST_TEST_FILE_RE = /(^|\/)__tests__\/.*\.[cm]?[jt]sx?$|([._](test|spec))(\.[cm]?[jt]sx?)$/i;
const JEST_CONFIGS = ['jest.config.cjs', 'jest.config.js', 'jest.config.mjs', 'jest.config.ts', 'jest.config.json'];
const DEFAULT_CONCURRENCY = Math.max(1, Math.min(4, os.cpus().length || 2));

function safeTestArg(testFile: string): string {
  return testFile.startsWith('-') ? `./${testFile}` : testFile;
}

function readPkg(cwd: string): Record<string, any> | null {
  const pkgPath = path.join(cwd, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, any>;
  } catch {
    return null;
  }
}

export function discoverTestFiles(cwd: string): string[] {
  const ignorePatterns = loadIgnorePatterns(cwd);
  const found: string[] = [];

  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = normalizePosix(path.relative(cwd, abs));
      if (isIgnoredPath(rel, ignorePatterns)) continue;
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && !isPythonFile(rel) && isTestFile(rel)) {
        found.push(rel);
      }
    }
  }

  walk(cwd);
  return found.sort();
}

function readSampleTestContents(cwd: string, limit = 25): string[] {
  const out: string[] = [];
  for (const rel of discoverTestFiles(cwd).slice(0, limit)) {
    try {
      out.push(fs.readFileSync(path.join(cwd, rel), 'utf8'));
    } catch {
      // ignore unreadable file
    }
  }
  return out;
}

export async function detectBunTest(
  cwd: string,
  pkg: Record<string, any> | null = readPkg(cwd),
  samples?: string[],
): Promise<boolean> {
  if (fs.existsSync(path.join(cwd, 'bunfig.toml'))) return true;
  if (pkg?.scripts?.test && /\bbun\s+test\b/.test(String(pkg.scripts.test))) return true;
  return (samples ?? readSampleTestContents(cwd)).some((c) => /['"]bun:test['"]/.test(c));
}

export async function detectJest(
  cwd: string,
  pkg: Record<string, any> | null = readPkg(cwd),
): Promise<boolean> {
  if (JEST_CONFIGS.some((cfg) => fs.existsSync(path.join(cwd, cfg)))) return true;
  if (pkg?.jest && typeof pkg.jest === 'object') return true;
  if (pkg?.dependencies?.jest || pkg?.devDependencies?.jest) return true;
  return Boolean(pkg?.scripts?.test && /\bjest\b/.test(String(pkg.scripts.test)));
}

export async function detectNodeTest(
  cwd: string,
  pkg: Record<string, any> | null = readPkg(cwd),
  samples?: string[],
): Promise<boolean> {
  if (pkg?.scripts?.test && /\bnode\b[^|&;]*--test\b/.test(String(pkg.scripts.test))) return true;
  return (samples ?? readSampleTestContents(cwd)).some((c) => /['"]node:test['"]/.test(c));
}

export async function detectRunner(cwd: string): Promise<RunnerName | null> {
  if (await detectVitest(cwd)) return 'vitest';
  const pkg = readPkg(cwd);
  if (await detectJest(cwd, pkg)) {
    // Prefer bun over jest only if explicitly configured via bunfig.toml or bun test script
    if (fs.existsSync(path.join(cwd, 'bunfig.toml')) || /\bbun\s+test\b/.test(String(pkg?.scripts?.test ?? ''))) {
      return 'bun';
    }
    return 'jest';
  }
  if (fs.existsSync(path.join(cwd, 'bunfig.toml')) || /\bbun\s+test\b/.test(String(pkg?.scripts?.test ?? ''))) {
    return 'bun';
  }
  if (/\bnode\b[^|&;]*--test\b/.test(String(pkg?.scripts?.test ?? ''))) {
    return 'node';
  }
  // Only walk test files once if config files & package.json did not identify the runner
  const samples = readSampleTestContents(cwd);
  if (samples.some((c) => /['"]bun:test['"]/.test(c))) return 'bun';
  if (samples.some((c) => /['"]node:test['"]/.test(c))) return 'node';
  if (detectPythonTests(cwd)) return 'python';
  return null;
}

export async function autoSelectAdapter(cwd: string): Promise<RunnerAdapter> {
  const detected = await detectRunner(cwd);
  if (detected === 'bun') return new BunTestAdapter();
  if (detected === 'jest') return new JestAdapter();
  if (detected === 'node') return new NodeTestAdapter();
  if (detected === 'python') return new PythonTestAdapter();
  return new VitestAdapter();
}

function serializePlanMap(plan: SchemataPlan): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [absPath, file] of plan.filesByAbsPath.entries()) {
    out[absPath] = file.code;
    try {
      out[fs.realpathSync(absPath)] = file.code;
    } catch {
      // ignore if path cannot be realpathed
    }
  }
  return out;
}

function buildRuntimeGlobals(isTs: boolean): string {
  const g = isTs ? '(globalThis as any)' : 'globalThis';
  const idType = isTs ? ': number' : '';
  return `const __mpHits = new Set${isTs ? '<number>' : ''}();
const __mpHitsFile = process.env.MUTAPROBE_HITS_FILE || '';
${g}.__MP_M__ = Number(process.env.MUTAPROBE_ACTIVE_ID || '0');
${g}.__MP_LIM__ = 50000;
${g}.__MP_C__ = 0;
${g}.__MP_HIT__ = (id${idType}) => {
  if (!__mpHits.has(id)) {
    __mpHits.add(id);
    if (__mpHitsFile) {
      try { fs.appendFileSync(__mpHitsFile, id + '\\n'); } catch {}
    }
  }
};`;
}

function readHitsFile(hitsFile: string): number[] {
  if (!fs.existsSync(hitsFile)) return [];
  try {
    const ids = new Set<number>();
    for (const line of fs.readFileSync(hitsFile, 'utf8').split(/\r?\n/)) {
      const n = Number(line.trim());
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
    return [...ids];
  } catch {
    return [];
  }
}

const MAX_STDIO_BYTES = 1024 * 1024;

function spawnWithTimeout(input: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<{ exitCode: number; timedOut: boolean; stdout: string; stderr: string; durationMs: number }> {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      env: { ...process.env, ...input.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_STDIO_BYTES) stdout += String(chunk).slice(0, MAX_STDIO_BYTES - stdout.length);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_STDIO_BYTES) stderr += String(chunk).slice(0, MAX_STDIO_BYTES - stderr.length);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, input.timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (timedOut ? 137 : 1),
        timedOut,
        stdout,
        stderr,
        durationMs: Math.round(performance.now() - start),
      });
    });
  });
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        results[idx] = await fn(items[idx], idx);
      }
    }),
  );
  return results;
}

function resolveTypeScriptModuleUrl(): string {
  const req = createRequire(import.meta.url);
  return pathToFileURL(req.resolve('typescript')).href;
}

abstract class SubprocessSchemataAdapter implements RunnerAdapter {
  abstract readonly name: 'node' | 'bun' | 'jest';
  readonly concurrency = DEFAULT_CONCURRENCY;
  protected tmpDir: string | null = null;
  protected testFiles: string[] = [];
  protected baselineFileDurations = new Map<string, number>();

  abstract detect(cwd: string): Promise<boolean>;
  protected filterTestFiles(files: string[], _cwd: string): string[] {
    return files;
  }
  protected abstract prepareRuntime(plan: SchemataPlan, cwd: string, tmpDir: string): Promise<void>;
  protected abstract buildCommand(testFile: string, options: { bail: boolean }): {
    command: string;
    args: string[];
    env?: Record<string, string | undefined>;
  };

  async runBaseline(plan: SchemataPlan, options: RunnerOptions): Promise<BaselineResult> {
    const start = performance.now();
    const discovered = discoverTestFiles(options.cwd);
    const filtered = this.filterTestFiles(discovered, options.cwd);
    this.testFiles = filtered.length > 0 ? filtered : discovered;
    if (this.testFiles.length === 0) {
      throw new Error(`No test files found for ${this.name} runner in ${options.cwd}.`);
    }

    this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mutaprobe-${this.name}-`));
    try {
      fs.chmodSync(this.tmpDir, 0o700);
    } catch {
      // non-POSIX filesystem
    }
    await this.prepareRuntime(plan, options.cwd, this.tmpDir);

    const hitMap = new Map<number, TestRef[]>();
    const testDurationsMs = new Map<string, number>();
    const timeoutMs = Math.max(30_000, options.minTimeoutMs ?? 30_000);

    const runs = await mapWithConcurrency(this.testFiles, this.concurrency, async (relFile, i) => {
      const hitsFile = path.join(this.tmpDir!, `hits-${i}.log`);
      const spec = this.buildCommand(relFile, { bail: false });
      const res = await spawnWithTimeout({
        command: spec.command,
        args: spec.args,
        cwd: options.cwd,
        env: { ...spec.env, MUTAPROBE_ACTIVE_ID: '0', MUTAPROBE_HITS_FILE: hitsFile },
        timeoutMs,
      });
      return { relFile, hitsFile, res };
    });

    for (const { relFile, hitsFile, res } of runs) {
      this.baselineFileDurations.set(relFile, res.durationMs);
      testDurationsMs.set(relFile, res.durationMs);

      if (res.exitCode !== 0 || res.timedOut) {
        const msg = (res.stderr || res.stdout).trim();
        return {
          ok: false,
          durationMs: Math.round(performance.now() - start),
          hitMap,
          testDurationsMs,
          errorMessage: msg || `Baseline test file "${relFile}" failed with exit ${res.exitCode}.`,
        };
      }

      for (const id of readHitsFile(hitsFile)) {
        const list = hitMap.get(id) ?? [];
        list.push({ file: relFile, name: relFile });
        hitMap.set(id, list);
      }
    }

    return {
      ok: true,
      durationMs: Math.round(performance.now() - start),
      hitMap,
      testDurationsMs,
    };
  }

  async runMutant(
    mutant: MutantSite,
    coveringTests: TestRef[],
    options: RunnerOptions,
  ): Promise<MutantOutcome> {
    const start = performance.now();
    if (coveringTests.length === 0) {
      return { mutant, status: 'NO_COVERAGE', coveringTests: [], durationMs: 0 };
    }

    const uniqueFiles = [...new Set(coveringTests.map((t) => t.file))].sort(
      (a, b) =>
        (this.baselineFileDurations.get(a) ?? Number.MAX_SAFE_INTEGER) -
        (this.baselineFileDurations.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
    const multiplier = options.timeoutMultiplier ?? 5;
    const minTimeout = options.minTimeoutMs ?? 2_000;

    for (const relFile of uniqueFiles) {
      const baseMs = this.baselineFileDurations.get(relFile) ?? 250;
      const timeoutMs = Math.max(minTimeout, Math.ceil(baseMs * multiplier));
      const spec = this.buildCommand(relFile, { bail: true });
      const res = await spawnWithTimeout({
        command: spec.command,
        args: spec.args,
        cwd: options.cwd,
        env: { ...spec.env, MUTAPROBE_ACTIVE_ID: String(mutant.id), MUTAPROBE_HITS_FILE: '' },
        timeoutMs,
      });

      if (res.timedOut || /__MP_HIT_LIMIT__/.test(res.stderr + res.stdout)) {
        return {
          mutant,
          status: 'KILLED_TIMEOUT',
          killedBy: { file: relFile, name: relFile },
          coveringTests,
          durationMs: Math.round(performance.now() - start),
        };
      }

      if (res.exitCode !== 0) {
        return {
          mutant,
          status: 'KILLED',
          killedBy: { file: relFile, name: relFile },
          coveringTests,
          durationMs: Math.round(performance.now() - start),
        };
      }
    }

    return {
      mutant,
      status: 'SURVIVED',
      coveringTests,
      durationMs: Math.round(performance.now() - start),
    };
  }

  async dispose(): Promise<void> {
    if (this.tmpDir && fs.existsSync(this.tmpDir)) {
      fs.rmSync(this.tmpDir, { recursive: true, force: true });
    }
    this.tmpDir = null;
  }
}

export class NodeTestAdapter extends SubprocessSchemataAdapter {
  readonly name = 'node' as const;
  private preloadUrl = '';

  async detect(cwd: string): Promise<boolean> {
    return detectNodeTest(cwd);
  }

  protected override filterTestFiles(files: string[], cwd: string): string[] {
    const strictNamed = files.filter((f) => RUNNABLE_TEST_NAME_RE.test(f));
    if (strictNamed.length > 0) return strictNamed;
    return files.filter((rel) => {
      try {
        const content = fs.readFileSync(path.join(cwd, rel), 'utf8');
        return /['"]node:test['"]/.test(content);
      } catch {
        return false;
      }
    });
  }

  protected async prepareRuntime(plan: SchemataPlan, _cwd: string, tmpDir: string): Promise<void> {
    const planPath = path.join(tmpDir, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify(serializePlanMap(plan)));

    const tsHref = resolveTypeScriptModuleUrl();
    const loaderPath = path.join(tmpDir, 'loader.mjs');
    fs.writeFileSync(
      loaderPath,
      `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from ${JSON.stringify(tsHref)};

const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planPath)}, 'utf8'));
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);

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
  let filePath = fileURLToPath(url);
  try { filePath = fs.realpathSync(filePath); } catch {}
  const schemata = plan[filePath];
  const ext = path.extname(filePath);
  if (ext === '.cjs') return nextLoad(url, context);
  if (schemata === undefined && !TS_EXTS.has(ext)) return nextLoad(url, context);
  if (TS_EXTS.has(ext)) {
    const source = schemata !== undefined ? schemata : fs.readFileSync(filePath, 'utf8');
    const out = ts.transpileModule(source, {
      fileName: filePath,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, sourceMap: false },
    });
    return { format: 'module', source: out.outputText, shortCircuit: true };
  }
  const loaded = await nextLoad(url, context);
  if (loaded.format === 'module') {
    return { ...loaded, source: schemata };
  }
  return loaded;
}
`,
    );

    const preloadPath = path.join(tmpDir, 'preload.mjs');
    fs.writeFileSync(
      preloadPath,
      `import fs from 'node:fs';
import Module, { register } from 'node:module';
import { pathToFileURL } from 'node:url';

const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planPath)}, 'utf8'));
${buildRuntimeGlobals(false)}

const origCompile = Module.prototype._compile;
Module.prototype._compile = function (content, filename) {
  let real = filename;
  try { real = fs.realpathSync(filename); } catch {}
  const override = plan[real] ?? plan[filename];
  return origCompile.call(this, override !== undefined ? override : content, filename);
};

register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
`,
    );
    this.preloadUrl = pathToFileURL(preloadPath).href;
  }

  protected buildCommand(testFile: string): { command: string; args: string[] } {
    return {
      command: process.execPath,
      args: ['--import', this.preloadUrl, '--test', safeTestArg(testFile)],
    };
  }
}

export class BunTestAdapter extends SubprocessSchemataAdapter {
  readonly name = 'bun' as const;
  private preloadPath = '';

  async detect(cwd: string): Promise<boolean> {
    return detectBunTest(cwd);
  }

  protected override filterTestFiles(files: string[]): string[] {
    return files.filter((f) => RUNNABLE_TEST_NAME_RE.test(f));
  }

  protected async prepareRuntime(plan: SchemataPlan, _cwd: string, tmpDir: string): Promise<void> {
    const planMap = serializePlanMap(plan);
    const planPath = path.join(tmpDir, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify(planMap));

    const escaped = Object.keys(planMap).map((p) => `${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
    const filterExpr = escaped.length > 0 ? escaped.join('|') : '$^';

    this.preloadPath = path.join(tmpDir, 'preload.ts');
    fs.writeFileSync(
      this.preloadPath,
      `import fs from 'node:fs';
import path from 'node:path';
import { plugin } from 'bun';

const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planPath)}, 'utf8'));
${buildRuntimeGlobals(true)}

plugin({
  name: 'mutaprobe-schemata',
  setup(build) {
    build.onLoad({ filter: new RegExp(${JSON.stringify(filterExpr)}) }, (args) => {
      let real = args.path;
      try { real = fs.realpathSync(args.path); } catch {}
      const contents = plan[real] ?? plan[args.path];
      if (contents === undefined) return { contents: fs.readFileSync(args.path, 'utf8'), loader: 'ts' };
      const ext = path.extname(real);
      const loader = ext === '.tsx' ? 'tsx' : ext === '.jsx' ? 'jsx' : (ext === '.ts' || ext === '.mts' || ext === '.cts') ? 'ts' : 'js';
      return { contents, loader };
    });
  },
});
`,
    );
  }

  protected buildCommand(testFile: string, options: { bail: boolean }): { command: string; args: string[] } {
    const args = ['test', '--preload', this.preloadPath];
    if (options.bail) args.push('--bail=1');
    args.push(safeTestArg(testFile));
    return { command: 'bun', args };
  }
}

export class JestAdapter extends SubprocessSchemataAdapter {
  readonly name = 'jest' as const;
  private jestBin = '';
  private wrapperConfigPath = '';

  async detect(cwd: string): Promise<boolean> {
    return detectJest(cwd);
  }

  protected override filterTestFiles(files: string[]): string[] {
    return files.filter((f) => JEST_TEST_FILE_RE.test(f));
  }

  private resolveJestBin(cwd: string): string {
    const localBin = path.join(cwd, 'node_modules', '.bin', 'jest');
    if (fs.existsSync(localBin)) return localBin;
    try {
      const req = createRequire(path.join(cwd, 'package.json'));
      return req.resolve('jest/bin/jest');
    } catch {
      throw new Error(`Jest binary not found in ${cwd}/node_modules. Run npm install first.`);
    }
  }

  private findBaseJestConfig(cwd: string): { kind: 'none' | 'pkg' | 'cjs' | 'esm' | 'ts'; filePath?: string } {
    const pkg = readPkg(cwd);
    const isEsmPkg = pkg?.type === 'module';
    for (const name of JEST_CONFIGS) {
      const p = path.join(cwd, name);
      if (!fs.existsSync(p)) continue;
      if (name.endsWith('.ts')) return { kind: 'ts', filePath: p };
      if (name.endsWith('.mjs') || (name.endsWith('.js') && isEsmPkg)) return { kind: 'esm', filePath: p };
      return { kind: 'cjs', filePath: p };
    }
    if (pkg?.jest) return { kind: 'pkg' };
    return { kind: 'none' };
  }

  protected async prepareRuntime(plan: SchemataPlan, cwd: string, tmpDir: string): Promise<void> {
    this.jestBin = this.resolveJestBin(cwd);
    const planPath = path.join(tmpDir, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify(serializePlanMap(plan)));

    const setupPath = path.join(tmpDir, 'setup.cjs');
    fs.writeFileSync(setupPath, `const fs = require('node:fs');\n${buildRuntimeGlobals(false)}\n`);

    const req = createRequire(import.meta.url);
    const tsCjsPath = req.resolve('typescript');
    const transformerPath = path.join(tmpDir, 'transformer.cjs');
    fs.writeFileSync(
      transformerPath,
      `const fs = require('node:fs');
const path = require('node:path');
const ts = require(${JSON.stringify(tsCjsPath)});
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planPath)}, 'utf8'));

module.exports = {
  process(sourceText, sourcePath) {
    let real = sourcePath;
    try { real = fs.realpathSync(sourcePath); } catch {}
    const code = plan[real] ?? plan[sourcePath] ?? sourceText;
    const ext = path.extname(sourcePath);
    if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts' || code !== sourceText || /^\\s*(import|export)\\b/m.test(code)) {
      const out = ts.transpileModule(code, {
        fileName: sourcePath,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, sourceMap: false },
      });
      return { code: out.outputText };
    }
    return { code };
  },
};
`,
    );

    const baseInfo = this.findBaseJestConfig(cwd);
    let baseLoader = 'return {};';
    if (baseInfo.kind === 'cjs' && baseInfo.filePath) {
      baseLoader = `return require(${JSON.stringify(baseInfo.filePath)});`;
    } else if (baseInfo.kind === 'esm' && baseInfo.filePath) {
      const esmUrl = pathToFileURL(baseInfo.filePath).href;
      baseLoader = `const m = await import(${JSON.stringify(esmUrl)}); return m && m.default ? m.default : m;`;
    } else if (baseInfo.kind === 'ts' && baseInfo.filePath) {
      const compiled = ts.transpileModule(fs.readFileSync(baseInfo.filePath, 'utf8'), {
        fileName: baseInfo.filePath,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      });
      const compiledCfgPath = path.join(tmpDir, 'base-jest-config.cjs');
      fs.writeFileSync(compiledCfgPath, compiled.outputText);
      baseLoader = `const m = require(${JSON.stringify(compiledCfgPath)}); return m && m.default ? m.default : m;`;
    } else if (baseInfo.kind === 'pkg') {
      baseLoader = `return require(${JSON.stringify(path.join(cwd, 'package.json'))}).jest || {};`;
    }

    this.wrapperConfigPath = path.join(tmpDir, 'jest.config.cjs');
    const jestCacheDir = path.join(tmpDir, 'jest-cache');
    const isAsync = baseInfo.kind === 'esm';
    // Schemata source code is identical for baseline and all mutant runs (selection happens via env var),
    // so caching transpiled modules inside tmpDir/jest-cache eliminates redundant ts.transpileModule work!
    const mergeBody = `const prevSetup = Array.isArray(base.setupFilesAfterEnv) ? base.setupFilesAfterEnv : [];
  return {
    ...base,
    rootDir: ${JSON.stringify(cwd)},
    cache: true,
    cacheDirectory: ${JSON.stringify(jestCacheDir)},
    watchman: false,
    setupFilesAfterEnv: [...prevSetup, ${JSON.stringify(setupPath)}],
    transform: { '^.+\\\\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$': ${JSON.stringify(transformerPath)} },
  };`;
    fs.writeFileSync(
      this.wrapperConfigPath,
      isAsync
        ? `module.exports = async () => {\n  const base = await (async () => { ${baseLoader} })();\n  ${mergeBody}\n};\n`
        : `const base = (() => { ${baseLoader} })();\nmodule.exports = (() => {\n  ${mergeBody}\n})();\n`,
    );
  }

  protected buildCommand(testFile: string, options: { bail: boolean }): { command: string; args: string[] } {
    const args = [
      '--config',
      this.wrapperConfigPath,
      '--runInBand',
      '--watchman=false',
      '--silent',
      '--passWithNoTests',
      '--runTestsByPath',
    ];
    if (options.bail) args.push('--bail');
    args.push(safeTestArg(testFile));
    return { command: this.jestBin, args };
  }

  override async runMutant(
    mutant: MutantSite,
    coveringTests: TestRef[],
    options: RunnerOptions,
  ): Promise<MutantOutcome> {
    const start = performance.now();
    if (coveringTests.length === 0) {
      return { mutant, status: 'NO_COVERAGE', coveringTests: [], durationMs: 0 };
    }
    // Batch all covering test files into one Jest invocation with --bail to avoid paying Jest boot overhead per file
    const uniqueFiles = [...new Set(coveringTests.map((t) => t.file))].sort(
      (a, b) =>
        (this.baselineFileDurations.get(a) ?? Number.MAX_SAFE_INTEGER) -
        (this.baselineFileDurations.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
    const totalBaseMs = uniqueFiles.reduce((sum, f) => sum + (this.baselineFileDurations.get(f) ?? 250), 0);
    const timeoutMs = Math.max(options.minTimeoutMs ?? 3_000, Math.ceil(totalBaseMs * (options.timeoutMultiplier ?? 5)));
    const args = [
      '--config',
      this.wrapperConfigPath,
      '--runInBand',
      '--watchman=false',
      '--silent',
      '--passWithNoTests',
      '--bail',
      '--runTestsByPath',
      ...uniqueFiles.map((f) => safeTestArg(f)),
    ];
    const res = await spawnWithTimeout({
      command: this.jestBin,
      args,
      cwd: options.cwd,
      env: { MUTAPROBE_ACTIVE_ID: String(mutant.id), MUTAPROBE_HITS_FILE: '' },
      timeoutMs,
    });
    if (res.timedOut || /__MP_HIT_LIMIT__/.test(res.stderr + res.stdout)) {
      return {
        mutant,
        status: 'KILLED_TIMEOUT',
        killedBy: { file: uniqueFiles[0], name: uniqueFiles[0] },
        coveringTests,
        durationMs: Math.round(performance.now() - start),
      };
    }
    if (res.exitCode !== 0) {
      return {
        mutant,
        status: 'KILLED',
        killedBy: { file: uniqueFiles[0], name: uniqueFiles[0] },
        coveringTests,
        durationMs: Math.round(performance.now() - start),
      };
    }
    return {
      mutant,
      status: 'SURVIVED',
      coveringTests,
      durationMs: Math.round(performance.now() - start),
    };
  }
}
