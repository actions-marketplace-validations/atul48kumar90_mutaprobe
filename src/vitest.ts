import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TestSpecification, Vitest } from 'vitest/node';
import { normalizePosix } from './diff.js';
import { spawnWithTimeout } from './exec.js';
import { isTestExcluded, repoRelativePath } from './scopes.js';
import type {
  BaselineResult,
  MutantOutcome,
  MutantSite,
  RunnerName,
  SchemataPlan,
  TestRef,
} from './types.js';

export interface RunnerOptions {
  cwd: string;
  repoRoot?: string;
  timeoutMultiplier?: number;
  minTimeoutMs?: number;
  testExclude?: string[];
}

export interface RunnerAdapter {
  readonly name: RunnerName;
  readonly concurrency?: number;
  detect(cwd: string): Promise<boolean>;
  runBaseline(plan: SchemataPlan, options: RunnerOptions): Promise<BaselineResult>;
  runMutant(mutant: MutantSite, coveringTests: TestRef[], options: RunnerOptions): Promise<MutantOutcome>;
  dispose(): Promise<void>;
}

export async function detectVitest(cwd: string): Promise<boolean> {
  for (const file of [
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.js',
    'vitest.config.mjs',
    'vite.config.ts',
    'vite.config.mts',
  ]) {
    if (fs.existsSync(path.join(cwd, file))) return true;
  }
  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        scripts?: Record<string, string>;
      };
      if (pkg.dependencies?.vitest || pkg.devDependencies?.vitest) return true;
      if (pkg.scripts?.test && /\bvitest\b/.test(pkg.scripts.test)) return true;
    } catch {
      // ignore malformed package.json
    }
  }
  return false;
}

