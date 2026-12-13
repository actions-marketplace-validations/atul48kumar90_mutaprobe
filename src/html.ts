import type { CheckReport } from './types.js';

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatHtml(report: CheckReport): string {
  const gaps = report.outcomes.filter((o) => o.status === 'SURVIVED' || o.status === 'NO_COVERAGE' || o.status === 'FLAKY_KILL');
  const heading = report.verdict === 'VOID' ? 'mutaprobe VOID' : `mutaprobe ${report.verdict} ${report.truthScore}%`;
  const rows = gaps
    .map(
      (g) =>
        `<tr><td>${esc(g.mutant.relPath)}:${g.mutant.line}</td><td>${esc(g.mutant.operatorId)}</td><td>${esc(g.status)}</td><td><code>${esc(g.mutant.originalText)}</code></td><td><code>${esc(g.mutant.mutatedText)}</code></td></tr>`,
    )
    .join('');
  const theater = report.theaterFindings
    .map((f) => `<tr><td>${esc(f.tier)}</td><td>${esc(f.ruleId)}</td><td>${esc(f.file)}:${f.line}</td><td>${esc(f.message)}</td></tr>`)
    .join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>mutaprobe ${esc(report.verdict)}</title>
<style>body{font:14px/1.4 ui-sans-serif,system-ui,sans-serif;margin:24px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:4px 8px;text-align:left;vertical-align:top}code{white-space:pre-wrap}</style>
</head><body>
<h1>${esc(heading)}</h1>
<p>${esc(report.voidReason ?? report.errorMessage ?? '')}</p>
<h2>Theater</h2>
<table><thead><tr><th>Tier</th><th>Rule</th><th>Location</th><th>Detail</th></tr></thead><tbody>${theater}</tbody></table>
<h2>Survivors</h2>
<table><thead><tr><th>Location</th><th>Operator</th><th>Status</th><th>Original</th><th>Mutated</th></tr></thead><tbody>${rows}</tbody></table>
</body></html>
`;
}
