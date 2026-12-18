// ==========================================
// Admin API - Discover Wallets with Stats
// ==========================================
// Wallets are players who have a Wake aggregate or a stored run.
// The Wake stat board for the current app can be empty while per-player stats exist.

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import {
  buildPlatformCallOptions,
  platformGameScoreClient,
  platformStatsClient,
} from '@/lib/services/platform/client/platform-client';
import { listLeaderboardPlayerAddresses } from '@/lib/cache/leaderboard-kv-store';
import { listAppPlayerWallets } from '@/lib/services/platform/reservoir/list-app-player-wallets';

const STORED_STAT_KEYS = [
  'bestScore',
  'bestDistance',
  'bestBossesDefeated',
  'bestEnemiesDefeated',
  'bestCoins',
  'bestCoinStreak',
];

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const GET = withApiHandler(async (request: NextRequest) => {
  PlatformLogger.info('Received GET request to /api/admin/stats/discover-wallets');

  const headerAdmin = (request.headers.get('x-admin-wallet') || request.headers.get('X-Admin-Wallet') || '').trim();
  const expected = getAdminWalletService().getAddress().toLowerCase();
  if (!headerAdmin || headerAdmin.toLowerCase() !== expected) {
    throw new Error('Unauthorized. X-Admin-Wallet must match the game admin.');
  }

  const options = buildPlatformCallOptions(request);
  const wallets = new Set<string>();
  const errors: string[] = [];

  for (const statKey of STORED_STAT_KEYS) {
    const res = await platformStatsClient.getStatLeaderboard(statKey, 200, options);
    if (!res.success) {
      errors.push(res.error || `Failed to read ${statKey}`);
      continue;
    }
    for (const entry of res.entries ?? []) {
      const address = entry.playerAddress?.trim().toLowerCase();
      if (address?.startsWith('0x')) wallets.add(address);
    }
  }

  for (const address of await listLeaderboardPlayerAddresses()) wallets.add(address);

  let players: string[] = [];
  try {
    players = await listAppPlayerWallets(options);
  } catch (e) {
    errors.push(e instanceof Error ? e.message : 'Failed to list player wallets');
  }
  const unchecked = players.filter((address) => !wallets.has(address.toLowerCase()));
  const chunkSize = 4;
  for (let i = 0; i < unchecked.length; i += chunkSize) {
    const chunk = unchecked.slice(i, i + chunkSize);
    const reads = await Promise.all(
      chunk.map(async (address) => ({ address, stats: await platformGameScoreClient.getPlayerStats(address, options) }))
    );
    for (const { address, stats } of reads) {
      if (!stats.success) {
        errors.push(stats.error || `Failed to read stats for ${address}`);
        continue;
      }
      const played =
        stats.hasStats === true ||
        (stats.totalGames ?? 0) > 0 ||
        (stats.bestScore ?? 0) > 0 ||
        (stats.totalScore ?? 0) > 0;
      if (played) wallets.add(address.toLowerCase());
    }
  }

  if (wallets.size === 0 && errors.length > 0 && players.length === 0) {
    return {
      success: false,
      wallets: [],
      count: 0,
      error: errors[0] || 'Failed to discover wallets from platform stats',
    };
  }

  return {
    success: true,
    wallets: Array.from(wallets),
    count: wallets.size,
    message: `Discovered ${wallets.size} wallet(s) with stats.`,
  };
});
