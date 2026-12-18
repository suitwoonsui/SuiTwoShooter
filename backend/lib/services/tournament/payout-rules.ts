// Shooter tournament payout rules. The platform enforces whatever the event stores
// and whatever this call supplies. It does not choose the headcount or the creation-fee percent.
// The ante is always returned in full on a refund. This percent is only the creation fee.

/** Unique entrants required before ranked rewards are paid. */
export const SHOOTER_MIN_UNIQUE_PARTICIPANTS = 3;

/** Longest a tournament may run, from start to end. A game rule, checked before create and edit. */
export const MAX_TOURNAMENT_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

export function tournamentDurationError(startTime: number, endTime: number): string | null {
  if (!(endTime > startTime)) return null;
  if (endTime - startTime > MAX_TOURNAMENT_DURATION_MS) {
    return 'A tournament can run for at most 30 days.';
  }
  return null;
}

export function shooterTournamentRules(): Record<string, unknown> {
  return {
    minUniqueParticipants: SHOOTER_MIN_UNIQUE_PARTICIPANTS,
  };
}

export function shooterDistributionCallRules(input?: {
  creationFeeRefundPercent?: number;
}): {
  minUniqueParticipants: number;
  creationFeeRefundPercent?: number;
} {
  const pct = input?.creationFeeRefundPercent;
  const percent =
    typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100 ? Math.floor(pct) : undefined;
  return {
    minUniqueParticipants: SHOOTER_MIN_UNIQUE_PARTICIPANTS,
    ...(percent !== undefined ? { creationFeeRefundPercent: percent } : {}),
  };
}
