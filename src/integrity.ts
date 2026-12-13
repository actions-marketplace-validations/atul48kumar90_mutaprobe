import type { MutantOutcome, MutantSite } from './types.js';

/**
 * Positive id that is never a real mutant. Id 0 is the baseline "no mutant" arm.
 * This id keeps the original source but still takes the mutant hit-accounting path.
 */
export const CONTROL_MUTANT_ID = 1_000_000_001;

export function controlMutant(site: MutantSite): MutantSite {
  return {
    ...site,
    id: CONTROL_MUTANT_ID,
    mutatedText: site.originalText,
    fixHint: 'noop control — original source must survive this run',
  };
}

export function confirmKill(first: MutantOutcome, second: MutantOutcome): MutantOutcome {
  const firstKilled = first.status === 'KILLED' || first.status === 'KILLED_TIMEOUT';
  if (!firstKilled) return first;
  const secondKilled = second.status === 'KILLED' || second.status === 'KILLED_TIMEOUT';
  const sameFileTimeout =
    first.status === 'KILLED_TIMEOUT' &&
    second.status === 'KILLED_TIMEOUT' &&
    Boolean(first.killedBy && second.killedBy && first.killedBy.file === second.killedBy.file) &&
    (first.killedBy!.name === first.killedBy!.file || second.killedBy!.name === second.killedBy!.file);
  const sameTest =
    first.killedBy &&
    second.killedBy &&
    first.killedBy.file === second.killedBy.file &&
    (first.killedBy.name === second.killedBy.name || sameFileTimeout);
  if (secondKilled && sameTest) return first;
  return { ...first, status: 'FLAKY_KILL', killedBy: undefined };
}

export function integrityVoid(input: { control?: MutantOutcome }): { void: boolean; reason?: string } {
  if (input.control && input.control.status !== 'SURVIVED') {
    return {
      void: true,
      reason: `Control run status ${input.control.status} with no mutation active. The harness is failing on its own.`,
    };
  }
  return { void: false };
}
