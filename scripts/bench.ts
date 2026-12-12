import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planMutantsForFile } from '../src/core/mutant-planner.js';
import { buildSchemataPlan } from '../src/core/schemata-emitter.js';
import { VitestAdapter } from '../src/runners/vitest-adapter.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT_DIR, 'fixtures/vitest-app');
const VITEST_BIN = path.join(ROOT_DIR, 'node_modules/.bin/vitest');

function allLines(code: string): Set<number> {
  return new Set(Array.from({ length: code.split(/\r?\n/).length }, (_, i) => i + 1));
}

async function main(): Promise<void> {
  const pricingPath = path.join(FIXTURE_DIR, 'src/pricing.ts');
  const authPath = path.join(FIXTURE_DIR, 'src/auth.ts');
  const pricingCode = fs.readFileSync(pricingPath, 'utf8');
  const authCode = fs.readFileSync(authPath, 'utf8');

  const pricingMutants = planMutantsForFile({
    absPath: pricingPath,
    relPath: 'src/pricing.ts',
    content: pricingCode,
    addedLines: allLines(pricingCode),
  });
  const authMutants = planMutantsForFile({
    absPath: authPath,
    relPath: 'src/auth.ts',
    content: authCode,
    addedLines: allLines(authCode),
  }).map((m, i) => ({ ...m, id: pricingMutants.length + i + 1 }));

  const mutants = [...pricingMutants, ...authMutants];

  // 1. mutaprobe Warm In-Process Schemata (1 Vitest boot, zero disk copies)
  const warmStart = performance.now();
  const plan = await buildSchemataPlan(mutants);
  const adapter = new VitestAdapter();
  let warmKilled = 0;
  let warmSurvived = 0;
  let warmUncovered = 0;
  try {
    const baseline = await adapter.runBaseline(plan, { cwd: FIXTURE_DIR });
    if (!baseline.ok) throw new Error('Fixture baseline failed');
    for (const m of mutants) {
      const covering = baseline.hitMap.get(m.id) ?? [];
      if (covering.length === 0) {
        warmUncovered += 1;
        continue;
      }
      const res = await adapter.runMutant(m, covering, { cwd: FIXTURE_DIR });
      if (res.status === 'KILLED' || res.status === 'KILLED_TIMEOUT') warmKilled += 1;
      else if (res.status === 'SURVIVED') warmSurvived += 1;
    }
  } finally {
    await adapter.dispose();
  }
  const warmTotalMs = Math.round(performance.now() - warmStart);

  // 2. Naive Shadow-Copy Baseline (copy fixture repo + write mutated file + cold-boot vitest per mutant)
  const shadowStart = performance.now();
  let shadowKilled = 0;
  let shadowSurvived = 0;
  const shadowTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mutaprobe-bench-'));
  try {
    for (const m of mutants) {
      const workDir = path.join(shadowTempRoot, `m-${m.id}`);
      fs.cpSync(FIXTURE_DIR, workDir, { recursive: true });
      const targetFile = path.join(workDir, m.relPath);
      const orig = fs.readFileSync(targetFile, 'utf8');
      const mutated = orig.slice(0, m.start) + m.mutatedText + orig.slice(m.end);
      fs.writeFileSync(targetFile, mutated);
      try {
        execFileSync(VITEST_BIN, ['run', '--bail=1', '--silent'], {
          cwd: workDir,
          stdio: 'ignore',
          timeout: 15000,
        });
        shadowSurvived += 1;
      } catch {
        shadowKilled += 1;
      }
    }
  } finally {
    fs.rmSync(shadowTempRoot, { recursive: true, force: true });
  }
  const shadowTotalMs = Math.round(performance.now() - shadowStart);

  const speedup = (shadowTotalMs / warmTotalMs).toFixed(1);
  console.log(`\nmutaprobe Benchmark (${mutants.length} mutants on fixtures/vitest-app)`);
  console.log('-------------------------------------------------------------------');
  console.log(
    `Shadow-copy + cold Vitest boot : ${shadowTotalMs}ms (${Math.round(shadowTotalMs / mutants.length)}ms/mutant)  [killed=${shadowKilled}, survived=${shadowSurvived}]`,
  );
  console.log(
    `mutaprobe Warm Schemata (1-boot): ${warmTotalMs}ms (${Math.round(warmTotalMs / mutants.length)}ms/mutant)  [killed=${warmKilled}, survived=${warmSurvived}, uncovered=${warmUncovered}]`,
  );
  console.log(`Speedup                         : ${speedup}x faster (0 temp copies, 0 disk writes)\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
