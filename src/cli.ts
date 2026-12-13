#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sliceGitDiff } from './diff.js';
import { readFileNoFollow, readPackageVersion, resolveSafeGitDir, writeFileNoFollow } from './exec.js';
import { EXIT_CODES, type DiffMode } from './types.js';
import type { ReportFormat } from './index.js';

function buildHookCmd(agent: HookAgent, opts: { global?: boolean; mutate?: boolean }): string {
  const prefix = opts.global ? 'mutaprobe' : 'npx --no-install mutaprobe';
  const agentFlag = agent === 'claude' ? '' : ` --agent ${agent}`;
  const mutateFlag = opts.mutate ? ' --mutate' : '';
  return `${prefix} check --hook${agentFlag}${mutateFlag}`;
}

function buildCursorRule(global?: boolean): string {
  const cmd = global ? 'mutaprobe check' : 'npx --no-install mutaprobe check';
  return `---
description: Automatically verify newly written or modified TypeScript/JS/Python code and tests with mutaprobe before concluding any coding task.
alwaysApply: true
---

# Automatic Test Integrity Verification

After creating or modifying TypeScript/JavaScript or Python source files or tests, automatically run \`mutaprobe\` before finishing — even if the user did not explicitly ask for it:

1. Prefer calling the \`verify_diff\` MCP tool, or run \`${cmd}\`.
2. Fix any \`CRITICAL\` test-theater findings (\`SELF_MOCKING_TARGET\`, \`ZERO_ASSERTION_TEST\`, \`ASSERTION_REMOVED_IN_DIFF\`, \`ASSERTION_WEAKENED_IN_DIFF\`, \`COMMENTED_OUT_ASSERTION\`, \`SWALLOWED_ERROR_IN_TEST\`, \`TEST_SKIPPED_OR_FOCUSED\`, \`TAUTOLOGY_ASSERTION\`) and any surviving or uncovered \`CRITICAL\` mutants.
3. Re-run \`${cmd}\` until \`verdict=PASS\` before reporting done.
`;
}

function buildClaudeRule(global?: boolean): string {
  const cmd = global ? 'mutaprobe check' : 'npx --no-install mutaprobe check';
  return `# Automatic Test Integrity Verification

After creating or modifying TypeScript/JavaScript or Python source files or tests, automatically verify test quality before finishing (without waiting for the user to ask):

1. Prefer calling the \`verify_diff\` MCP tool, or run \`${cmd}\`.
2. Fix any \`CRITICAL\` test-theater findings or surviving/uncovered \`CRITICAL\` mutants reported by \`mutaprobe\`.
3. Re-run \`${cmd}\` until \`verdict=PASS\` before reporting done.
`;
}

const COPILOT_INSTRUCTION = `---
applyTo: "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py}"
---

# Automatic Test Integrity Verification

After creating or modifying TypeScript/JavaScript or Python source files or tests, automatically verify test quality before finishing (without waiting for the user to ask):

1. Prefer calling the \`verify_diff\` MCP tool, or run \`npx --no-install mutaprobe check\`.
2. Fix any \`CRITICAL\` test-theater findings or surviving/uncovered \`CRITICAL\` mutants reported by \`mutaprobe\`.
3. Re-run \`npx --no-install mutaprobe check\` until \`verdict=PASS\` before reporting done.
`;