export function prefersForksPool(cwd: string): boolean {
  for (const file of ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs']) {
    const p = path.join(cwd, file);
    if (!fs.existsSync(p)) continue;
    try {
      const content = fs.readFileSync(p, 'utf8');
      if (/\bexecArgv\b|pool\s*:\s*['"]forks['"]/.test(content)) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

function resolveVitestImportUrlFromPkg(pkgPath: string): string {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    exports?: Record<string, any>;
    module?: string;
    main?: string;
  };
  const rootExport = pkg.exports?.['.'];
  const importRel =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport?.import === 'string'
        ? rootExport.import
        : typeof rootExport?.import?.default === 'string'
          ? rootExport.import.default
          : pkg.module ?? pkg.main ?? './dist/index.js';
  return pathToFileURL(path.resolve(path.dirname(pkgPath), importRel)).href;
}

async function loadVitestNode(cwd: string): Promise<{
  mod: typeof import('vitest/node');
  vitestImportSpecifier: string;
}> {
  try {
    const req = createRequire(path.join(cwd, 'package.json'));
    const pkgPath = req.resolve('vitest/package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    const major = Number((pkg.version ?? '0').split('.')[0]);
    if (major >= 3) {
      const resolved = req.resolve('vitest/node');
      return {
        mod: (await import(pathToFileURL(resolved).href)) as typeof import('vitest/node'),
        vitestImportSpecifier: resolveVitestImportUrlFromPkg(pkgPath),
      };
    }
  } catch {
    // Fall back to mutaprobe's bundled Vitest 3+ runtime
  }
  let fallbackSpec = 'vitest';
  try {
    const req = createRequire(import.meta.url);
    fallbackSpec = resolveVitestImportUrlFromPkg(req.resolve('vitest/package.json'));
  } catch {
    // keep bare 'vitest'
  }
  return {
    mod: await import('vitest/node'),
    vitestImportSpecifier: fallbackSpec,
  };
}

function buildVitestSetupSource(vitestImportSpecifier: string): string {
  return `import { afterEach, beforeEach, inject } from ${JSON.stringify(vitestImportSpecifier)};

const g = globalThis;

function readProvided(key, fallback) {
  try {
    const val = inject(key);
    return val !== undefined ? val : fallback;
  } catch {
    return fallback;
  }
}

g.__MP_M__ = readProvided('mutaprobeActiveMutant', 0);
g.__MP_LIM__ = readProvided('mutaprobeHitLimit', 0);
g.__MP_C__ = 0;
g.__MP_BC__ = 0;

let currentHits = new Set();

g.__MP_HIT__ = (id) => {
  currentHits.add(id);
};

beforeEach(() => {
  g.__MP_M__ = readProvided('mutaprobeActiveMutant', 0);
  g.__MP_LIM__ = readProvided('mutaprobeHitLimit', 0);
  g.__MP_C__ = 0;
  g.__MP_BC__ = 0;
  currentHits = new Set();
});

afterEach((ctx) => {
  if (g.__MP_M__ === 0 && currentHits.size > 0) {
    ctx.task.meta.mutaprobeHits = [...currentHits];
    ctx.task.meta.mutaprobeHitCount = g.__MP_BC__ || 0;
  }
});
`;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeTestKey(file: string, name: string): string {
  return `${file}::${name}`;
}

function findLocalVitestCli(cwd: string, stopAt?: string): { command: string; prefixArgs: string[] } | null {
  let dir = path.resolve(cwd);
  const boundary = stopAt ? path.resolve(stopAt) : dir;
  const boundPrefix = boundary.endsWith(path.sep) ? boundary : `${boundary}${path.sep}`;
  while (true) {
    // Prefer JS CLI entrypoint spawned via process.execPath (cross-platform Windows + POSIX)
    const mjsEntry = path.join(dir, 'node_modules', 'vitest', 'vitest.mjs');
    if (fs.existsSync(mjsEntry)) {
      return { command: process.execPath, prefixArgs: [mjsEntry] };
    }
    const localBin = path.join(dir, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest');
    if (fs.existsSync(localBin) && process.platform !== 'win32') {
      return { command: localBin, prefixArgs: [] };
    }
    if (dir === boundary || !dir.startsWith(boundPrefix)) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function detectLegacyVitestHints(cwd: string): { environment?: string; globals?: boolean } {
  for (const file of ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs', 'vite.config.ts']) {
    const p = path.join(cwd, file);
    if (!fs.existsSync(p)) continue;
    try {
      const text = fs.readFileSync(p, 'utf8');
      const envMatch = /environment\s*:\s*['"](jsdom|happy-dom|node|edge-runtime)['"]/.exec(text);
      const globals = /globals\s*:\s*true/.test(text);
      return { environment: envMatch?.[1], globals };
    } catch {
      // ignore
    }
  }
  return {};
}

const LEGACY_VITEST_DEFAULT_EXCLUDES = [
  '**/node_modules/**',
  '**/dist/**',
  '**/cypress/**',
  '**/.{idea,git,cache,output,temp}/**',
  '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
];

export function buildLegacyVitestExclude(cwd: string, repoRoot: string | undefined, testExclude: string[]): string[] {
  const excluded = new Set<string>(LEGACY_VITEST_DEFAULT_EXCLUDES);
  const pkgRel = repoRelativePath(repoRoot, cwd)?.replace(/\/+$/, '') ?? '';
  for (const raw of testExclude) {
    let pat = normalizePosix(raw).replace(/\/+$/, '');
    if (!pat) continue;
    if (pkgRel) {
      if (pat === pkgRel) {
        excluded.add('**/*');
        continue;
      }
      if (pat.startsWith(`${pkgRel}/`)) {
        pat = pat.slice(pkgRel.length + 1);
      }
    }
    excluded.add(pat);
    if (!pat.endsWith('/**') && !pat.endsWith('*')) {
      excluded.add(`${pat}/**`);
    }
  }
  return [...excluded];
}

export class VitestAdapter implements RunnerAdapter {
  readonly name = 'vitest' as const;
  private vitest: Vitest | null = null;
  private setupTmpDir: string | null = null;
  private specByFile = new Map<string, TestSpecification>();
  private testDurationsMs = new Map<string, number>();
  private maxBaselineHitCount = 0;
  private activePlan: SchemataPlan | null = null;
  private activeCwd = '';
  private activeRepoRoot?: string;
  private activeTestExclude?: string[];
  // Legacy Vitest 1.x/2.x CLI schemata fallback (enables global mutaprobe without global vitest peer dep)
  private cliFallback: { command: string; prefixArgs: string[] } | null = null;
  private cliFallbackConfigPath: string | null = null;
  private cliFallbackBaselineMs = 1500;
  private cliFallbackMaxHits = 0;

  async detect(cwd: string): Promise<boolean> {
    return detectVitest(cwd);
  }

  private ensureSetupTmpDir(): string {
    if (!this.setupTmpDir) {
      let tmpBase = os.tmpdir();
      try {
        tmpBase = fs.realpathSync(tmpBase);
      } catch {
        // keep os.tmpdir()
      }
      this.setupTmpDir = fs.mkdtempSync(path.join(tmpBase, 'mutaprobe-vitest-'));
      try {
        fs.chmodSync(this.setupTmpDir, 0o700);
      } catch {
        // non-POSIX filesystem
      }
    }
    return this.setupTmpDir;
  }

  private createTempSetupFile(vitestImportSpecifier: string): string {
    const dir = this.ensureSetupTmpDir();
    const setupPath = path.join(dir, 'vitest-setup.mjs');
    fs.writeFileSync(setupPath, buildVitestSetupSource(vitestImportSpecifier));
    return setupPath;
  }

  private async runLegacyCliBaseline(
    plan: SchemataPlan,
    cwd: string,
    stopAt: string | undefined,
    startMs: number,
    testExclude?: string[],
  ): Promise<BaselineResult> {
    const cli = findLocalVitestCli(cwd, stopAt);
    if (!cli) {
      throw new Error('Vitest >=3.0.0 runtime unavailable and local node_modules/vitest not found.');
    }
    const dir = this.ensureSetupTmpDir();
    const planMap: Record<string, string> = {};
    for (const [absPath, entry] of plan.filesByAbsPath.entries()) {
      planMap[path.resolve(absPath)] = entry.code;
      try {
        planMap[fs.realpathSync(absPath)] = entry.code;
      } catch {
        // ignore
      }
    }
    const planPath = path.join(dir, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify(planMap));

    const setupPath = path.join(dir, 'legacy-setup.mjs');
    fs.writeFileSync(
      setupPath,
      `import fs from 'node:fs';
const __mpHits = new Set();
const __mpHitsFile = process.env.MUTAPROBE_HITS_FILE || '';
globalThis.__MP_M__ = Number(process.env.MUTAPROBE_ACTIVE_ID || '0');
globalThis.__MP_LIM__ = Number(process.env.MUTAPROBE_HIT_LIMIT || '50000') || 50000;
globalThis.__MP_C__ = 0;
globalThis.__MP_BC__ = 0;
if (globalThis.__MP_M__ === 0 && __mpHitsFile) {
  process.on('exit', () => {
    if (globalThis.__MP_BC__ > 0) {
      try { fs.appendFileSync(__mpHitsFile, 'COUNT:' + globalThis.__MP_BC__ + '\\n'); } catch {}
    }
  });
}
globalThis.__MP_HIT__ = (id) => {
  if (!__mpHits.has(id)) {
    __mpHits.add(id);
    if (__mpHitsFile) {
      try { fs.appendFileSync(__mpHitsFile, id + '\\n'); } catch {}
    }
  }
};
`,
    );

    const hints = detectLegacyVitestHints(cwd);
    const configPath = path.join(dir, 'vitest.config.mjs');
    fs.writeFileSync(
      configPath,
      `import fs from 'node:fs';
import path from 'node:path';
const plan = Object.assign(Object.create(null), JSON.parse(fs.readFileSync(${JSON.stringify(planPath)}, 'utf8')));
export default {
  root: ${JSON.stringify(cwd)},
  plugins: [{
    name: 'mutaprobe:schemata',
    enforce: 'pre',
    load(id) {
      const clean = path.resolve(id.split('?')[0]);
      return plan[clean] ? { code: plan[clean] } : null;
    },
  }],
  server: { fs: { allow: [${JSON.stringify(cwd)}, ${JSON.stringify(dir)}] } },
  test: {
    watch: false,
    ${hints.environment ? `environment: ${JSON.stringify(hints.environment)},` : ''}
    ${hints.globals ? 'globals: true,' : ''}
    setupFiles: [${JSON.stringify(setupPath)}],
    ${testExclude && testExclude.length > 0 ? `exclude: ${JSON.stringify(buildLegacyVitestExclude(cwd, stopAt, testExclude))},` : ''}
    pool: 'forks',
    coverage: { enabled: false },
  },
};
`,
    );

    this.cliFallback = cli;
    this.cliFallbackConfigPath = configPath;
    this.cliFallbackMaxHits = 0;

    const hitsFile = path.join(dir, 'baseline-hits.log');
    const res = await spawnWithTimeout({
      command: cli.command,
      args: [...cli.prefixArgs, 'run', '--config', configPath, '--silent'],
      cwd,
      env: { MUTAPROBE_ACTIVE_ID: '0', MUTAPROBE_HITS_FILE: hitsFile },
      timeoutMs: 60_000,
    });
    this.cliFallbackBaselineMs = Math.max(500, res.durationMs);

    const hitMap = new Map<number, TestRef[]>();
    if (res.exitCode !== 0 || res.timedOut) {
      return {
        ok: false,
        durationMs: Math.round(performance.now() - startMs),
        hitMap,
        testDurationsMs: new Map(),
        errorMessage: (res.stderr || res.stdout).trim() || `Vitest baseline failed with exit ${res.exitCode}.`,
      };
    }

    if (fs.existsSync(hitsFile)) {
      const ids = new Set<number>();
      for (const rawLine of fs.readFileSync(hitsFile, 'utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('COUNT:')) {
          const c = Number(line.slice(6));
          if (Number.isFinite(c) && c > this.cliFallbackMaxHits) this.cliFallbackMaxHits = c;
          continue;
        }
        const n = Number(line);
        if (Number.isInteger(n) && n > 0) ids.add(n);
      }
      for (const id of ids) {
        hitMap.set(id, [{ file: 'vitest-suite', name: 'vitest-suite' }]);
      }
    }

    return {
      ok: true,
      durationMs: Math.round(performance.now() - startMs),
      hitMap,
      testDurationsMs: new Map([['vitest-suite', this.cliFallbackBaselineMs]]),
    };
  }

  private async runLegacyCliMutant(
    mutant: MutantSite,
    coveringTests: TestRef[],
    options: RunnerOptions,
  ): Promise<MutantOutcome> {
    const startMs = performance.now();
    const timeoutMs = Math.max(
      options.minTimeoutMs ?? 3000,
      Math.ceil(this.cliFallbackBaselineMs * (options.timeoutMultiplier ?? 5)),
    );
    const hitLimit = String(Math.max(50000, this.cliFallbackMaxHits * 5));
    const res = await spawnWithTimeout({
      command: this.cliFallback!.command,
      args: [...this.cliFallback!.prefixArgs, 'run', '--config', this.cliFallbackConfigPath!, '--bail=1', '--silent'],
      cwd: this.activeCwd,
      env: { MUTAPROBE_ACTIVE_ID: String(mutant.id), MUTAPROBE_HITS_FILE: '', MUTAPROBE_HIT_LIMIT: hitLimit },
      timeoutMs,
    });
    const durationMs = Math.round(performance.now() - startMs);
    const file = coveringTests[0]?.file ?? '';
    const killedBy = file ? { file, name: file } : undefined;
    if (res.timedOut || (res.exitCode !== 0 && /__MP_HIT_LIMIT__/.test(res.stderr + res.stdout))) {
      return { mutant, status: 'KILLED_TIMEOUT', killedBy, coveringTests, durationMs };
    }
    if (res.exitCode !== 0) {
      return { mutant, status: 'KILLED', killedBy, coveringTests, durationMs };
    }
    return { mutant, status: 'SURVIVED', coveringTests, durationMs };
  }

  private async bootVitest(
    plan: SchemataPlan,
    cwd: string,
    repoRoot?: string,
    testExclude?: string[],
  ): Promise<TestSpecification[]> {
    const { mod, vitestImportSpecifier } = await loadVitestNode(cwd);
    const { createVitest } = mod;
    const setupFile = this.createTempSetupFile(vitestImportSpecifier);

    const filesByAbs = new Map<string, { code: string; map: string }>();
    for (const [absPath, entry] of plan.filesByAbsPath.entries()) {
      const payload = { code: entry.code, map: entry.map };
      filesByAbs.set(path.resolve(absPath), payload);
      try {
        filesByAbs.set(fs.realpathSync(absPath), payload);
      } catch {
        // ignore if symlink cannot be resolved
      }
    }

    const prePlugin = {
      name: 'mutaprobe:schemata',
      enforce: 'pre' as const,
      load(id: string) {
        const cleanId = path.resolve(id.split('?')[0]);
        const schemata = filesByAbs.get(cleanId);
        return schemata ? { code: schemata.code, map: schemata.map } : null;
      },
    };

    const noopReporter = { onInit() {}, onFinished() {} };
    const vitestOpts = {
      root: cwd,
      watch: false,
      bail: 0,
      coverage: { enabled: false },
      typecheck: { enabled: false },
      reporters: [noopReporter as any],
      silent: true,
      onConsoleLog: () => false,
      pool: prefersForksPool(cwd) ? ('forks' as const) : ('threads' as const),
      minWorkers: 1,
      maxWorkers: 1,
      related: [...filesByAbs.keys()],
    };
    let realCwd = cwd;
    try {
      realCwd = fs.realpathSync(cwd);
    } catch {
      // ignore
    }
    const viteOverrides = {
      plugins: [prePlugin],
      server: { fs: { allow: [cwd, realCwd, path.dirname(setupFile)] } },
    };

    let vitest: Vitest;
    try {
      vitest = await createVitest('test', vitestOpts, viteOverrides);
    } catch {
      vitest = await createVitest('test', { ...vitestOpts, config: false }, viteOverrides);
    }

    this.vitest = vitest;
    vitest.provide('mutaprobeActiveMutant' as never, 0 as never);
    vitest.provide('mutaprobeHitLimit' as never, 0 as never);

    for (const project of vitest.projects) {
      project.provide('mutaprobeActiveMutant' as never, 0 as never);
      project.provide('mutaprobeHitLimit' as never, 0 as never);
      const existing = Array.isArray(project.config.setupFiles)
        ? project.config.setupFiles
        : project.config.setupFiles
          ? [project.config.setupFiles]
          : [];
      project.config.setupFiles = [setupFile, ...existing];
    }

    if (typeof (vitest as any).standalone === 'function') {
      await (vitest as any).standalone();
    } else {
      await vitest.init();
    }

    const filterExcluded = (list: TestSpecification[]): TestSpecification[] => {
      if (!testExclude || testExclude.length === 0) return list;
      let realRepoRoot = repoRoot ? path.resolve(repoRoot) : undefined;
      if (realRepoRoot) {
        try {
          realRepoRoot = fs.realpathSync(realRepoRoot);
        } catch {
          // keep resolved repoRoot
        }
      }
      const resolvedCwd = path.resolve(cwd);
      const resolvedRepoRoot = repoRoot ? path.resolve(repoRoot) : undefined;
      return list.filter((spec) => {
        const resolvedSpec = path.resolve(spec.moduleId);
        let realSpec = resolvedSpec;
        try {
          realSpec = fs.realpathSync(resolvedSpec);
        } catch {
          // keep resolvedSpec
        }
        const rel = path.relative(realCwd, realSpec);
        const repoRel = realRepoRoot ? path.relative(realRepoRoot, realSpec) : undefined;
        if (isTestExcluded(rel, testExclude, repoRel)) return false;
        const rawRel = path.relative(resolvedCwd, resolvedSpec);
        if (!rawRel.startsWith('..') && !path.isAbsolute(rawRel)) {
          const rawRepoRel = resolvedRepoRoot ? path.relative(resolvedRepoRoot, resolvedSpec) : undefined;
          const containedRepoRel =
            rawRepoRel && !rawRepoRel.startsWith('..') && !path.isAbsolute(rawRepoRel) ? rawRepoRel : undefined;
          if (isTestExcluded(rawRel, testExclude, containedRepoRel)) return false;
        }
        return true;
      });
    };

    let specs = filterExcluded(await vitest.getRelevantTestSpecifications());
    if (specs.length === 0) {
      specs = filterExcluded(await vitest.globTestSpecifications());
    }
    this.specByFile.clear();
    for (const spec of specs) {
      this.specByFile.set(path.resolve(spec.moduleId), spec);
    }
    return specs;
  }

  private async closeWithTimeout(instance: Vitest, timeoutMs = 1500): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        instance.close().catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async runBaseline(plan: SchemataPlan, options: RunnerOptions): Promise<BaselineResult> {
    const startMs = performance.now();
    const { cwd } = options;
    this.activePlan = plan;
    this.activeCwd = cwd;
    this.activeRepoRoot = options.repoRoot;
    this.activeTestExclude = options.testExclude;
    this.cliFallback = null;
    this.cliFallbackConfigPath = null;

    let specs: TestSpecification[];
    try {
      specs = await this.bootVitest(plan, cwd, options.repoRoot, options.testExclude);
    } catch (bootErr) {
      // Automatically fall back to local Vitest 1.x/2.x CLI schemata runner when Vitest 3+ Node API is unavailable
      if (findLocalVitestCli(cwd, options.repoRoot)) {
        return this.runLegacyCliBaseline(plan, cwd, options.repoRoot, startMs, options.testExclude);
      }
      throw bootErr;
    }
    const vitest = this.vitest!;

    if (specs.length === 0) {
      return {
        ok: false,
        durationMs: Math.round(performance.now() - startMs),
        hitMap: new Map(),
        testDurationsMs: new Map(),
        errorMessage: 'No Vitest test files found in repository.',
      };
    }

    const savedExitCode = process.exitCode;
    let runResult;
    try {
      runResult = await vitest.runTestSpecifications(specs, true);
    } finally {
      process.exitCode = savedExitCode;
    }

    const hitMap = new Map<number, TestRef[]>();
    const hitDedup = new Map<number, Set<string>>();
    this.testDurationsMs.clear();
    this.maxBaselineHitCount = 0;

    let baselineOk = runResult.unhandledErrors.length === 0;
    const failedTests: string[] = [];
    const moduleErrors: string[] = [];

    for (const mod of runResult.testModules) {
      const modFile = path.resolve(mod.moduleId);
      if (!mod.ok()) {
        baselineOk = false;
        const errs = typeof mod.errors === 'function' ? mod.errors() : [];
        for (const e of errs) {
          moduleErrors.push(String((e as any)?.message ?? e));
        }
      }
      for (const testCase of mod.children.allTests()) {
        const res = testCase.result();
        if (res.state === 'failed') {
          baselineOk = false;
          failedTests.push(`${path.relative(cwd, modFile)} > ${testCase.fullName}`);
        }
        const refName = testCase.fullName || testCase.name;
        const dur = testCase.diagnostic()?.duration ?? 50;
        this.testDurationsMs.set(makeTestKey(modFile, refName), dur);

        const meta = testCase.meta() as Record<string, unknown>;
        if (typeof meta.mutaprobeHitCount === 'number' && meta.mutaprobeHitCount > this.maxBaselineHitCount) {
          this.maxBaselineHitCount = meta.mutaprobeHitCount;
        }
        const hits = meta.mutaprobeHits;
        if (Array.isArray(hits)) {
          for (const rawId of hits) {
            if (typeof rawId !== 'number') continue;
            let seen = hitDedup.get(rawId);
            if (!seen) {
              seen = new Set<string>();
              hitDedup.set(rawId, seen);
            }
            const key = makeTestKey(modFile, refName);
            if (!seen.has(key)) {
              seen.add(key);
              const refs = hitMap.get(rawId) ?? [];
              refs.push({ file: modFile, name: refName });
              hitMap.set(rawId, refs);
            }
          }
        }
      }
    }

    return {
      ok: baselineOk,
      durationMs: Math.round(performance.now() - startMs),
      hitMap,
      testDurationsMs: new Map(this.testDurationsMs),
      errorMessage: baselineOk
        ? undefined
        : failedTests.length > 0
          ? `Baseline test failure(s): ${failedTests.slice(0, 3).join('; ')}`
          : moduleErrors.length > 0
            ? `Baseline module error: ${moduleErrors.slice(0, 2).join('; ')}`
            : runResult.unhandledErrors.length > 0
              ? `Baseline unhandled error: ${String((runResult.unhandledErrors[0] as any)?.message ?? runResult.unhandledErrors[0])}`
              : 'Baseline test run had unhandled errors.',
    };
  }

  async runMutant(
    mutant: MutantSite,
    coveringTests: TestRef[],
    options: RunnerOptions,
  ): Promise<MutantOutcome> {
    if (!this.activePlan) {
      throw new Error('VitestAdapter.runBaseline must be called before runMutant.');
    }
    if (coveringTests.length === 0) {
      return { mutant, status: 'NO_COVERAGE', coveringTests: [], durationMs: 0 };
    }

    if (this.cliFallback && this.cliFallbackConfigPath) {
      return this.runLegacyCliMutant(mutant, coveringTests, options);
    }

    // Lazily reboot warm Vitest instance if a previous mutant wedged the worker via timeout
    if (!this.vitest) {
      await this.bootVitest(this.activePlan, this.activeCwd, this.activeRepoRoot, this.activeTestExclude);
    }

    const startMs = performance.now();
    const vitest = this.vitest!;

    const testsByFile = new Map<string, { spec: TestSpecification; tests: TestRef[]; estMs: number }>();
    for (const ref of coveringTests) {
      const absFile = path.resolve(ref.file);
      const spec = this.specByFile.get(absFile);
      if (!spec) continue;
      let bucket = testsByFile.get(absFile);
      if (!bucket) {
        bucket = { spec, tests: [], estMs: 0 };
        testsByFile.set(absFile, bucket);
      }
      bucket.tests.push(ref);
      bucket.estMs += this.testDurationsMs.get(makeTestKey(absFile, ref.name)) ?? 50;
    }

    const orderedBuckets = [...testsByFile.values()].sort((a, b) => a.estMs - b.estMs);
    if (orderedBuckets.length === 0) {
      return { mutant, status: 'NO_COVERAGE', coveringTests, durationMs: 0 };
    }

    const hitLimit = Math.max(50000, this.maxBaselineHitCount * 5);
    vitest.provide('mutaprobeActiveMutant' as never, mutant.id as never);
    vitest.provide('mutaprobeHitLimit' as never, hitLimit as never);
    for (const project of vitest.projects) {
      project.provide('mutaprobeActiveMutant' as never, mutant.id as never);
      project.provide('mutaprobeHitLimit' as never, hitLimit as never);
    }

    const multiplier = options.timeoutMultiplier ?? 5;
    const minTimeoutMs = options.minTimeoutMs ?? 3000;
    const savedExitCode = process.exitCode;
    let totalExecuted = 0;

    try {
      for (const bucket of orderedBuckets) {
        const timeoutMs = Math.max(minTimeoutMs, Math.ceil(bucket.estMs * multiplier));
        const names = bucket.tests
          .map((t) => (t.name.includes(' > ') ? t.name.slice(t.name.lastIndexOf(' > ') + 3) : t.name))
          .filter(Boolean);
        const pattern =
          names.length > 0 && names.length <= 20
            ? new RegExp(names.map((n) => escapeRegExp(n)).join('|'))
            : undefined;

        for (const project of vitest.projects) {
          project.config.testNamePattern = pattern;
          project.config.bail = 1;
          project.config.testTimeout = timeoutMs;
        }

        vitest.state.clearErrors();
        const fileId = path.resolve(bucket.spec.moduleId);
        let timedOut = false;
        let timer: NodeJS.Timeout | undefined;
        const runPromise = vitest.runTestSpecifications([bucket.spec], false);
        const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            void vitest.cancelCurrentRun('keyboard-input');
            resolve('TIMEOUT');
          }, timeoutMs + 2000);
        });

        const outcome = await Promise.race([runPromise, timeoutPromise]);
        if (timer) clearTimeout(timer);

        const durationMs = Math.round(performance.now() - startMs);
        if (timedOut || outcome === 'TIMEOUT') {
          // Suppress late rejection from cancelled runPromise after closing wedged worker
          runPromise.catch(() => {});
          // Tear down wedged worker so the next mutant gets a clean warm instance
          const wedged = this.vitest;
          this.vitest = null;
          if (wedged) await this.closeWithTimeout(wedged, 500);
          return {
            mutant,
            status: 'KILLED_TIMEOUT',
            killedBy: { file: fileId, name: fileId },
            coveringTests,
            durationMs,
          };
        }
        if (outcome.unhandledErrors.length > 0) {
          return {
            mutant,
            status: 'KILLED',
            killedBy: { file: fileId, name: fileId },
            coveringTests,
            durationMs,
          };
        }

        for (const mod of outcome.testModules) {
          if (path.resolve(mod.moduleId) !== fileId) continue;
          for (const tc of mod.children.allTests()) {
            const res = tc.result();
            if (res.state === 'passed' || res.state === 'failed') totalExecuted += 1;
            if (res.state === 'failed') {
              const isTimeoutErr = res.errors?.some((e) =>
                /__MP_HIT_LIMIT__|timed out|timeout/i.test(String(e.message ?? '')),
              );
              return {
                mutant,
                status: isTimeoutErr ? 'KILLED_TIMEOUT' : 'KILLED',
                killedBy: { file: fileId, name: tc.fullName },
                coveringTests,
                durationMs,
              };
            }
          }
          if (!mod.ok()) {
            return {
              mutant,
              status: 'KILLED',
              killedBy: { file: fileId, name: fileId },
              coveringTests,
              durationMs,
            };
          }
        }
      }

      return {
        mutant,
        status: totalExecuted > 0 ? 'SURVIVED' : 'INCONCLUSIVE',
        coveringTests,
        durationMs: Math.round(performance.now() - startMs),
      };
    } finally {
      process.exitCode = savedExitCode;
    }
  }

  async dispose(): Promise<void> {
    if (this.vitest) {
      const v = this.vitest;
      this.vitest = null;
      await this.closeWithTimeout(v, 1500);
    }
    if (this.setupTmpDir && fs.existsSync(this.setupTmpDir)) {
      fs.rmSync(this.setupTmpDir, { recursive: true, force: true });
    }
    this.setupTmpDir = null;
  }
}
