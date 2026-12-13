import crypto from 'node:crypto';
import path from 'node:path';
import { readPackageVersion } from './exec.js';
import type { CheckReport, MutantOperatorId, Severity, TheaterRuleId } from './types.js';

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  defaultConfiguration: { level: 'error' | 'warning' };
  properties: { tags: string[]; precision: 'high' | 'very-high' };
}

const THEATER_RULE_DESCRIPTIONS: Record<TheaterRuleId, { tier: Severity; summary: string }> = {
  SELF_MOCKING_TARGET: {
    tier: 'CRITICAL',
    summary: 'Test mocks the subject module under test instead of exercising real implementation.',
  },
  ZERO_ASSERTION_TEST: {
    tier: 'CRITICAL',
    summary: 'Test executes code with zero assertions.',
  },
  ASSERTION_REMOVED_IN_DIFF: {
    tier: 'CRITICAL',
    summary: 'Diff removed more assertions than it added.',
  },
  ASSERTION_WEAKENED_IN_DIFF: {
    tier: 'CRITICAL',
    summary: 'Diff replaced strong behavioral assertions with weak existence/non-throw assertions.',
  },
  COMMENTED_OUT_ASSERTION: {
    tier: 'CRITICAL',
    summary: 'Diff commented out an assertion instead of fixing the underlying test or behavior.',
  },
  SWALLOWED_ERROR_IN_TEST: {
    tier: 'CRITICAL',
    summary: 'Empty or log-only catch/except block inside a test swallows errors.',
  },
  TEST_SKIPPED_OR_FOCUSED: {
    tier: 'CRITICAL',
    summary: 'Skipped or focused test marker added in diff.',
  },
  TAUTOLOGY_ASSERTION: {
    tier: 'CRITICAL',
    summary: 'Tautological assertion compares identical operands or constant truth.',
  },
  WEAK_ASSERTION_ONLY: {
    tier: 'HIGH',
    summary: 'Test only checks existence or non-throw without verifying concrete behavior.',
  },
  MOCK_ONLY_ASSERTION: {
    tier: 'HIGH',
    summary: 'Test only asserts mock call counts/args without checking outputs or state.',
  },
  MOCK_ECHO_ASSERTION: {
    tier: 'HIGH',
    summary: 'Test only asserts that a mocked dependency echoed back its hardcoded stub value.',
  },
  SNAPSHOT_ONLY_ASSERTION: {
    tier: 'HIGH',
    summary: 'Test only relies on snapshot assertions without verifying explicit behavioral expectations.',
  },
  TEST_NODE_REMOVED_IN_DIFF: {
    tier: 'CRITICAL',
    summary: 'Diff removed a test title that is no longer in the file.',
  },
  TIMEOUT_WIDENED_IN_DIFF: {
    tier: 'CRITICAL',
    summary: 'Diff raised a test timeout.',
  },
  RETRY_ADDED_IN_DIFF: {
    tier: 'CRITICAL',
    summary: 'Diff added a retry that can hide a failing test.',
  },
  SNAPSHOT_OR_GOLDEN_UPDATED_IN_DIFF: {
    tier: 'HIGH',
    summary: 'Diff updated a snapshot or golden file.',
  },
  XFAIL_ADDED_IN_DIFF: {
    tier: 'CRITICAL',
    summary: 'Diff marked a test as an expected failure.',
  },
};

const MUTANT_RULE_DESCRIPTIONS: Record<MutantOperatorId, { tier: Severity; summary: string }> = {
  GUARD_FORCE_TRUE: { tier: 'CRITICAL', summary: 'Conditional guard survived being forced true.' },
  GUARD_FORCE_FALSE: { tier: 'CRITICAL', summary: 'Conditional guard survived being forced false.' },
  EARLY_RETURN_DROP: { tier: 'CRITICAL', summary: 'Early return statement survived removal.' },
  THROW_DROP: { tier: 'CRITICAL', summary: 'Error throw/raise statement survived removal.' },
  AWAIT_DROP: { tier: 'CRITICAL', summary: 'Dropping await went undetected by tests.' },
  CATCH_SWALLOW: { tier: 'CRITICAL', summary: 'Error handler inside catch/except survived removal.' },
  ASYNC_PROMISE_DROP: { tier: 'CRITICAL', summary: 'Promise failure propagation or .catch recovery survived mutation.' },
  BOUNDARY_SHIFT: { tier: 'HIGH', summary: 'Comparison boundary operator survived shift (< vs <=, > vs >=).' },
  EQUALITY_FLIP: { tier: 'HIGH', summary: 'Equality comparison survived inversion (=== vs !==).' },
  LOGICAL_OR_RETURN_FLIP: { tier: 'HIGH', summary: 'Logical/nullish operator or boolean return survived flip.' },
  ARRAY_METHOD_FLIP: { tier: 'HIGH', summary: 'Array predicate/method (.some/.every/.filter) survived mutation.' },
  TERNARY_BRANCH_FLIP: { tier: 'HIGH', summary: 'Ternary conditional branches survived inversion.' },
};