function buildGhaWorkflow(): string {
  const version = readPackageVersion();
  return `name: mutaprobe

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  verify-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - name: Run mutaprobe diff verification
        id: mutaprobe
        continue-on-error: true
        env:
          GITHUB_BASE_REF: \${{ github.base_ref }}
        run: |
          REPORT_PATH="\${RUNNER_TEMP:-\$(mktemp -d)}/mutaprobe-report.md"
          echo "report_path=\$REPORT_PATH" >> "\$GITHUB_OUTPUT"
          set +e
          npx --yes mutaprobe@${version} check --base "origin/\$GITHUB_BASE_REF" --max-mutants 0 --format markdown > "\$REPORT_PATH"
          EXIT_CODE=\$?
          set -e
          echo "exit_code=\$EXIT_CODE" >> "\$GITHUB_OUTPUT"
          cat "\$REPORT_PATH"
      - name: Post sticky PR report
        uses: actions/github-script@v7
        env:
          MUTAPROBE_REPORT_PATH: \${{ steps.mutaprobe.outputs.report_path }}
        with:
          script: |
            const fs = require('fs');
            const body = fs.readFileSync(process.env.MUTAPROBE_REPORT_PATH, 'utf8');
            try {
              const { data: comments } = await github.rest.issues.listComments({
                owner: context.repo.owner,
                repo: context.repo.repo,
                issue_number: context.issue.number,
              });
              const existing = comments.find(c => c.body && c.body.includes('<!-- mutaprobe-report -->'));
              if (existing) {
                await github.rest.issues.updateComment({
                  owner: context.repo.owner,
                  repo: context.repo.repo,
                  comment_id: existing.id,
                  body,
                });
              } else {
                await github.rest.issues.createComment({
                  owner: context.repo.owner,
                  repo: context.repo.repo,
                  issue_number: context.issue.number,
                  body,
                });
              }
            } catch (err) {
              core.warning(\`Could not post PR comment: \${err && err.message ? err.message : err}\`);
            }
      - name: Gate PR on critical test gaps
        if: steps.mutaprobe.outputs.exit_code != '0'
        env:
          MUTAPROBE_EXIT_CODE: \${{ steps.mutaprobe.outputs.exit_code }}
        run: exit "\$MUTAPROBE_EXIT_CODE"
`;
}

export type HookAgent = 'claude' | 'cursor' | 'codex' | 'antigravity' | 'copilot';

export interface InitOptions {
  cwd: string;
  claudeHook?: boolean;
  cursorHook?: boolean;
  codex?: boolean;
  antigravity?: boolean;
  copilot?: boolean;
  skill?: boolean;
  mcp?: boolean;
  gha?: boolean;
  all?: boolean;
  mutate?: boolean;
  global?: boolean;
  homeDir?: string;
}

function loadBundledSkill(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../skills/mutaprobe/SKILL.md', '../../skills/mutaprobe/SKILL.md']) {
    const p = path.resolve(selfDir, rel);
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  return `---\nname: mutaprobe\ndescription: Verify newly written tests kill semantic mutants and have zero coverage theater before finishing a task or opening a PR.\n---\n\nRun \`npx mutaprobe check\` before claiming a task is complete.\n`;
}

function readJsonObject(filePath: string, fallback: Record<string, any> = {}, baseDir?: string): Record<string, any> {
  const res = readFileNoFollow(filePath, baseDir);
  if (!res.ok) return { ...fallback };
  try {
    const parsed = JSON.parse(res.content);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, any>;
    }
  } catch {
    // ignore corrupt JSON
  }
  return { ...fallback };
}

function writeFileSafe(filePath: string, content: string, baseDir?: string): void {
  if (!writeFileNoFollow(filePath, content, baseDir)) {
    throw new Error(`Refusing to write unsafe or symlinked path: ${filePath}`);
  }
}

function upsertNestedStopHook(filePath: string, cmd: string, mutate?: boolean, baseDir?: string): void {
  const cfg = readJsonObject(filePath, { hooks: {} }, baseDir);
  cfg.hooks = cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {};
  const list: any[] = Array.isArray(cfg.hooks.Stop) ? cfg.hooks.Stop : [];
  const existing = list.find(
    (e) => Array.isArray(e?.hooks) && e.hooks.some((h: any) => typeof h?.command === 'string' && h.command.includes('mutaprobe')),
  );
  if (!existing) {
    list.push({ hooks: [{ type: 'command', command: cmd }] });
    cfg.hooks.Stop = list;
    writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`, baseDir);
  } else if (mutate) {
    for (const h of existing.hooks) {
      if (typeof h?.command === 'string' && h.command.includes('mutaprobe') && !h.command.includes('--mutate')) {
        h.command = `${h.command} --mutate`;
      }
    }
    writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`, baseDir);
  }
}

