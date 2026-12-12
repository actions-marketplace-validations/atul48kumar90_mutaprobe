#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sliceGitDiff } from './diff.js';
import { EXIT_CODES, formatReport, runAudit, runCheck, type ReportFormat } from './index.js';
import { startMcpServer } from './mcp.js';

const HOOK_COMMAND = 'npx --no-install mutaprobe check --hook';
const CURSOR_HOOK_COMMAND = 'npx --no-install mutaprobe check --cursor-hook';

const GHA_WORKFLOW = `name: mutaprobe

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
        run: |
          npx mutaprobe check --base "origin/\${{ github.base_ref }}" --max-mutants 0 --format markdown > mutaprobe-report.md
          echo "exit_code=\$?" >> "\$GITHUB_OUTPUT"
      - name: Post sticky PR report
        uses: actions/github-script@v7
        with:
          script: |
            const fs = require('fs');
            const body = fs.readFileSync('mutaprobe-report.md', 'utf8');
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
      - name: Gate PR on critical test gaps
        if: steps.mutaprobe.outputs.exit_code != '0'
        run: exit \${{ steps.mutaprobe.outputs.exit_code }}
`;

export interface InitOptions {
  cwd: string;
  claudeHook?: boolean;
  cursorHook?: boolean;
  skill?: boolean;
  mcp?: boolean;
  gha?: boolean;
  all?: boolean;
}

function loadBundledSkill(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(selfDir, '../skills/mutaprobe/SKILL.md'),
    path.resolve(selfDir, '../../skills/mutaprobe/SKILL.md'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return fs.readFileSync(c, 'utf8');
  }
  return `---\nname: mutaprobe\ndescription: Verify newly written tests kill semantic mutants and have zero coverage theater before finishing a task or opening a PR.\n---\n\nRun \`npx mutaprobe check\` before claiming a task is complete.\n`;
}

