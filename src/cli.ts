#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sliceGitDiff } from './diff.js';
import { readPackageVersion } from './exec.js';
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
          npx --yes mutaprobe@${version} check --base "origin/\$GITHUB_BASE_REF" --max-mutants 0 --format markdown > "\$REPORT_PATH"
          echo "exit_code=\$?" >> "\$GITHUB_OUTPUT"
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

function readJsonObject(filePath: string, fallback: Record<string, any> = {}): Record<string, any> {
  if (!fs.existsSync(filePath)) return { ...fallback };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, any>;
    }
  } catch {
    // ignore corrupt JSON
  }
  return { ...fallback };
}

function writeFileSafe(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function upsertNestedStopHook(filePath: string, cmd: string, mutate?: boolean): void {
  const cfg = readJsonObject(filePath, { hooks: {} });
  cfg.hooks = cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {};
  const list: any[] = Array.isArray(cfg.hooks.Stop) ? cfg.hooks.Stop : [];
  const existing = list.find(
    (e) => Array.isArray(e?.hooks) && e.hooks.some((h: any) => typeof h?.command === 'string' && h.command.includes('mutaprobe')),
  );
  if (!existing) {
    list.push({ hooks: [{ type: 'command', command: cmd }] });
    cfg.hooks.Stop = list;
    writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`);
  } else if (mutate) {
    for (const h of existing.hooks) {
      if (typeof h?.command === 'string' && h.command.includes('mutaprobe') && !h.command.includes('--mutate')) {
        h.command = `${h.command} --mutate`;
      }
    }
    writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`);
  }
}

function upsertFlatHook(
  filePath: string,
  opts: { fallback: Record<string, any>; getList: (cfg: any) => any[]; setList: (cfg: any, list: any[]) => void; entry: Record<string, any>; mutate?: boolean },
): void {
  const cfg = readJsonObject(filePath, opts.fallback);
  const list = opts.getList(cfg);
  const existing = list.find((e) => typeof e?.command === 'string' && e.command.includes('mutaprobe'));
  if (!existing) {
    list.push(opts.entry);
    opts.setList(cfg, list);
    writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`);
  } else if (opts.mutate && !existing.command.includes('--mutate')) {
    existing.command = `${existing.command} --mutate`;
    writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`);
  }
}

function upsertMcpJson(filePath: string, global?: boolean): void {
  const cfg = readJsonObject(filePath);
  cfg.mcpServers = cfg.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};
  cfg.mcpServers.mutaprobe = global
    ? { command: 'mutaprobe', args: ['mcp'] }
    : { command: 'npx', args: ['-y', 'mutaprobe', 'mcp'] };
  writeFileSafe(filePath, `${JSON.stringify(cfg, null, 2)}\n`);
}

export async function runInit(options: InitOptions): Promise<string[]> {
  const { cwd, all, mutate, global: isGlobal } = options;
  const targetDir = isGlobal ? (options.homeDir ?? os.homedir()) : cwd;
  const label = (rel: string) => (isGlobal ? `~/${rel}` : rel);
  const written: string[] = [];

  if (all || options.claudeHook) {
    const claudeSettingsRel = isGlobal ? '.claude/settings.json' : '.claude/settings.local.json';
    upsertNestedStopHook(
      path.join(targetDir, claudeSettingsRel),
      buildHookCmd('claude', { global: isGlobal, mutate }),
      mutate,
    );
    written.push(label(claudeSettingsRel));
    writeFileSafe(path.join(targetDir, '.claude', 'rules', 'mutaprobe.md'), buildClaudeRule(isGlobal));
    written.push(label('.claude/rules/mutaprobe.md'));
    if (isGlobal) {
      upsertMcpJson(path.join(targetDir, '.claude.json'), true);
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
    });
    written.push(label('.cursor/hooks.json'));
    writeFileSafe(path.join(targetDir, '.cursor', 'rules', 'mutaprobe.mdc'), buildCursorRule(isGlobal));
    written.push(label('.cursor/rules/mutaprobe.mdc'));
    if (isGlobal) {
      upsertMcpJson(path.join(targetDir, '.cursor', 'mcp.json'), true);
      written.push(label('.cursor/mcp.json'));
    }
  }

  if (all || options.codex) {
    upsertNestedStopHook(
      path.join(targetDir, '.codex', 'hooks.json'),
      buildHookCmd('codex', { global: isGlobal, mutate }),
      mutate,
    );
    written.push(label('.codex/hooks.json'));

    const codexTomlPath = path.join(targetDir, '.codex', 'config.toml');
    const existingToml = fs.existsSync(codexTomlPath) ? fs.readFileSync(codexTomlPath, 'utf8') : '';
    if (!existingToml.includes('[mcp_servers.mutaprobe]')) {
      const block = isGlobal
        ? `[mcp_servers.mutaprobe]\ncommand = "mutaprobe"\nargs = ["mcp"]\n`
        : `[mcp_servers.mutaprobe]\ncommand = "npx"\nargs = ["-y", "mutaprobe", "mcp"]\n`;
      writeFileSafe(codexTomlPath, `${existingToml.trimEnd()}${existingToml.trim() ? '\n' : ''}${block}`);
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
    });
    written.push(label('.agents/hooks.json'));
    upsertMcpJson(path.join(targetDir, '.agents', 'mcp_config.json'), isGlobal);
    written.push(label('.agents/mcp_config.json'));
  }

  if (!isGlobal && (all || options.copilot)) {
    const cmd = buildHookCmd('copilot', { global: false, mutate });
    writeFileSafe(
      path.join(cwd, '.github', 'hooks', 'mutaprobe.json'),
      `${JSON.stringify({ version: 1, hooks: { agentStop: [{ type: 'command', command: cmd, bash: cmd, powershell: cmd }] } }, null, 2)}\n`,
    );
    written.push('.github/hooks/mutaprobe.json');
    writeFileSafe(path.join(cwd, '.github', 'instructions', 'mutaprobe.instructions.md'), COPILOT_INSTRUCTION);
    written.push('.github/instructions/mutaprobe.instructions.md');
  }

  if (all || options.skill) {
    writeFileSafe(path.join(targetDir, '.agents', 'skills', 'mutaprobe', 'SKILL.md'), loadBundledSkill());
    written.push(label('.agents/skills/mutaprobe/SKILL.md'));
  }

  if (!isGlobal && (all || options.mcp)) {
    upsertMcpJson(path.join(cwd, '.mcp.json'), false);
    written.push('.mcp.json');
  }

  if (!isGlobal && (all || options.gha)) {
    writeFileSafe(path.join(cwd, '.github', 'workflows', 'mutaprobe.yml'), buildGhaWorkflow());
    written.push('.github/workflows/mutaprobe.yml');
  }

  return written;
}

