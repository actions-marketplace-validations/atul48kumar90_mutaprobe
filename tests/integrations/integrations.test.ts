import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runClaudeStopHook } from '../../src/integrations/claude-hook.js';
import { handleMcpRequest } from '../../src/integrations/mcp-server.js';
import { runInit } from '../../src/integrations/init.js';
import { EXIT_CODES } from '../../src/core/types.js';

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutaprobe-int-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

describe('integrations (Stop hook, MCP server, init)', () => {
  it('Claude Stop hook fast-exits on non-test diffs, blocks CRITICAL theater, and enforces anti-loop cap', async () => {
    const dir = makeTempGitRepo();
    try {
      // Source-only edit -> fast exit 0 in audit hook mode
      fs.writeFileSync(path.join(dir, 'index.ts'), 'export const x = 1;\n');
      const fast = await runClaudeStopHook({ cwd: dir });
      expect(fast.exitCode).toBe(EXIT_CODES.PASS);

      // Hollow test with zero assertions -> blocks (exit 2) twice, then escalates (exit 0) on 3rd unchanged stop
      fs.writeFileSync(path.join(dir, 'index.test.ts'), `it('empty', () => { const a = 1; });\n`);
      const block1 = await runClaudeStopHook({ cwd: dir, maxBlocksPerTree: 2 });
      expect(block1.exitCode).toBe(EXIT_CODES.HOOK_BLOCK);
      expect(block1.output).toContain('ZERO_ASSERTION_TEST');

      const block2 = await runClaudeStopHook({ cwd: dir, maxBlocksPerTree: 2 });
      expect(block2.exitCode).toBe(EXIT_CODES.HOOK_BLOCK);

      const escalate = await runClaudeStopHook({ cwd: dir, maxBlocksPerTree: 2 });
      expect(escalate.exitCode).toBe(EXIT_CODES.PASS);
      expect(escalate.output).toContain('Anti-loop guard');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('MCP server exposes exactly 2 lean tools and executes audit_tests over JSON-RPC', async () => {
    const dir = makeTempGitRepo();
    try {
      const initResp = await handleMcpRequest(
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        dir,
      );
      expect((initResp?.result as any).serverInfo.name).toBe('mutaprobe');

      const listResp = await handleMcpRequest(
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        dir,
      );
      const names = (listResp?.result as any).tools.map((t: any) => t.name);
      expect(names).toEqual(['audit_tests', 'verify_diff']);

      fs.writeFileSync(path.join(dir, 'bad.test.ts'), `it.skip('nope', () => {});\n`);
      const callResp = await handleMcpRequest(
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'audit_tests', arguments: {} } },
        dir,
      );
      expect((callResp?.result as any).isError).toBe(true);
      expect((callResp?.result as any).content[0].text).toContain('TEST_SKIPPED_OR_FOCUSED');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('init installs hook, skill, MCP, and GHA idempotently without duplicates', async () => {
    const dir = makeTempGitRepo();
    try {
      const written1 = await runInit({ cwd: dir, all: true });
      expect(written1).toEqual([
        '.claude/settings.local.json',
        '.agents/skills/mutaprobe/SKILL.md',
        '.mcp.json',
        '.github/workflows/mutaprobe.yml',
      ]);

      // Run a second time -> idempotent, zero duplicate Stop hooks
      await runInit({ cwd: dir, all: true });
      const settings = JSON.parse(
        fs.readFileSync(path.join(dir, '.claude/settings.local.json'), 'utf8'),
      );
      expect(settings.hooks.Stop).toHaveLength(1);

      const mcp = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
      expect(mcp.mcpServers.mutaprobe.args).toEqual(['-y', 'mutaprobe', 'mcp']);
      expect(fs.existsSync(path.join(dir, '.agents/skills/mutaprobe/SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(dir, '.github/workflows/mutaprobe.yml'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