function upsertFlatHook(
  filePath: string,
  opts: { fallback: Record<string, any>; getList: (cfg: any) => any[]; setList: (cfg: any, list: any[]) => void; entry: Record<string, any>; mutate?: boolean; baseDir?: string },
): void {
  const cfg = readJsonObject(filePath, opts.fallback, opts.baseDir);
  const list = opts.getList(cfg);
  const existing = list.find((e) => typeof e?.command === 'string' && e.command.includes('mutaprobe'));
  if (!existing) {
    list.push(opts.entry);
    opts.setList(cfg, list);
    writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`, opts.baseDir);
  } else if (opts.mutate && !existing.command.includes('--mutate')) {
    existing.command = `${existing.command} --mutate`;
    writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`, opts.baseDir);
  }
}

function upsertMcpJson(filePath: string, global?: boolean, baseDir?: string): void {
  const cfg = readJsonObject(filePath, {}, baseDir);
  cfg.mcpServers = cfg.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};
  cfg.mcpServers.mutaprobe = global
    ? { command: 'mutaprobe', args: ['mcp'] }
    : { command: 'npx', args: ['-y', 'mutaprobe', 'mcp'] };
  writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`, baseDir);
}

export async function runInit(options: InitOptions): Promise<string[]> {
  const { cwd, all, mutate, global: isGlobal } = options;
  const targetDir = isGlobal ? (options.homeDir ?? os.homedir()) : cwd;
  const baseDir = targetDir;
  const label = (rel: string) => (isGlobal ? `~/${rel}` : rel);
  const written: string[] = [];

  if (all || options.claudeHook) {
    const claudeSettingsRel = isGlobal ? '.claude/settings.json' : '.claude/settings.local.json';
    upsertNestedStopHook(
      path.join(targetDir, claudeSettingsRel),
      buildHookCmd('claude', { global: isGlobal, mutate }),
      mutate,
      baseDir,
    );
    written.push(label(claudeSettingsRel));
    writeFileSafe(path.join(targetDir, '.claude', 'rules', 'mutaprobe.md'), buildClaudeRule(isGlobal), baseDir);
    written.push(label('.claude/rules/mutaprobe.md'));
    if (isGlobal) {
      upsertMcpJson(path.join(targetDir, '.claude.json'), true, baseDir);
      written.push(label('.claude.json'));
    }
  }

  if (all || options.cursorHook) {
    upsertFlatHook(path.join(targetDir, '.cursor', 'hooks.json'), {
      fallback: { version: 1, hooks: {} },
      getList: (cfg) => {
        cfg.version = cfg.version ?? 1;
        cfg.hooks = cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {};
        return Array.isArray(cfg.hooks.stop) ? cfg.hooks.stop : [];
      },
      setList: (cfg, list) => {
        cfg.hooks.stop = list;
      },
      entry: { command: buildHookCmd('cursor', { global: isGlobal, mutate }), loop_limit: 2 },
      mutate,
      baseDir,
    });
    written.push(label('.cursor/hooks.json'));
    writeFileSafe(path.join(targetDir, '.cursor', 'rules', 'mutaprobe.mdc'), buildCursorRule(isGlobal), baseDir);
    written.push(label('.cursor/rules/mutaprobe.mdc'));
    if (isGlobal) {
      upsertMcpJson(path.join(targetDir, '.cursor', 'mcp.json'), true, baseDir);
      written.push(label('.cursor/mcp.json'));
    }
  }

  if (all || options.codex) {
    upsertNestedStopHook(
      path.join(targetDir, '.codex', 'hooks.json'),
      buildHookCmd('codex', { global: isGlobal, mutate }),
      mutate,
      baseDir,
    );
    written.push(label('.codex/hooks.json'));

    const codexTomlPath = path.join(targetDir, '.codex', 'config.toml');
    const tomlRes = readFileNoFollow(codexTomlPath, baseDir);
    if (!tomlRes.ok && tomlRes.reason !== 'missing') {
      throw new Error(`Refusing to read unsafe or symlinked config: ${codexTomlPath}`);
    }
    const existingToml = tomlRes.ok ? tomlRes.content : '';
    if (!existingToml.includes('[mcp_servers.mutaprobe]')) {
      const block = isGlobal
        ? `[mcp_servers.mutaprobe]\ncommand = "mutaprobe"\nargs = ["mcp"]\n`
        : `[mcp_servers.mutaprobe]\ncommand = "npx"\nargs = ["-y", "mutaprobe", "mcp"]\n`;
      writeFileSafe(codexTomlPath, `${existingToml.trimEnd()}${existingToml.trim() ? '\n' : ''}${block}`, baseDir);
    }
    written.push(label('.codex/config.toml'));
  }

  if (all || options.antigravity) {
    upsertFlatHook(path.join(targetDir, '.agents', 'hooks.json'), {
      fallback: {},
      getList: (cfg) => (Array.isArray(cfg.Stop) ? cfg.Stop : []),
      setList: (cfg, list) => {
        cfg.Stop = list;
      },
      entry: { command: buildHookCmd('antigravity', { global: isGlobal, mutate }), timeout: 15 },
      mutate,
      baseDir,
    });
    written.push(label('.agents/hooks.json'));
    upsertMcpJson(path.join(targetDir, '.agents', 'mcp_config.json'), isGlobal, baseDir);
    written.push(label('.agents/mcp_config.json'));
  }

  if (!isGlobal && (all || options.copilot)) {
    const cmd = buildHookCmd('copilot', { global: false, mutate });
    writeFileSafe(
      path.join(cwd, '.github', 'hooks', 'mutaprobe.json'),
      `${JSON.stringify({ version: 1, hooks: { agentStop: [{ type: 'command', command: cmd, bash: cmd, powershell: cmd }] } }, null, 2)}\n`,
      baseDir,
    );
    written.push('.github/hooks/mutaprobe.json');
    writeFileSafe(path.join(cwd, '.github', 'instructions', 'mutaprobe.instructions.md'), COPILOT_INSTRUCTION, baseDir);
    written.push('.github/instructions/mutaprobe.instructions.md');
  }

  if (all || options.skill) {
    writeFileSafe(path.join(targetDir, '.agents', 'skills', 'mutaprobe', 'SKILL.md'), loadBundledSkill(), baseDir);
    written.push(label('.agents/skills/mutaprobe/SKILL.md'));
  }

  if (!isGlobal && (all || options.mcp)) {
    upsertMcpJson(path.join(cwd, '.mcp.json'), false, baseDir);
    written.push('.mcp.json');
  }

  if (!isGlobal && (all || options.gha)) {
    writeFileSafe(path.join(cwd, '.github', 'workflows', 'mutaprobe.yml'), buildGhaWorkflow(), baseDir);
    written.push('.github/workflows/mutaprobe.yml');
  }

  return written;
}

function computeTreeHash(cwd: string): string {
  try {
    const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const diff = execFileSync('git', ['diff', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const cached = execFileSync('git', ['diff', '--cached'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return crypto
      .createHash('sha256')
      .update(status)
      .update('\0')
      .update(String(diff.length))
      .update('\0')
      .update(diff)
      .update('\0')
      .update(String(cached.length))
      .update('\0')
      .update(cached)
      .digest('hex')
      .slice(0, 16);
  } catch {
    return 'unknown';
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

  if (!mutate && slice.testFiles.length === 0) return { exitCode: EXIT_CODES.PASS, output: '' };
  if (mutate && slice.testFiles.length === 0 && slice.sourceFiles.length === 0) {
    return { exitCode: EXIT_CODES.PASS, output: '' };
  }

  const { formatReport, runAudit, runCheck } = await import('./index.js');
  const report = mutate
    ? await runCheck({ cwd, mode: 'working', strict, hookMode: true, maxMutants: 20, preSliced: slice })
    : await runAudit({ cwd, mode: 'working', strict, hookMode: true, preSliced: slice });

  if (report.exitCode === EXIT_CODES.PASS) return { exitCode: EXIT_CODES.PASS, output: '' };

  const gitInfo = resolveSafeGitDir(cwd);
  const statePath = gitInfo ? path.join(gitInfo.gitDir, 'mutaprobe-hook-state.json') : null;

  const treeHash = computeTreeHash(cwd);
  let prev: { treeHash: string; blockCount: number } | null = null;
  if (statePath && gitInfo) {
    const stateRes = readFileNoFollow(statePath, gitInfo.gitDir);
    if (stateRes.ok) {
      try {
        prev = JSON.parse(stateRes.content) as { treeHash: string; blockCount: number };
      } catch {
        prev = null;
      }
    }
  }
  const blockCount = prev && prev.treeHash === treeHash ? prev.blockCount + 1 : 1;
  if (statePath && gitInfo) {
    writeFileNoFollow(statePath, JSON.stringify({ treeHash, blockCount }), gitInfo.gitDir);
  }

  if (blockCount > maxBlocksPerTree) {
    return {
      exitCode: EXIT_CODES.PASS,
      output: `[mutaprobe] Anti-loop guard: blocked ${maxBlocksPerTree}x on unchanged tree (${treeHash}). Escalating to human review:\n${formatReport(report, 'hook')}`,
    };
  }

  return { exitCode: EXIT_CODES.HOOK_BLOCK, output: formatReport(report, 'hook') };
}

export async function runAgentStopHook(options: {
  cwd: string;
  agent: HookAgent;
  stdinJson?: string;
  mutate?: boolean;
  strict?: boolean;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { cwd, agent, stdinJson, mutate, strict } = options;

  if (stdinJson) {
    try {
      const payload = JSON.parse(stdinJson) as { status?: string };
      if (payload.status && payload.status !== 'completed') {
        const jsonAgent = agent === 'cursor' || agent === 'codex' || agent === 'copilot';
        return { exitCode: EXIT_CODES.PASS, stdout: jsonAgent ? '{}' : '', stderr: '' };
      }
    } catch {
      // ignore non-JSON stdin
    }
  }

  const res = await runClaudeStopHook({ cwd, mutate, strict });
  const blocked = res.exitCode === EXIT_CODES.HOOK_BLOCK && Boolean(res.output);

  if (agent === 'cursor') {
    return { exitCode: EXIT_CODES.PASS, stdout: blocked ? JSON.stringify({ followup_message: res.output }) : '{}', stderr: '' };
  }
  if (agent === 'codex' || agent === 'copilot') {
    return { exitCode: EXIT_CODES.PASS, stdout: blocked ? JSON.stringify({ decision: 'block', reason: res.output }) : '{}', stderr: '' };
  }
  return { exitCode: res.exitCode, stdout: blocked ? '' : res.output, stderr: blocked ? res.output : '' };
}

export async function runCursorStopHook(options: {
  cwd: string;
  stdinJson?: string;
  mutate?: boolean;
  strict?: boolean;
}): Promise<{ exitCode: number; stdout: string }> {
  const res = await runAgentStopHook({ ...options, agent: 'cursor' });
  return { exitCode: res.exitCode, stdout: res.stdout };
}

const HELP = `mutaprobe — sub-second Mutant Schemata & AI test-theater detector

