import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Vitest, TestSpecification } from 'vitest/node';
import type {
  BaselineResult,
  MutantOutcome,
  MutantSite,
  SchemataPlan,
  TestRef,
} from '../core/types.js';
import { detectVitest, type RunnerAdapter, type RunnerOptions } from './adapter.js';

function resolveSetupFilePath(): string {
  const selfPath = fileURLToPath(import.meta.url);
  const ext = path.extname(selfPath);
  return fileURLToPath(new URL(`./vitest-setup${ext}`, import.meta.url));
}

async function loadVitestNode(cwd: string): Promise<typeof import('vitest/node')> {
  try {
    const req = createRequire(path.join(cwd, 'package.json'));
    const resolved = req.resolve('vitest/node');
    return (await import(pathToFileURL(resolved).href)) as typeof import('vitest/node');
  } catch {
    return await import('vitest/node');
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeTestKey(file: string, name: string): string {
  return `${file}::${name}`;
}

export class VitestAdapter implements RunnerAdapter {
  readonly name = 'vitest' as const;
  private vitest: Vitest | null = null;
  private specByFile = new Map<string, TestSpecification>();
  private testDurationsMs = new Map<string, number>();

  async detect(cwd: string): Promise<boolean> {
    return detectVitest(cwd);
  }

  async runBaseline(plan: SchemataPlan, options: RunnerOptions): Promise<BaselineResult> {
    const startMs = performance.now();
    const { cwd } = options;
    const setupFile = resolveSetupFilePath();
    const { createVitest } = await loadVitestNode(cwd);

    // Build lookup by normalized absolute path
    const filesByAbs = new Map<string, { code: string; map: string }>();
    for (const [absPath, entry] of plan.filesByAbsPath.entries()) {
      filesByAbs.set(path.resolve(absPath), { code: entry.code, map: entry.map });
    }

    const prePlugin = {
      name: 'mutaprobe:schemata',
      enforce: 'pre' as const,
      transform(code: string, id: string) {
        const cleanId = path.resolve(id.split('?')[0]);
        const schemata = filesByAbs.get(cleanId);
        if (!schemata) return null;
        return {
          code: schemata.code,
          map: schemata.map,
        };
      },
    };

    const noopReporter = {
      onInit() {},
      onFinished() {},
    };

    const vitest = await createVitest(
      'test',
      {
        root: cwd,
        watch: false,
        bail: 0,
        coverage: { enabled: false },
        reporters: [noopReporter as any],
        silent: true,
        onConsoleLog: () => false,
        pool: 'threads',
        maxWorkers: 1,
        minWorkers: 1,
      },
      {
        plugins: [prePlugin],
        server: {
          fs: {
            allow: [cwd, path.dirname(setupFile)],
          },
        },
      },
    );

    this.vitest = vitest;
    vitest.provide('mutaprobeActiveMutant' as never, 0 as never);

    for (const project of vitest.projects) {
      project.provide('mutaprobeActiveMutant' as never, 0 as never);
      const existing = Array.isArray(project.config.setupFiles)
        ? project.config.setupFiles
        : project.config.setupFiles
          ? [project.config.setupFiles]
          : [];
      project.config.setupFiles = [setupFile, ...existing];
    }

    await vitest.init();

    const specs = await vitest.globTestSpecifications();
    this.specByFile.clear();
    for (const spec of specs) {
      this.specByFile.set(path.resolve(spec.moduleId), spec);
    }

    if (specs.length === 0) {
      return {
        ok: false,
        durationMs: Math.round(performance.now() - startMs),
        hitMap: new Map(),
        testDurationsMs: new Map(),
        errorMessage: 'No Vitest test files found in repository.',
      };
    }

    const runResult = await vitest.runTestSpecifications(specs, true);
    const hitMap = new Map<number, TestRef[]>();
    const hitDedup = new Map<number, Set<string>>();
    this.testDurationsMs.clear();

    let baselineOk = runResult.unhandledErrors.length === 0;
    const failedTests: string[] = [];

    for (const mod of runResult.testModules) {
      const modFile = path.resolve(mod.moduleId);
      if (!mod.ok()) {
        baselineOk = false;
      }
      for (const testCase of mod.children.allTests()) {
        const res = testCase.result();
        if (res.state === 'failed') {
          baselineOk = false;
          failedTests.push(`${path.relative(cwd, modFile)} > ${testCase.fullName}`);
        }
        const dur = testCase.diagnostic()?.duration ?? 50;
        this.testDurationsMs.set(makeTestKey(modFile, testCase.name), dur);

        const meta = testCase.meta() as Record<string, unknown>;
        const hits = meta.mutaprobeHits;
        if (Array.isArray(hits)) {
          for (const rawId of hits) {
            if (typeof rawId !== 'number') continue;
            let seen = hitDedup.get(rawId);
            if (!seen) {
              seen = new Set<string>();
              hitDedup.set(rawId, seen);
            }
            const key = makeTestKey(modFile, testCase.name);
            if (!seen.has(key)) {
              seen.add(key);
              const refs = hitMap.get(rawId) ?? [];
              refs.push({ file: modFile, name: testCase.name });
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
          : 'Baseline test run had unhandled errors.',
    };
  }

  async runMutant(
    mutant: MutantSite,
    coveringTests: TestRef[],
    options: RunnerOptions,
  ): Promise<MutantOutcome> {
    if (!this.vitest) {
      throw new Error('VitestAdapter.runBaseline must be called before runMutant.');
    }
    if (coveringTests.length === 0) {
      return {
        mutant,
        status: 'NO_COVERAGE',
        coveringTests: [],
        durationMs: 0,
      };
    }

    const startMs = performance.now();
    const vitest = this.vitest;

    // Collect distinct TestSpecifications covering this mutant
    const coveringFiles = [...new Set(coveringTests.map((t) => path.resolve(t.file)))];
    const specs: TestSpecification[] = [];
    for (const f of coveringFiles) {
      const spec = this.specByFile.get(f);
      if (spec) specs.push(spec);
    }
    if (specs.length === 0) {
      return {
        mutant,
        status: 'NO_COVERAGE',
        coveringTests,
        durationMs: 0,
      };
    }

    // Compute adaptive timeout from baseline covering test durations
    const multiplier = options.timeoutMultiplier ?? 5;
    const minTimeoutMs = options.minTimeoutMs ?? 3000;
    let baselineSumMs = 0;
    for (const ref of coveringTests) {
      baselineSumMs += this.testDurationsMs.get(makeTestKey(path.resolve(ref.file), ref.name)) ?? 50;
    }
    const timeoutMs = Math.max(minTimeoutMs, Math.ceil(baselineSumMs * multiplier));

    // Narrow execution to exact covering test names with fail-fast bail=1
    const pattern = new RegExp(
      coveringTests.map((t) => escapeRegExp(t.name)).join('|'),
    );
    vitest.provide('mutaprobeActiveMutant' as never, mutant.id as never);
    for (const project of vitest.projects) {
      project.provide('mutaprobeActiveMutant' as never, mutant.id as never);
      project.config.testNamePattern = pattern;
      project.config.bail = 1;
      project.config.testTimeout = timeoutMs;
    }

    const savedExitCode = process.exitCode;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      vitest.state.clearErrors();
      const coveringFileSet = new Set(coveringFiles);
      const runPromise = vitest.runTestSpecifications(specs, false);
      const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          void vitest.cancelCurrentRun('keyboard-input');
          resolve('TIMEOUT');
        }, timeoutMs + 500);
      });

      const outcome = await Promise.race([runPromise, timeoutPromise]);
      if (timer) clearTimeout(timer);

      const durationMs = Math.round(performance.now() - startMs);
      if (timedOut || outcome === 'TIMEOUT') {
        return {
          mutant,
          status: 'KILLED_TIMEOUT',
          coveringTests,
          durationMs,
        };
      }

      if (outcome.unhandledErrors.length > 0) {
        return {
          mutant,
          status: 'KILLED',
          coveringTests,
          durationMs,
        };
      }

      let executedTests = 0;
      for (const mod of outcome.testModules) {
        if (!coveringFileSet.has(path.resolve(mod.moduleId))) continue;
        for (const tc of mod.children.allTests()) {
          const res = tc.result();
          if (res.state === 'passed' || res.state === 'failed') {
            executedTests += 1;
          }
          if (res.state === 'failed') {
            const isTimeoutErr = res.errors?.some((e) =>
              /timed out|timeout/i.test(String(e.message ?? '')),
            );
            return {
              mutant,
              status: isTimeoutErr ? 'KILLED_TIMEOUT' : 'KILLED',
              killedBy: { file: path.resolve(mod.moduleId), name: tc.fullName },
              coveringTests,
              durationMs,
            };
          }
        }
        if (!mod.ok()) {
          return {
            mutant,
            status: 'KILLED',
            coveringTests,
            durationMs,
          };
        }
      }

      return {
        mutant,
        status: executedTests > 0 ? 'SURVIVED' : 'INCONCLUSIVE',
        coveringTests,
        durationMs,
      };
    } finally {
      if (timer) clearTimeout(timer);
      process.exitCode = savedExitCode;
    }
  }

  async dispose(): Promise<void> {
    if (this.vitest) {
      const v = this.vitest;
      this.vitest = null;
      await v.close();
    }
  }
}
