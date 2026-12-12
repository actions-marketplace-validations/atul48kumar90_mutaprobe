import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isSupportedCodeFile,
  isTestFile,
  parseUnifiedDiff,
  sliceGitDiff,
} from '../../src/core/diff-slicer.js';

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutaprobe-diff-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  return dir;
}

describe('diff-slicer', () => {
  it('classifies test files vs source files and ignores unsupported extensions', () => {
    expect(isTestFile('src/auth.test.ts')).toBe(true);
    expect(isTestFile('src/__tests__/cart.tsx')).toBe(true);
    expect(isTestFile('src/pricing.spec.js')).toBe(true);
    expect(isTestFile('src/auth.ts')).toBe(false);

    expect(isSupportedCodeFile('src/auth.ts')).toBe(true);
    expect(isSupportedCodeFile('src/types.d.ts')).toBe(false);
    expect(isSupportedCodeFile('dist/auth.js')).toBe(false);
    expect(isSupportedCodeFile('README.md')).toBe(false);
  });

  it('parses unified -U0 hunks into added line numbers and removed lines', () => {
    const raw = [
      'diff --git a/src/pricing.ts b/src/pricing.ts',
      'index 111..222 100644',
      '--- a/src/pricing.ts',
      '+++ b/src/pricing.ts',
      '@@ -10,1 +10,3 @@ export function discount() {',
      '-  return price;',
      '+  if (price >= 100) {',
      '+    return price * 0.9;',
      '+  }',
      'diff --git a/src/pricing.test.ts b/src/pricing.test.ts',
      'index 333..444 100644',
      '--- a/src/pricing.test.ts',
      '+++ b/src/pricing.test.ts',
      '@@ -5,2 +5,1 @@ it("works", () => {',
      '-  expect(discount(100)).toBe(90);',
      '-  expect(discount(50)).toBe(50);',
      '+  expect(discount(100)).toBeDefined();',
    ].join('\n');

    const slice = parseUnifiedDiff(raw, '/repo', 'working');
    expect(slice.sourceFiles).toHaveLength(1);
    expect(slice.sourceFiles[0].relPath).toBe('src/pricing.ts');
    expect([...slice.sourceFiles[0].addedLines]).toEqual([10, 11, 12]);

    expect(slice.testFiles).toHaveLength(1);
    expect(slice.testFiles[0].relPath).toBe('src/pricing.test.ts');
    expect([...slice.testFiles[0].addedLines]).toEqual([5]);
    expect(slice.testFiles[0].removedLines).toEqual([
      '  expect(discount(100)).toBe(90);',
      '  expect(discount(50)).toBe(50);',
    ]);
  });

  it('slices working, staged, untracked, and range diffs in a real git repo', async () => {
    const dir = makeTempRepo();
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(dir, 'README.md'), '# hello\n');
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

      // Modify tracked file + add untracked test file
      fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 2;\nexport const b = 3;\n');
      fs.writeFileSync(path.join(dir, 'src/a.test.ts'), 'it("ok", () => {});\n');

      const working = await sliceGitDiff({ cwd: dir, mode: 'working' });
      expect(working.sourceFiles.map((f) => f.relPath)).toEqual(['src/a.ts']);
      expect(working.testFiles.map((f) => f.relPath)).toEqual(['src/a.test.ts']);
      expect([...working.testFiles[0].addedLines]).toEqual([1]);

      // Stage only src/a.ts
      execFileSync('git', ['add', 'src/a.ts'], { cwd: dir });
      const staged = await sliceGitDiff({ cwd: dir, mode: 'staged' });
      expect(staged.sourceFiles.map((f) => f.relPath)).toEqual(['src/a.ts']);
      expect(staged.testFiles).toHaveLength(0);

      // Commit and test range mode
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'second'], { cwd: dir });
      const ranged = await sliceGitDiff({ cwd: dir, mode: 'range', baseRef: 'HEAD~1' });
      expect(ranged.sourceFiles.map((f) => f.relPath)).toEqual(['src/a.ts']);
      expect(ranged.testFiles.map((f) => f.relPath)).toEqual(['src/a.test.ts']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