Usage:
  mutaprobe [check] [options]   Run static test-theater audit + Mutant Schemata (Vitest/Node/Bun/Jest/Python)
  mutaprobe audit [options]     Run <100ms runner-agnostic static AI test-theater audit only
  mutaprobe prove-red --base <ref>   New tests must fail when production changes are reverted
  mutaprobe guard --baseline <path>  Fail when previously killed mutants now survive
  mutaprobe stamp --require     Fail when .git/mutaprobe-stamp.json is not this HEAD
  mutaprobe init [flags]        Install agent Stop hooks, rules, SKILL.md, MCP config, or GitHub Action
  mutaprobe mcp                 Start 2-tool stdio JSON-RPC 2.0 MCP server

Options (check / audit):
  --base <ref>                  Diff against git base ref (e.g. origin/main)
  --staged                      Inspect staged git changes only
  --files <path>                Explicit file(s) to check (repeatable)
  --ignore <glob>               Ignore matching path/glob (repeatable; also reads .mutaprobeignore)
  --runner <name>               Test runner: auto | vitest | node | bun | jest | python | pytest (default: auto)
  --max-mutants <n>             Max mutants to test (default 30; 0 = unlimited)
  --strict                      Also fail on HIGH-tier boundary/logic survivors & weak assertions
  --format <fmt>                Output format: text | json | markdown | hook | sarif | html (default: text)
  --sarif-out <path>            Also write a SARIF 2.1.0 report to <path> (for GitHub Code Scanning)
  --no-cache                    Disable incremental .git/mutaprobe-cache.json mutant cache
  --baseline <path>             Compare score against a baseline snapshot JSON file
  --write-baseline <path>       Save current run metrics as a baseline snapshot JSON file
  --ratchet                     Gate on score regression below --baseline (plus critical test theater)
  --min-score <0..100>          Fail if Test Truth Score is below threshold
  --prove-red                   With --base, require changed tests to fail on reverted production
  --guard                       With --baseline, fail if a previously killed mutant now survives
  --stamp                       Write .git/mutaprobe-stamp.json for this HEAD
  --no-confirm-kills            Skip the kill rerun (benchmarks only)
  --hook                        Run in <100ms agent Stop hook mode (works with --agent)
  --agent <name>                Hook protocol: claude | cursor | codex | antigravity | copilot (default: claude)
  --cursor-hook                 Alias for --hook --agent cursor
  --mutate                      Opt-in mutation testing inside --hook mode
  --ci                          Alias for --max-mutants 0
  -h, --help                    Show help
  -v, --version                 Show version

