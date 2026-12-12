import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sliceGitDiff } from '../core/diff-slicer.js';
import { runAudit, runCheck } from '../core/orchestrator.js';
import { formatReport } from '../core/reporter.js';
import { EXIT_CODES } from '../core/types.js';

interface HookState {
  treeHash: string;
  blockCount: number;
}

function computeTreeHash(cwd: string): string {
  try {
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const diff = execFileSync('git', ['diff', 'HEAD', '--stat'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return crypto.createHash('sha256').update(status).update('\0').update(diff).digest('hex').slice(0, 16);
  } catch {
    return 'unknown';
  }
}

function resolveStatePath(cwd: string): string | null {
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return path.resolve(cwd, gitDir, 'mutaprobe-hook-state.json');
  } catch {
    return null;
  }
}

function readHookState(statePath: string | null): HookState | null {
  if (!statePath || !fs.existsSync(statePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8')) as HookState;
  } catch {
    return null;
  }
}

function writeHookState(statePath: string | null, state: HookState): void {
  if (!statePath) return;
  try {
    fs.writeFileSync(statePath, JSON.stringify(state));
  } catch {
    // non-fatal
  }
}

export async function runClaudeStopHook(options: {
  cwd: string;
  mutate?: boolean;
  strict?: boolean;
  maxBlocksPerTree?: number;
}): Promise<{ exitCode: number; output: string }> {
  const { cwd, mutate = false, strict = false, maxBlocksPerTree = 2 } = options;

  let slice;
  try {
    slice = await sliceGitDiff({ cwd, mode: 'working' });
  } catch {
    return { exitCode: EXIT_CODES.PASS, output: '' };
  }

  // Fast-exit (<30ms) when default audit hook has no changed test files
  if (!mutate && slice.testFiles.length === 0) {
    return { exitCode: EXIT_CODES.PASS, output: '' };
  }
  if (mutate && slice.testFiles.length === 0 && slice.sourceFiles.length === 0) {
    return { exitCode: EXIT_CODES.PASS, output: '' };
  }

  const report = mutate
    ? await runCheck({ cwd, mode: 'working', strict, hookMode: true, maxMutants: 20 })
    : await runAudit({ cwd, mode: 'working', strict, hookMode: true });

  if (report.exitCode === EXIT_CODES.PASS) {
    return { exitCode: EXIT_CODES.PASS, output: '' };
  }

  const statePath = resolveStatePath(cwd);
  const treeHash = computeTreeHash(cwd);
  const prev = readHookState(statePath);
  const blockCount = prev && prev.treeHash === treeHash ? prev.blockCount + 1 : 1;
  writeHookState(statePath, { treeHash, blockCount });

  if (blockCount > maxBlocksPerTree) {
    return {
      exitCode: EXIT_CODES.PASS,
      output: `[mutaprobe] Anti-loop guard: blocked ${maxBlocksPerTree}x on unchanged tree (${treeHash}). Escalating to human review:\n${formatReport(report, 'hook')}`,
    };
  }

  return {
    exitCode: EXIT_CODES.HOOK_BLOCK,
    output: formatReport(report, 'hook'),
  };
}
