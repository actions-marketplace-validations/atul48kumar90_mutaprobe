#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { runAudit, runCheck } from '../core/orchestrator.js';
import { formatReport, type ReportFormat } from '../core/reporter.js';
import { EXIT_CODES } from '../core/types.js';
import { runClaudeStopHook } from './claude-hook.js';
import { runInit } from './init.js';
import { startMcpServer } from './mcp-server.js';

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
  --mutate                      Opt-in warm mutation testing inside --hook mode
  --ci                          Alias for --max-mutants 0
  -h, --help                    Show help
  -v, --version                 Show version

Flags (init):
  --claude-hook                 Install <100ms Stop hook into .claude/settings.local.json
  --skill                       Install cross-harness SKILL.md into .agents/skills/mutaprobe/
  --mcp                         Add mutaprobe server to .mcp.json
  --gha                         Write .github/workflows/mutaprobe.yml
  --all                         Install all four integrations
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
      values['claude-hook'] || values.skill || values.mcp || values.gha || values.all,
    );
    const written = await runInit({
      cwd,
      claudeHook: values['claude-hook'],
      skill: values.skill,
      mcp: values.mcp,
      gha: values.gha,
      all: values.all || !anyFlag,
    });
    console.log(`mutaprobe initialized:\n${written.map((f) => `  - ${f}`).join('\n')}`);
    process.exit(EXIT_CODES.PASS);
  }

  if (command === 'check' && values.hook) {
    const res = await runClaudeStopHook({
      cwd,
      mutate: values.mutate,
      strict: values.strict,
    });
    if (res.output) {
      if (res.exitCode === EXIT_CODES.HOOK_BLOCK) {
        console.error(res.output);
      } else {
        console.log(res.output);
      }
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
        : await runCheck({
            cwd,
            mode,
            baseRef: values.base,
            files: values.files,
            maxMutants,
            strict: values.strict,
          });

    console.log(formatReport(report, format));
    process.exit(report.exitCode);
  }

  console.error(`Unknown command "${command}". Run "mutaprobe --help" for usage.`);
  process.exit(EXIT_CODES.CONFIG_ERROR);
}

main().catch((err) => {
  console.error(`mutaprobe fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(EXIT_CODES.CONFIG_ERROR);
});