function computeTreeHash(cwd: string): string {
  try {
    const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const diff = execFileSync('git', ['diff', 'HEAD', '--stat'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return crypto.createHash('sha256').update(status).update('\0').update(diff).digest('hex').slice(0, 16);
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

  let statePath: string | null = null;
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    statePath = path.resolve(cwd, gitDir, 'mutaprobe-hook-state.json');
  } catch {
    statePath = null;
  }

  const treeHash = computeTreeHash(cwd);
  let prev: { treeHash: string; blockCount: number } | null = null;
  if (statePath && fs.existsSync(statePath)) {
    try {
      prev = JSON.parse(fs.readFileSync(statePath, 'utf8')) as { treeHash: string; blockCount: number };
    } catch {
      prev = null;
    }
  }
  const blockCount = prev && prev.treeHash === treeHash ? prev.blockCount + 1 : 1;
  if (statePath) {
    try {
      fs.writeFileSync(statePath, JSON.stringify({ treeHash, blockCount }));
    } catch {
      // non-fatal
    }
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
  --format <fmt>                Output format: text | json | markdown | hook | sarif (default: text)
  --sarif-out <path>            Also write a SARIF 2.1.0 report to <path> (for GitHub Code Scanning)
  --no-cache                    Disable incremental .git/mutaprobe-cache.json mutant cache
  --baseline <path>             Compare score against a baseline snapshot JSON file
  --write-baseline <path>       Save current run metrics as a baseline snapshot JSON file
  --ratchet                     Gate on score regression below --baseline (plus critical test theater)
  --min-score <0..100>          Fail if Test Truth Score is below threshold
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

  if (command === 'audit' || command === 'check') {
    const format = values.format as ReportFormat;
    if (!['text', 'json', 'markdown', 'hook', 'sarif'].includes(format)) {
      console.error(`Invalid --format "${format}". Expected text | json | markdown | hook | sarif.`);
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }
    const mode: DiffMode = values.files && values.files.length > 0
      ? 'files'
      : values.base
        ? 'range'
        : values.staged
          ? 'staged'
          : 'working';
    const maxMutants = values['max-mutants'] !== undefined
      ? Number(values['max-mutants'])
      : values.ci
        ? 0
        : 30;
    if (!Number.isInteger(maxMutants) || maxMutants < 0) {
      console.error(`Invalid --max-mutants "${values['max-mutants']}". Expected a non-negative integer.`);
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }

    let minScore: number | undefined;
    if (values['min-score'] !== undefined) {
      minScore = Number(values['min-score']);
      if (!Number.isInteger(minScore) || minScore < 0 || minScore > 100) {
        console.error(`Invalid --min-score "${values['min-score']}". Expected an integer between 0 and 100.`);
        process.exit(EXIT_CODES.CONFIG_ERROR);
      }
    }

    if (values.ratchet && !values.baseline) {
      console.error('Invalid flags: --ratchet requires --baseline <path> (initialize one with --write-baseline <path>).');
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
      files: values.files,
      ignore: values.ignore,
      strict: values.strict,
      baselinePath: values.baseline,
      writeBaselinePath: values['write-baseline'],
      ratchet: values.ratchet,
      minScore,
    };
    const report =
      command === 'audit'
        ? await runAudit(sharedOpts)
        : await runCheck({ ...sharedOpts, runner, maxMutants, noCache: values['no-cache'] });

    if (values['sarif-out']) {
      const outPath = path.resolve(cwd, values['sarif-out']);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${formatSarif(report, readPackageVersion())}\n`);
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
