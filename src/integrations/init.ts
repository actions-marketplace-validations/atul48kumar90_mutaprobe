import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface InitOptions {
  cwd: string;
  claudeHook?: boolean;
  skill?: boolean;
  mcp?: boolean;
  gha?: boolean;
  all?: boolean;
}

const HOOK_COMMAND = 'npx --no-install mutaprobe check --hook';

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

function loadBundledSkill(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(selfDir, '../../skills/mutaprobe/SKILL.md'),
    path.resolve(selfDir, '../../../skills/mutaprobe/SKILL.md'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return fs.readFileSync(c, 'utf8');
  }
  return `---\nname: mutaprobe\ndescription: Verify newly written tests kill semantic mutants and have zero coverage theater before finishing a task or opening a PR.\n---\n\nRun \`npx mutaprobe check\` before claiming a task is complete.\n`;
}

export async function runInit(options: InitOptions): Promise<string[]> {
  const { cwd, all } = options;
  const wantHook = Boolean(all || options.claudeHook);
  const wantSkill = Boolean(all || options.skill);
  const wantMcp = Boolean(all || options.mcp);
  const wantGha = Boolean(all || options.gha);
  const written: string[] = [];

  if (wantHook) {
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
    const alreadyRegistered = stopHooks.some(
      (entry) =>
        Array.isArray(entry?.hooks) &&
        entry.hooks.some((h: any) => typeof h?.command === 'string' && h.command.includes('mutaprobe')),
    );
    if (!alreadyRegistered) {
      stopHooks.push({
        hooks: [{ type: 'command', command: HOOK_COMMAND }],
      });
      settings.hooks.Stop = stopHooks;
      fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
    }
    written.push('.claude/settings.local.json');
  }

  if (wantSkill) {
    const skillPath = path.join(cwd, '.agents', 'skills', 'mutaprobe', 'SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, loadBundledSkill());
    written.push('.agents/skills/mutaprobe/SKILL.md');
  }

  if (wantMcp) {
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
    config.mcpServers.mutaprobe = {
      command: 'npx',
      args: ['-y', 'mutaprobe', 'mcp'],
    };
    fs.writeFileSync(mcpPath, `${JSON.stringify(config, null, 2)}\n`);
    written.push('.mcp.json');
  }

  if (wantGha) {
    const ghaPath = path.join(cwd, '.github', 'workflows', 'mutaprobe.yml');
    fs.mkdirSync(path.dirname(ghaPath), { recursive: true });
    fs.writeFileSync(ghaPath, GHA_WORKFLOW);
    written.push('.github/workflows/mutaprobe.yml');
  }

  return written;
}
