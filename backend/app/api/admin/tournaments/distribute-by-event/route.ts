// ==========================================
// Admin API: Distribute Tournament Rewards by Event (manual trigger)
// ==========================================
// The lifecycle cycle (cron) distributes automatically; this route lets an operator run one event now.
// Body: { eventObjectId }. Shares the same implementation as the cycle.

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { verifyApiKey } from '@/lib/auth';
import { distributeEventRewards } from '@/lib/services/tournament/distribute-event';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(async (request: NextRequest) => {
  if (!verifyApiKey(request)) {
    throw new Error('Unauthorized. Valid API key required (X-API-Key or Authorization: Bearer).');
  }
  const body = await getRequestBody<{ eventObjectId: string }>(request);
  const eventObjectId = body?.eventObjectId?.trim();
  if (!eventObjectId) {
    throw new Error('eventObjectId is required');
  }
  const result = await distributeEventRewards(eventObjectId);
  const { markStoredTournamentDistributed } = await import('@/lib/cache/public-nonuser-data-cache');
  markStoredTournamentDistributed(eventObjectId);
  return result;
});