Flags (init):
  --claude-hook / --claude      Install Claude Code Stop hook + .claude/rules/mutaprobe.md
  --cursor-hook / --cursor      Install Cursor Stop hook + .cursor/rules/mutaprobe.mdc
  --codex                       Install Codex CLI Stop hook (.codex/hooks.json) & MCP (.codex/config.toml)
  --antigravity                 Install Antigravity Stop hook (.agents/hooks.json) & MCP (.agents/mcp_config.json)
  --copilot                     Install GitHub Copilot hook + .github/instructions/mutaprobe.instructions.md
  --skill                       Install cross-harness SKILL.md (.agents/skills/mutaprobe/SKILL.md)
  --mcp                         Add mutaprobe MCP server to .mcp.json (Claude Code, Cursor, Copilot)
  --gha                         Write .github/workflows/mutaprobe.yml
  --mutate                      Include --mutate in generated Stop hook commands
  -g, --global                  Install globally into ~/ (works across every repo automatically)
  --all                         Install all agent hooks, rules, MCP configs, skill, and GitHub Action
`;

function flushAndExit(exitCode: number, stdout?: string, stderr?: string): Promise<never> {
  return new Promise(() => {
    const finish = () => {
      if (stdout) {
        process.stdout.write(`${stdout}\n`, () => process.exit(exitCode));
      } else {
        process.exit(exitCode);
      }
    };
    if (stderr) {
      process.stderr.write(`${stderr}\n`, finish);
    } else {
      finish();
    }
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let command = 'check';
  let rest = argv;
  if (argv[0] && !argv[0].startsWith('-')) {
    command = argv[0];
    rest = argv.slice(1);
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        base: { type: 'string' },
        staged: { type: 'boolean', default: false },
        files: { type: 'string', multiple: true },
        ignore: { type: 'string', multiple: true },
        runner: { type: 'string', default: 'auto' },
        'max-mutants': { type: 'string' },
        strict: { type: 'boolean', default: false },
        format: { type: 'string', default: 'text' },
        'sarif-out': { type: 'string' },
        'no-cache': { type: 'boolean', default: false },
        baseline: { type: 'string' },
        'write-baseline': { type: 'string' },
        ratchet: { type: 'boolean', default: false },
        'min-score': { type: 'string' },
        hook: { type: 'boolean', default: false },
        agent: { type: 'string', default: 'claude' },
        'cursor-hook': { type: 'boolean', default: false },
        mutate: { type: 'boolean', default: false },
        ci: { type: 'boolean', default: false },
        'prove-red': { type: 'boolean', default: false },
        guard: { type: 'boolean', default: false },
        stamp: { type: 'boolean', default: false },
        'no-confirm-kills': { type: 'boolean', default: false },
        require: { type: 'boolean', default: false },
        'claude-hook': { type: 'boolean', default: false },
        claude: { type: 'boolean', default: false },
        cursor: { type: 'boolean', default: false },
        codex: { type: 'boolean', default: false },
        antigravity: { type: 'boolean', default: false },
        copilot: { type: 'boolean', default: false },
        skill: { type: 'boolean', default: false },
        mcp: { type: 'boolean', default: false },
        gha: { type: 'boolean', default: false },
        global: { type: 'boolean', short: 'g', default: false },
        all: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (err) {
    console.error(`mutaprobe: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(EXIT_CODES.CONFIG_ERROR);
  }

  const { values } = parsed;
  if (values.help) {
    console.log(HELP);
    process.exit(EXIT_CODES.PASS);
  }
  if (values.version) {
    console.log(readPackageVersion());
    process.exit(EXIT_CODES.PASS);
  }

  const cwd = process.cwd();

  if (command === 'mcp') {
    const { startMcpServer } = await import('./mcp.js');
    startMcpServer(cwd);
    return;
  }

  if (command === 'init') {
    const anyFlag = Boolean(
      values['claude-hook'] ||
        values.claude ||
        values['cursor-hook'] ||
        values.cursor ||
        values.codex ||
        values.antigravity ||
        values.copilot ||
        values.skill ||
        values.mcp ||
        values.gha ||
        values.all,
    );
    const written = await runInit({
      cwd,
      claudeHook: values['claude-hook'] || values.claude,
      cursorHook: values['cursor-hook'] || values.cursor,
      codex: values.codex,
      antigravity: values.antigravity,
      copilot: values.copilot,
      skill: values.skill,
      mcp: values.mcp || values.claude || values.cursor || values.copilot,
      gha: values.gha,
      all: values.all || !anyFlag,
      mutate: values.mutate,
      global: values.global,
    });
    await flushAndExit(EXIT_CODES.PASS, `mutaprobe initialized:\n${written.map((f) => `  - ${f}`).join('\n')}`);
  }

  if (command === 'check' && (values.hook || values['cursor-hook'])) {
    const agent = (values['cursor-hook'] ? 'cursor' : values.agent) as HookAgent;
    if (!['claude', 'cursor', 'codex', 'antigravity', 'copilot'].includes(agent)) {
      console.error(`Invalid --agent "${agent}". Expected claude | cursor | codex | antigravity | copilot.`);
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }
    let stdinJson = '';
    if (!process.stdin.isTTY) {
      try {
        stdinJson = fs.readFileSync(0, 'utf8');
      } catch {
        stdinJson = '';
      }
    }
    const res = await runAgentStopHook({ cwd, agent, stdinJson, mutate: values.mutate, strict: values.strict });
    await flushAndExit(res.exitCode, res.stdout || undefined, res.stderr || undefined);
  }

  if (command === 'stamp') {
    const { headSha, stampMatchesHead } = await import('./stamp.js');
    const sha = headSha(cwd);
    if (!sha) {
      console.error('mutaprobe stamp: not a git repository.');
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }
    if (values.require && !stampMatchesHead(cwd, sha)) {
      console.error(`mutaprobe stamp: missing or not for ${sha}.`);
      process.exit(EXIT_CODES.FAIL);
    }
    console.log(sha);
    process.exit(EXIT_CODES.PASS);
  }

  if (command === 'prove-red') {
    if (!values.base) {
      console.error('--prove-red requires --base <ref>.');
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }
    const { detectProveRunner, runProveRed } = await import('./prove-red.js');
    const allowed = ['auto', 'vitest', 'node', 'bun', 'jest', 'python', 'pytest'] as const;
    const requested = values.runner;
    if (!allowed.includes(requested as (typeof allowed)[number])) {
      console.error(`Invalid --runner "${requested}". Expected auto | vitest | node | bun | jest | python | pytest.`);
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }
    const picked = requested as (typeof allowed)[number];
    const runner = picked === 'auto' ? await detectProveRunner(cwd) : picked === 'python' ? 'pytest' : picked;
    const report = await runProveRed({ cwd, baseRef: values.base, runner });
    const statusLabel = report.error || !report.ok ? 'FAIL' : report.cases.length === 0 ? 'NO_EXECUTABLE_CHANGES' : 'PASS';
    const lines = [`mutaprobe prove-red ${statusLabel}  catches=${report.catches}  not-differential=${report.notDifferential}  build-only=${report.buildOnly}`];
    for (const item of report.cases) {
      lines.push(`  ${item.verdict}  ${item.testFile}  ${item.testName}`);
    }
    if (report.error) lines.push(`  error: ${report.error}`);
    await flushAndExit(report.ok ? EXIT_CODES.PASS : EXIT_CODES.FAIL, lines.join('\n'));
  }

  if (command === 'audit' || command === 'check' || command === 'guard') {
    const format = values.format as ReportFormat;
    if (!['text', 'json', 'markdown', 'hook', 'sarif', 'html'].includes(format)) {
      console.error(`Invalid --format "${format}". Expected text | json | markdown | hook | sarif | html.`);
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }
    const allFiles =
      values.files && values.files.length > 0
        ? [...values.files, ...parsed.positionals]
        : undefined;
    const mode: DiffMode = allFiles && allFiles.length > 0
      ? 'files'
      : values.base
        ? 'range'
        : values.staged
          ? 'staged'
          : 'working';
    let maxMutants: number;
    if (values['max-mutants'] !== undefined) {
      const rawMax = values['max-mutants'].trim();
      if (!/^\d+$/.test(rawMax)) {
        console.error(`Invalid --max-mutants "${values['max-mutants']}". Expected a non-negative integer.`);
        process.exit(EXIT_CODES.CONFIG_ERROR);
      }
      maxMutants = Number(rawMax);
    } else {
      maxMutants = values.ci ? 0 : 30;
    }

    let minScore: number | undefined;
    if (values['min-score'] !== undefined) {
      const rawScore = values['min-score'].trim();
      if (!/^\d+$/.test(rawScore)) {
        console.error(`Invalid --min-score "${values['min-score']}". Expected an integer between 0 and 100.`);
        process.exit(EXIT_CODES.CONFIG_ERROR);
      }
      minScore = Number(rawScore);
      if (minScore < 0 || minScore > 100) {
        console.error(`Invalid --min-score "${values['min-score']}". Expected an integer between 0 and 100.`);
        process.exit(EXIT_CODES.CONFIG_ERROR);
      }
    }

    if (values.ratchet && !values.baseline) {
      console.error('Invalid flags: --ratchet requires --baseline <path> (initialize one with --write-baseline <path>).');
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }
    if ((values.guard || command === 'guard') && !values.baseline) {
      console.error('Invalid flags: --guard requires --baseline <path> (initialize one with --write-baseline <path>).');
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }

    const runner = values.runner as 'auto' | 'vitest' | 'node' | 'bun' | 'jest' | 'python' | 'pytest';
    if (!['auto', 'vitest', 'node', 'bun', 'jest', 'python', 'pytest'].includes(runner)) {
      console.error(`Invalid --runner "${runner}". Expected auto | vitest | node | bun | jest | python | pytest.`);
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }

    const { formatReport, formatSarif, runAudit, runCheck } = await import('./index.js');
    const sharedOpts = {
      cwd,
      mode,
      baseRef: values.base,
      files: allFiles,
      ignore: values.ignore,
      strict: values.strict,
      baselinePath: values.baseline,
      writeBaselinePath: values['write-baseline'],
      ratchet: values.ratchet,
      minScore,
      proveRed: values['prove-red'],
      guard: values.guard || command === 'guard',
      stamp: command !== 'audit' && (values.stamp || values.ci),
      confirmKills: !values['no-confirm-kills'],
    };
    const report =
      command === 'audit'
        ? await runAudit(sharedOpts)
        : await runCheck({ ...sharedOpts, runner, maxMutants, noCache: values['no-cache'] });

    if (values['sarif-out']) {
      const outPath = path.resolve(cwd, values['sarif-out']);
      const relOut = path.relative(path.resolve(cwd), outPath);
      const inWorkspace = relOut !== '' && relOut !== '..' && !relOut.startsWith(`..${path.sep}`) && !path.isAbsolute(relOut);
      if (!writeFileNoFollow(outPath, `${formatSarif(report, readPackageVersion())}\n`, inWorkspace ? cwd : undefined)) {
        console.error(`mutaprobe: refused to write SARIF output to symlink or unsafe path "${values['sarif-out']}".`);
        process.exit(EXIT_CODES.CONFIG_ERROR);
      }
    }

    const output =
      format === 'sarif' ? formatSarif(report, readPackageVersion()) : formatReport(report, format);
    await flushAndExit(report.exitCode, output);
  }

  console.error(`Unknown command "${command}". Run "mutaprobe --help" for usage.`);
  process.exit(EXIT_CODES.CONFIG_ERROR);
}

const isEntrypoint = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`mutaprobe fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(EXIT_CODES.CONFIG_ERROR);
  });
}
