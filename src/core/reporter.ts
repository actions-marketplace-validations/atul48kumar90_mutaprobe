import type { CheckReport, MutantOutcome } from './types.js';

export type ReportFormat = 'text' | 'json' | 'markdown' | 'hook';

function escapeMd(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatGaps(outcomes: MutantOutcome[]): MutantOutcome[] {
  return outcomes.filter((o) => o.status === 'SURVIVED' || o.status === 'NO_COVERAGE');
}

export function formatReport(report: CheckReport, format: ReportFormat): string {
  if (format === 'json') {
    return JSON.stringify(report, null, 2);
  }

  const gaps = formatGaps(report.outcomes);

  if (format === 'hook') {
    const lines: string[] = [];
    lines.push(
      `[mutaprobe] ${report.verdict} (truth=${report.truthScore}%, ${report.elapsedMs}ms, files=${report.filesScanned})`,
    );
    for (const f of report.theaterFindings.slice(0, 8)) {
      lines.push(`- [${f.tier}] ${f.ruleId} ${f.file}:${f.line} — ${f.message}`);
    }
    for (const g of gaps.slice(0, 8)) {
      lines.push(
        `- [${g.mutant.tier}] ${g.status} ${g.mutant.relPath}:${g.mutant.line} (${g.mutant.operatorId}): ${g.mutant.fixHint}`,
      );
    }
    if (report.errorMessage) {
      lines.push(`- ERROR: ${report.errorMessage}`);
    }
    lines.push('Fix these test gaps with real behavioral assertions before finishing.');
    return lines.slice(0, 24).join('\n');
  }

  if (format === 'markdown') {
    const icon =
      report.verdict === 'PASS' || report.verdict === 'NO_EXECUTABLE_CHANGES' ? '✅' : '❌';
    const lines: string[] = [
      '<!-- mutaprobe-report -->',
      `## ${icon} mutaprobe — Test Truth Score: ${report.truthScore}%`,
      '',
      `**Verdict:** \`${report.verdict}\` · **Mode:** \`${report.mode}\`${report.baseRef ? ` (\`${report.baseRef}\`)` : ''} · **Files:** ${report.filesScanned} · **Mutants:** ${report.summary.killed + report.summary.timeout}/${report.mutantsGenerated} killed (${report.summary.survived} survived, ${report.summary.noCoverage} uncovered) · **Time:** ${report.elapsedMs}ms`,
      '',
    ];

    if (report.errorMessage) {
      lines.push(`> **Error:** ${report.errorMessage}`, '');
    }

    if (report.theaterFindings.length > 0) {
      lines.push(
        '### Test-Theater Findings',
        '| Tier | Rule | Location | Detail |',
        '|---|---|---|---|',
      );
      for (const f of report.theaterFindings) {
        lines.push(`| **${f.tier}** | \`${f.ruleId}\` | \`${f.file}:${f.line}\` | ${escapeMd(f.message)} |`);
      }
      lines.push('');
    }

    if (gaps.length > 0) {
      lines.push(
        '### Surviving / Uncovered Mutants',
        '| Tier | Status | Location | Mutation | How to Fix |',
        '|---|---|---|---|---|',
      );
      for (const g of gaps) {
        const mut = `\`${escapeMd(g.mutant.originalText)}\` → \`${escapeMd(g.mutant.mutatedText)}\``;
        lines.push(
          `| **${g.mutant.tier}** | \`${g.status}\` | \`${g.mutant.relPath}:${g.mutant.line}\` | ${mut} | ${escapeMd(g.mutant.fixHint)} |`,
        );
      }
      lines.push('');
    }

    if (report.theaterFindings.length === 0 && gaps.length === 0 && !report.errorMessage) {
      lines.push('All changed executable logic and tests passed verification.', '');
    }

    lines.push(
      '<sub>Mutation testing verifies tests notice code regressions; it does not prove requirements are right. Pair with spec review.</sub>',
    );
    return lines.join('\n');
  }

  // Default: compact human terminal output
  const lines: string[] = [];
  lines.push(
    `mutaprobe ${report.verdict}  score=${report.truthScore}%  mutants=${report.summary.killed + report.summary.timeout}/${report.mutantsGenerated} killed (${report.summary.survived} survived, ${report.summary.noCoverage} uncovered)  theater=${report.theaterFindings.length}  time=${report.elapsedMs}ms`,
  );

  if (report.errorMessage) {
    lines.push(`  error: ${report.errorMessage}`);
  }

  if (report.theaterFindings.length > 0) {
    lines.push('');
    lines.push('Test-Theater Findings:');
    for (const f of report.theaterFindings) {
      lines.push(`  [${f.tier}] ${f.file}:${f.line}  ${f.ruleId}`);
      lines.push(`    ${f.message}`);
    }
  }

  if (gaps.length > 0) {
    lines.push('');
    lines.push('Surviving / Uncovered Mutants:');
    for (const g of gaps) {
      lines.push(
        `  [${g.mutant.tier}] ${g.status}  ${g.mutant.relPath}:${g.mutant.line}  (${g.mutant.operatorId})`,
      );
      lines.push(`    - ${g.mutant.originalText}`);
      lines.push(`    + ${g.mutant.mutatedText}`);
      lines.push(`    fix: ${g.mutant.fixHint}`);
    }
  }

  return lines.join('\n');
}