export async function runInit(options: InitOptions): Promise<string[]> {
  const { cwd, all } = options;
  const written: string[] = [];

  if (all || options.claudeHook) {
    const settingsPath = path.join(cwd, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    let settings: Record<string, any> = {};
    if (fs.existsSync(settingsPath)) {
      try {
        settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, any>;
      } catch {
        settings = {};
      }
    }
    settings.hooks = settings.hooks ?? {};
    const stopHooks: any[] = Array.isArray(settings.hooks.Stop) ? settings.hooks.Stop : [];
    const exists = stopHooks.some(
      (e) => Array.isArray(e?.hooks) && e.hooks.some((h: any) => typeof h?.command === 'string' && h.command.includes('mutaprobe')),
    );
    if (!exists) {
      stopHooks.push({ hooks: [{ type: 'command', command: HOOK_COMMAND }] });
      settings.hooks.Stop = stopHooks;
      fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    }
    written.push('.claude/settings.local.json');
  }

  if (all || options.cursorHook) {
    const cursorHooksPath = path.join(cwd, '.cursor', 'hooks.json');
    fs.mkdirSync(path.dirname(cursorHooksPath), { recursive: true });
    let cfg: Record<string, any> = { version: 1, hooks: {} };
    if (fs.existsSync(cursorHooksPath)) {
      try {
        cfg = JSON.parse(fs.readFileSync(cursorHooksPath, 'utf8')) as Record<string, any>;
      } catch {
        cfg = { version: 1, hooks: {} };
      }
    }
    cfg.version = cfg.version ?? 1;
    cfg.hooks = cfg.hooks ?? {};
    const stopHooks: any[] = Array.isArray(cfg.hooks.stop) ? cfg.hooks.stop : [];
    const exists = stopHooks.some(
      (e) => typeof e?.command === 'string' && e.command.includes('mutaprobe'),
    );
    if (!exists) {
      stopHooks.push({ command: CURSOR_HOOK_COMMAND, loop_limit: 2 });
      cfg.hooks.stop = stopHooks;
      fs.writeFileSync(cursorHooksPath, `${JSON.stringify(cfg, null, 2)}\n`);
    }
    written.push('.cursor/hooks.json');
  }

  if (all || options.skill) {
    const skillPath = path.join(cwd, '.agents', 'skills', 'mutaprobe', 'SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, loadBundledSkill());
    written.push('.agents/skills/mutaprobe/SKILL.md');
  }

  if (all || options.mcp) {
    const mcpPath = path.join(cwd, '.mcp.json');
    let config: Record<string, any> = {};
    if (fs.existsSync(mcpPath)) {
      try {
        config = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) as Record<string, any>;
      } catch {
        config = {};
      }
    }
    config.mcpServers = config.mcpServers ?? {};
    config.mcpServers.mutaprobe = { command: 'npx', args: ['-y', 'mutaprobe', 'mcp'] };
    fs.writeFileSync(mcpPath, `${JSON.stringify(config, null, 2)}\n`);
    written.push('.mcp.json');
  }

  if (all || options.gha) {
    const ghaPath = path.join(cwd, '.github', 'workflows', 'mutaprobe.yml');
    fs.mkdirSync(path.dirname(ghaPath), { recursive: true });
    fs.writeFileSync(ghaPath, GHA_WORKFLOW);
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

  const report = mutate
    ? await runCheck({ cwd, mode: 'working', strict, hookMode: true, maxMutants: 20 })
    : await runAudit({ cwd, mode: 'working', strict, hookMode: true });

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

export async function runCursorStopHook(options: {
  cwd: string;
  stdinJson?: string;
  mutate?: boolean;
  strict?: boolean;
}): Promise<{ exitCode: number; stdout: string }> {
  // Never hijack aborted/errored turns; only follow up on normal agent completion
  if (options.stdinJson) {
    try {
      const payload = JSON.parse(options.stdinJson) as { status?: string };
      if (payload.status && payload.status !== 'completed') {
        return { exitCode: EXIT_CODES.PASS, stdout: '{}' };
      }
    } catch {
      // ignore non-JSON stdin
    }
  }

  const res = await runClaudeStopHook({
    cwd: options.cwd,
    mutate: options.mutate,
    strict: options.strict,
  });

  if (res.exitCode === EXIT_CODES.HOOK_BLOCK && res.output) {
    return {
      exitCode: EXIT_CODES.PASS,
      stdout: JSON.stringify({ followup_message: res.output }),
    };
  }
  return { exitCode: EXIT_CODES.PASS, stdout: '{}' };
}

const HELP = `mutaprobe — sub-second Mutant Schemata & AI test-theater detector

Usage:
  mutaprobe [check] [options]   Run static test-theater audit + warm Vitest Mutant Schemata
  mutaprobe audit [options]     Run <100ms runner-agnostic static AI test-theater audit only
  mutaprobe init [flags]        Install Claude Code Stop hook, SKILL.md, MCP config, or GitHub Action
  mutaprobe mcp                 Start 2-tool stdio JSON-RPC 2.0 MCP server

Options (check / audit):
  --base <ref>                  Diff against git base ref (e.g. origin/main)
  --staged                      Inspect staged git changes only
  --files <path>                Explicit file(s) to check (repeatable)
  --max-mutants <n>             Max mutants to test (default 30; 0 = unlimited)
  --strict                      Also fail on HIGH-tier boundary/logic survivors & weak assertions
  --format <fmt>                Output format: text | json | markdown | hook (default: text)
  --hook                        Run in <100ms Claude Code Stop hook mode (exit 2 on block)
  --cursor-hook                 Run in Cursor .cursor/hooks.json stop hook mode (followup_message JSON)
  --mutate                      Opt-in warm mutation testing inside --hook / --cursor-hook mode
  --ci                          Alias for --max-mutants 0
  -h, --help                    Show help
  -v, --version                 Show version

Flags (init):
  --claude-hook                 Install <100ms Stop hook into .claude/settings.local.json
  --cursor-hook                 Install Cursor stop auto-fix loop into .cursor/hooks.json
  --skill                       Install cross-harness SKILL.md into .agents/skills/mutaprobe/
  --mcp                         Add mutaprobe server to .mcp.json
  --gha                         Write .github/workflows/mutaprobe.yml
  --all                         Install all integrations (Claude hook, Cursor hook, skill, MCP, GHA)
`;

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
        'max-mutants': { type: 'string' },
        strict: { type: 'boolean', default: false },
        format: { type: 'string', default: 'text' },
        hook: { type: 'boolean', default: false },
        'cursor-hook': { type: 'boolean', default: false },
        mutate: { type: 'boolean', default: false },
        ci: { type: 'boolean', default: false },
        'claude-hook': { type: 'boolean', default: false },
        skill: { type: 'boolean', default: false },
        mcp: { type: 'boolean', default: false },
        gha: { type: 'boolean', default: false },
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
    console.log('0.1.0');
    process.exit(EXIT_CODES.PASS);
  }

  const cwd = process.cwd();

  if (command === 'mcp') {
    startMcpServer(cwd);
    return;
  }

  if (command === 'init') {
    const anyFlag = Boolean(
      values['claude-hook'] ||
        values['cursor-hook'] ||
        values.skill ||
        values.mcp ||
        values.gha ||
        values.all,
    );
    const written = await runInit({
      cwd,
      claudeHook: values['claude-hook'],
      cursorHook: values['cursor-hook'],
      skill: values.skill,
      mcp: values.mcp,
      gha: values.gha,
      all: values.all || !anyFlag,
    });
    console.log(`mutaprobe initialized:\n${written.map((f) => `  - ${f}`).join('\n')}`);
    process.exit(EXIT_CODES.PASS);
  }

  if (command === 'check' && values['cursor-hook']) {
    let stdinJson = '';
    if (!process.stdin.isTTY) {
      try {
        stdinJson = fs.readFileSync(0, 'utf8');
      } catch {
        stdinJson = '';
      }
    }
    const res = await runCursorStopHook({
      cwd,
      stdinJson,
      mutate: values.mutate,
      strict: values.strict,
    });
    console.log(res.stdout);
    process.exit(res.exitCode);
  }

  if (command === 'check' && values.hook) {
    const res = await runClaudeStopHook({ cwd, mutate: values.mutate, strict: values.strict });
    if (res.output) {
      if (res.exitCode === EXIT_CODES.HOOK_BLOCK) console.error(res.output);
      else console.log(res.output);
    }
    process.exit(res.exitCode);
  }

  if (command === 'audit' || command === 'check') {
    const format = values.format as ReportFormat;
    if (!['text', 'json', 'markdown', 'hook'].includes(format)) {
      console.error(`Invalid --format "${format}". Expected text | json | markdown | hook.`);
      process.exit(EXIT_CODES.CONFIG_ERROR);
    }
    const mode = values.files && values.files.length > 0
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

    const report =
      command === 'audit'
        ? await runAudit({ cwd, mode, baseRef: values.base, files: values.files, strict: values.strict })
        : await runCheck({ cwd, mode, baseRef: values.base, files: values.files, maxMutants, strict: values.strict });

    console.log(formatReport(report, format));
    process.exit(report.exitCode);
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
