import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgentStopHook, runClaudeStopHook, runCursorStopHook, runInit } from '../src/cli.js';
import { handleMcpRequest } from '../src/mcp.js';
import { EXIT_CODES } from '../src/types.js';

const CLI_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/cli.js');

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
      fs.writeFileSync(path.join(dir, 'index.ts'), 'export const x = 1;\n');
      const fast = await runClaudeStopHook({ cwd: dir });
      expect(fast.exitCode).toBe(EXIT_CODES.PASS);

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
      expect((listResp?.result as any).tools.map((t: any) => t.name)).toEqual([
        'audit_tests',
        'verify_diff',
      ]);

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

  it('init installs Claude, Cursor, Codex, Antigravity, Copilot, skill, MCP, and GHA idempotently without duplicates', async () => {
    const dir = makeTempGitRepo();
    try {
      const written1 = await runInit({ cwd: dir, all: true });
      expect(written1).toEqual([
        '.claude/settings.local.json',
        '.cursor/hooks.json',
        '.codex/hooks.json',
        '.codex/config.toml',
        '.agents/hooks.json',
        '.agents/mcp_config.json',
        '.github/hooks/mutaprobe.json',
        '.agents/skills/mutaprobe/SKILL.md',
        '.mcp.json',
        '.github/workflows/mutaprobe.yml',
      ]);

      // Second run must stay idempotent with zero duplicate entries
      await runInit({ cwd: dir, all: true });
      const settings = JSON.parse(
        fs.readFileSync(path.join(dir, '.claude/settings.local.json'), 'utf8'),
      );
      expect(settings.hooks.Stop).toHaveLength(1);

      const cursorHooks = JSON.parse(
        fs.readFileSync(path.join(dir, '.cursor/hooks.json'), 'utf8'),
      );
      expect(cursorHooks.version).toBe(1);
      expect(cursorHooks.hooks.stop).toHaveLength(1);
      expect(cursorHooks.hooks.stop[0].loop_limit).toBe(2);

      const codexHooks = JSON.parse(fs.readFileSync(path.join(dir, '.codex/hooks.json'), 'utf8'));
      expect(codexHooks.hooks.Stop).toHaveLength(1);
      const codexToml = fs.readFileSync(path.join(dir, '.codex/config.toml'), 'utf8');
      expect(codexToml.match(/\[mcp_servers\.mutaprobe\]/g)).toHaveLength(1);

      const agyHooks = JSON.parse(fs.readFileSync(path.join(dir, '.agents/hooks.json'), 'utf8'));
      expect(agyHooks.Stop).toHaveLength(1);
      const agyMcp = JSON.parse(fs.readFileSync(path.join(dir, '.agents/mcp_config.json'), 'utf8'));
      expect(agyMcp.mcpServers.mutaprobe.args).toEqual(['-y', 'mutaprobe', 'mcp']);

      const copilotHooks = JSON.parse(
        fs.readFileSync(path.join(dir, '.github/hooks/mutaprobe.json'), 'utf8'),
      );
      expect(copilotHooks.hooks.agentStop).toHaveLength(1);

      const mcp = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
      expect(mcp.mcpServers.mutaprobe.args).toEqual(['-y', 'mutaprobe', 'mcp']);
      expect(fs.existsSync(path.join(dir, '.agents/skills/mutaprobe/SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(dir, '.github/workflows/mutaprobe.yml'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports native Stop hook protocols for Cursor, Codex, Copilot, and Antigravity', async () => {
    const dir = makeTempGitRepo();
    try {
      fs.writeFileSync(path.join(dir, 'bad.test.ts'), `it('empty', () => { const a = 1; });\n`);

      // Aborted turn must NOT trigger a follow-up loop
      const aborted = await runCursorStopHook({
        cwd: dir,
        stdinJson: JSON.stringify({ status: 'aborted' }),
      });
      expect(aborted.exitCode).toBe(EXIT_CODES.PASS);
      expect(JSON.parse(aborted.stdout)).toEqual({});

      // Cursor: followup_message JSON
      const cursor = await runCursorStopHook({
        cwd: dir,
        stdinJson: JSON.stringify({ status: 'completed' }),
      });
      expect(cursor.exitCode).toBe(EXIT_CODES.PASS);
      expect(JSON.parse(cursor.stdout).followup_message).toContain('ZERO_ASSERTION_TEST');

      // Codex & Copilot: decision="block" + reason JSON
      fs.writeFileSync(path.join(dir, 'bad2.test.ts'), `it.skip('x', () => {});\n`);
      const codex = await runAgentStopHook({ cwd: dir, agent: 'codex' });
      expect(codex.exitCode).toBe(EXIT_CODES.PASS);
      expect(JSON.parse(codex.stdout)).toMatchObject({ decision: 'block' });
      expect(JSON.parse(codex.stdout).reason).toContain('TEST_SKIPPED_OR_FOCUSED');

      const copilot = await runAgentStopHook({ cwd: dir, agent: 'copilot' });
      expect(copilot.exitCode).toBe(EXIT_CODES.PASS);
      expect(JSON.parse(copilot.stdout)).toMatchObject({ decision: 'block' });

      // Antigravity: exit 2 + stderr
      fs.writeFileSync(path.join(dir, 'bad3.test.ts'), `it('taut', () => { expect(true).toBe(true); });\n`);
      const agy = await runAgentStopHook({ cwd: dir, agent: 'antigravity' });
      expect(agy.exitCode).toBe(EXIT_CODES.HOOK_BLOCK);
      expect(agy.stderr).toContain('TAUTOLOGY_ASSERTION');

      // Clean tests -> Cursor returns {}
      fs.unlinkSync(path.join(dir, 'bad.test.ts'));
      fs.unlinkSync(path.join(dir, 'bad2.test.ts'));
      fs.writeFileSync(path.join(dir, 'bad3.test.ts'), `it('real', () => { expect(1 + 1).toBe(2); });\n`);
      const passed = await runCursorStopHook({
        cwd: dir,
        stdinJson: JSON.stringify({ status: 'completed' }),
      });
      expect(passed.exitCode).toBe(EXIT_CODES.PASS);
      expect(JSON.parse(passed.stdout)).toEqual({});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('spawns compiled CLI for audit (--format json) and live Content-Length MCP stdio framing', () => {
    if (!fs.existsSync(CLI_DIST)) return;
    const dir = makeTempGitRepo();
    try {
      fs.writeFileSync(
        path.join(dir, 'sample.test.ts'),
        `it('cheated', () => {\n  // expect(1).toBe(2);\n  try { throw new Error('x'); } catch {}\n  expect(true).toBe(true);\n});\n`,
      );

      const cliRes = spawnSync('node', [CLI_DIST, 'audit', '--format', 'json'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(cliRes.status).toBe(EXIT_CODES.FAIL);
      const parsed = JSON.parse(cliRes.stdout);
      const rules = parsed.theaterFindings.map((f: any) => f.ruleId);
      expect(rules).toContain('COMMENTED_OUT_ASSERTION');
      expect(rules).toContain('SWALLOWED_ERROR_IN_TEST');
      expect(rules).toContain('TAUTOLOGY_ASSERTION');

      // Test Content-Length framed JSON-RPC over real stdio process
      const payload = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
      const framed = `Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`;
      const mcpRes = spawnSync('node', [CLI_DIST, 'mcp'], {
        cwd: dir,
        input: framed,
        encoding: 'utf8',
        timeout: 10000,
      });
      expect(mcpRes.stdout).toContain('Content-Length:');
      expect(mcpRes.stdout).toContain('"audit_tests"');
      expect(mcpRes.stdout).toContain('"verify_diff"');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
