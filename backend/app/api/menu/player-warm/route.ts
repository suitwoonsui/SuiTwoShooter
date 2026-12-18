// ==========================================
// Player session warm — populate server-side caches on wallet connect.
// Parallel Hydroscope stats + reservoir so GET /api/stats and /api/reservoir/[addr] hit cache.
// (Milestone claims are warmed without blocking this path — see prefetch after loading UI closes.)
// Query: address (required), refresh=1 to bust caches first (e.g. forced GameDataFlow reload).
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { PlatformValidators } from '@/lib/services/platform/validators/platform-validators';
import {
  buildPlatformCallOptions,
  invalidatePlayerGamePassCacheForAddress,
  invalidatePlayerStatsCacheForAddress,
  platformGamePassClient,
  platformGameScoreClient,
} from '@/lib/services/platform/client/platform-client';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000000000000000000000000000';
const WARM_SLOT = '__shooterPlayerWarmInFlight';

function warmInFlight(): Map<string, Promise<Record<string, unknown>>> {
  const slot = globalThis as typeof globalThis & {
    [WARM_SLOT]?: Map<string, Promise<Record<string, unknown>>>;
  };
  if (!slot[WARM_SLOT]) slot[WARM_SLOT] = new Map();
  return slot[WARM_SLOT];
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const GET = withApiHandler(
  async (request: NextRequest) => {
    const url = new URL(request.url);
    const address = (url.searchParams.get('address') || '').trim();
    const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';

    if (!address) {
      return { success: false, error: 'address query parameter is required' };
    }
    if (address === ZERO_ADDRESS || address.toLowerCase() === ZERO_ADDRESS) {
      return { success: true, warmed: false, reason: 'zero_address' };
    }

    PlatformValidators.validateAddress(address);

    const key = `${address.toLowerCase()}|${refresh ? '1' : '0'}`;
    const inflight = warmInFlight();
    const existing = inflight.get(key);
    if (existing) return existing;

    const load = (async () => {
      if (refresh) {
        invalidatePlayerStatsCacheForAddress(address);
        invalidatePlayerGamePassCacheForAddress(address);
      }

      const platformOptions = buildPlatformCallOptions(request, undefined);
      const { getTournamentService } = await import('@/lib/services/tournament/core/tournament-service');

      const started = Date.now();
      const [stats, gamePass, entered] = await Promise.all([
        platformGameScoreClient.getPlayerStats(address, platformOptions),
        platformGamePassClient.getGamePassStatus(address, platformOptions),
        getTournamentService()
          .refreshPlayerEnteredTournaments(address, platformOptions)
          .then((rows) => ({ success: true as const, count: rows.length }))
          .catch(() => ({ success: false as const, count: 0 })),
      ]);

      PlatformLogger.debug('[PLAYER WARM] Session caches populated', {
        address: `${address.slice(0, 10)}…`,
        statsOk: stats.success,
        gamePassOk: gamePass.success,
        enteredOk: entered.success,
        enteredCount: entered.count,
        refresh,
        elapsedMs: Date.now() - started,
      });

      return {
        success: true,
        warmed: true,
        refresh,
        stats: { success: stats.success },
        gamePass: { success: gamePass.success },
        warmedAt: Date.now(),
      };
    })();

    inflight.set(key, load);
    try {
      return await load;
    } finally {
      if (inflight.get(key) === load) inflight.delete(key);
    }
  },
  { logRequest: false }
);
