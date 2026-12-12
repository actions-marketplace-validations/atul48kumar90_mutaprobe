import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectRunner, runCheck } from '../src/index.js';

function makeTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# tmp\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

const hasBun = (() => {
  try {
    const res = spawnSync('bun', ['--version'], { stdio: 'ignore' });
    return res.status === 0;
  } catch {
    return false;
  }
})();

describe('multi-runner schemata adapters (node:test, bun, jest)', () => {
  it('auto-detects node:test, transpiles TS schemata in memory, catches surviving mutant, and passes when fixed', async () => {
    const dir = makeTempGitRepo('mutaprobe-node-');
    try {
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'node-app', type: 'module', scripts: { test: 'node --test' } }),
      );
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });

      const srcCode = [
        'export function canAccess(role: string, banned: boolean): boolean {',
        '  if (banned) {',
        '    return false;',
        '  }',
        "  return role === 'admin';",
        '}',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(dir, 'src/auth.ts'), srcCode);

      fs.writeFileSync(
        path.join(dir, 'tests/auth.test.ts'),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { canAccess } from '../src/auth.js';",
          '',
          "test('allows active admin', () => {",
          "  assert.equal(canAccess('admin', false), true);",
          '});',
          '',
        ].join('\n'),
      );

      expect(await detectRunner(dir)).toBe('node');

      const weakReport = await runCheck({ cwd: dir, strict: true });
      expect(weakReport.verdict).toBe('FAIL');
      expect(weakReport.mutantsTested).toBeGreaterThan(0);
      expect(
        weakReport.outcomes.some(
          (o) =>
            (o.status === 'SURVIVED' || o.status === 'NO_COVERAGE') &&
            o.mutant.operatorId === 'EARLY_RETURN_DROP',
        ),
      ).toBe(true);
      // Verify source file on disk remained untouched
      expect(fs.readFileSync(path.join(dir, 'src/auth.ts'), 'utf8')).toBe(srcCode);

      // Add complete tests covering banned and non-admin
      fs.writeFileSync(
        path.join(dir, 'tests/auth.test.ts'),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { canAccess } from '../src/auth.js';",
          '',
          "test('allows active admin and rejects banned or guest', () => {",
          "  assert.equal(canAccess('admin', false), true);",
          "  assert.equal(canAccess('admin', true), false);",
          "  assert.equal(canAccess('guest', false), false);",
          '});',
          '',
        ].join('\n'),
      );

      const strongReport = await runCheck({ cwd: dir, strict: true });
      expect(strongReport.verdict).toBe('PASS');
      expect(strongReport.truthScore).toBe(100);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasBun)(
    'auto-detects bun test, loads TS schemata via Bun.plugin, catches gaps, and passes when fixed',
    async () => {
      const dir = makeTempGitRepo('mutaprobe-bun-');
      try {
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ name: 'bun-app', type: 'module', scripts: { test: 'bun test' } }),
        );
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });

        const srcCode = [
          'export function applyFee(amount: number, waive: boolean): number {',
          '  if (waive) {',
          '    return amount;',
          '  }',
          '  return amount + 5;',
          '}',
          '',
        ].join('\n');
        fs.writeFileSync(path.join(dir, 'src/fee.ts'), srcCode);

        fs.writeFileSync(
          path.join(dir, 'tests/fee.test.ts'),
          [
            "import { describe, it, expect } from 'bun:test';",
            "import { applyFee } from '../src/fee.ts';",
            '',
            "describe('fee', () => {",
            "  it('adds fee when not waived', () => {",
            '    expect(applyFee(10, false)).toBe(15);',
            '  });',
            '});',
            '',
          ].join('\n'),
        );

        expect(await detectRunner(dir)).toBe('bun');

        const weakReport = await runCheck({ cwd: dir, strict: true });
        expect(weakReport.verdict).toBe('FAIL');
        expect(
          weakReport.outcomes.some(
            (o) => o.status === 'NO_COVERAGE' && o.mutant.operatorId === 'EARLY_RETURN_DROP',
          ),
        ).toBe(true);
        expect(fs.readFileSync(path.join(dir, 'src/fee.ts'), 'utf8')).toBe(srcCode);

        fs.writeFileSync(
          path.join(dir, 'tests/fee.test.ts'),
          [
            "import { describe, it, expect } from 'bun:test';",
            "import { applyFee } from '../src/fee.ts';",
            '',
            "describe('fee', () => {",
            "  it('adds fee unless waived', () => {",
            '    expect(applyFee(10, false)).toBe(15);',
            '    expect(applyFee(10, true)).toBe(10);',
            '  });',
            '});',
            '',
          ].join('\n'),
        );

        const strongReport = await runCheck({ cwd: dir, strict: true });
        expect(strongReport.verdict).toBe('PASS');
        expect(strongReport.truthScore).toBe(100);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('auto-detects Jest and wires wrapper config, TS transformer, setup hits, and mutant execution', async () => {
    const dir = makeTempGitRepo('mutaprobe-jest-');
    try {
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'jest-app', scripts: { test: 'jest' }, devDependencies: { jest: '^29.0.0' } }),
      );
      fs.writeFileSync(
        path.join(dir, 'jest.config.cjs'),
        'module.exports = { testEnvironment: "node" };\n',
      );
      fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });

      // Minimal Jest CLI harness that exercises wrapper jest.config.cjs, setupFilesAfterEnv, and transform
      const fakeJestPath = path.join(dir, 'node_modules', '.bin', 'jest');
      fs.writeFileSync(
        fakeJestPath,
        [
          '#!/usr/bin/env node',
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          'const Module = require("node:module");',
          'const args = process.argv.slice(2);',
          'const cfgIdx = args.indexOf("--config");',
          'const cfg = require(args[cfgIdx + 1]);',
          'for (const setup of cfg.setupFilesAfterEnv || []) require(setup);',
          'const transformerPath = Object.values(cfg.transform)[0];',
          'const transformer = require(transformerPath);',
          'const origLoad = Module._extensions[".ts"];',
          'Module._extensions[".ts"] = function (mod, filename) {',
          '  const raw = fs.readFileSync(filename, "utf8");',
          '  const res = transformer.process(raw, filename, {});',
          '  mod._compile(res.code, filename);',
          '};',
          'const testFile = path.resolve(process.cwd(), args[args.length - 1]);',
          'try { require(testFile); } catch (err) { console.error(err); process.exit(1); }',
          '',
        ].join('\n'),
      );
      fs.chmodSync(fakeJestPath, 0o755);

      fs.writeFileSync(
        path.join(dir, 'src', 'discount.ts'),
        [
          'export function getDiscount(vip: boolean): number {',
          '  if (vip) {',
          '    return 20;',
          '  }',
          '  return 0;',
          '}',
          '',
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(dir, 'tests', 'discount.test.ts'),
        [
          'const assert = require("node:assert/strict");',
          'const { getDiscount } = require("../src/discount.ts");',
          'assert.equal(getDiscount(true), 20);',
          'assert.equal(getDiscount(false), 0);',
          '',
        ].join('\n'),
      );

      expect(await detectRunner(dir)).toBe('jest');
      const report = await runCheck({ cwd: dir, strict: true });
      expect(report.verdict).toBe('PASS');
      expect(report.truthScore).toBe(100);
      expect(report.mutantsTested).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles CommonJS node:test packages using directory require and skips helper/fixture files', async () => {
    const dir = makeTempGitRepo('mutaprobe-node-cjs-');
    try {
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'cjs-app', main: 'index.js', scripts: { test: 'node --test' } }),
      );
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'fixtures', 'fails', 'test'), { recursive: true });

      fs.writeFileSync(
        path.join(dir, 'index.js'),
        [
          'module.exports = function isAllowed(role) {',
          "  if (role !== 'admin') return false;",
          '  return true;',
          '};',
          '',
        ].join('\n'),
      );
      // Helper file inside test/ without .test.js suffix and failing fixture test inside fixtures/ must be skipped
      fs.writeFileSync(path.join(dir, 'test', 'helper.js'), 'module.exports = { admin: "admin" };\n');
      fs.writeFileSync(
        path.join(dir, 'fixtures', 'fails', 'test', 'broken.test.js'),
        "const test = require('node:test'); const assert = require('node:assert/strict'); test('always fails', () => { assert.equal(1, 2); });\n",
      );
      fs.writeFileSync(
        path.join(dir, 'test', 'index.test.js'),
        [
          "const test = require('node:test');",
          "const assert = require('node:assert/strict');",
          "const isAllowed = require('../');",
          "const { admin } = require('./helper');",
          "test('checks role via directory require', () => {",
          '  assert.equal(isAllowed(admin), true);',
          "  assert.equal(isAllowed('guest'), false);",
          '});',
          '',
        ].join('\n'),
      );

      expect(await detectRunner(dir)).toBe('node');
      const report = await runCheck({ cwd: dir, strict: true });
      expect(report.verdict).toBe('PASS');
      expect(report.truthScore).toBe(100);
      expect(report.mutantsTested).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