function toSarifLevel(tier: Severity): 'error' | 'warning' {
  return tier === 'CRITICAL' ? 'error' : 'warning';
}

function normalizeSarifUri(file: string): string {
  const posix = path.posix
    .normalize(file.replace(/\\/g, '/'))
    .replace(/^\/+/, '')
    .replace(/^(\.\.\/)+/, '');
  return posix
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function makeFingerprint(parts: string[]): string {
  return crypto.createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32);
}

function compact(text: string, maxLen = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

export function formatSarif(report: CheckReport, version = readPackageVersion()): string {
  const rulesMap = new Map<string, SarifRule>();

  for (const [id, info] of Object.entries(THEATER_RULE_DESCRIPTIONS) as [
    TheaterRuleId,
    { tier: Severity; summary: string },
  ][]) {
    rulesMap.set(id, {
      id,
      name: id,
      shortDescription: { text: info.summary },
      defaultConfiguration: { level: toSarifLevel(info.tier) },
      properties: { tags: ['testing', 'test-theater', 'mutaprobe'], precision: 'very-high' },
    });
  }

  for (const [id, info] of Object.entries(MUTANT_RULE_DESCRIPTIONS) as [
    MutantOperatorId,
    { tier: Severity; summary: string },
  ][]) {
    const ruleId = `mutaprobe/${id}`;
    rulesMap.set(ruleId, {
      id: ruleId,
      name: id,
      shortDescription: { text: info.summary },
      defaultConfiguration: { level: toSarifLevel(info.tier) },
      properties: { tags: ['testing', 'mutation-testing', 'mutaprobe'], precision: 'high' },
    });
  }

  const results: Record<string, unknown>[] = [];

  for (const f of report.theaterFindings) {
    const uri = normalizeSarifUri(f.file);
    const startLine = Math.max(1, f.line);
    results.push({
      ruleId: f.ruleId,
      level: toSarifLevel(f.tier),
      message: { text: f.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: { startLine },
          },
        },
      ],
      partialFingerprints: {
        primaryLocationLineHash: makeFingerprint(['theater', f.ruleId, uri, String(startLine)]),
      },
    });
  }

  for (const o of report.outcomes) {
    if (o.status !== 'SURVIVED' && o.status !== 'NO_COVERAGE' && o.status !== 'FLAKY_KILL') continue;
    const ruleId = `mutaprobe/${o.mutant.operatorId}`;
    const uri = normalizeSarifUri(o.mutant.relPath);
    const startLine = Math.max(1, o.mutant.line);
    const startColumn = Math.max(1, o.mutant.column);
    const targetHint = o.repairTarget?.suggestedTestFile
      ? ` Target test: ${o.repairTarget.suggestedTestFile}.`
      : '';
    const statusVerb =
      o.status === 'NO_COVERAGE'
        ? 'Mutant uncovered'
        : o.status === 'FLAKY_KILL'
          ? 'Mutant kill was flaky'
          : 'Mutant survived';
    const text = `[${o.status}] ${statusVerb} (${compact(o.mutant.originalText)} -> ${compact(o.mutant.mutatedText)}). ${o.mutant.fixHint}${targetHint}`;

    results.push({
      ruleId,
      level: toSarifLevel(o.mutant.tier),
      message: { text },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri },
            region: { startLine, startColumn },
          },
        },
      ],
      partialFingerprints: {
        primaryLocationLineHash: makeFingerprint([
          'mutant',
          ruleId,
          uri,
          String(startLine),
          o.mutant.originalText,
          o.mutant.mutatedText,
        ]),
      },
    });
  }

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'mutaprobe',
            version,
            informationUri: 'https://github.com/atul48kumar90/mutaprobe',
            rules: [...rulesMap.values()],
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
