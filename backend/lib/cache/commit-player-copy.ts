// After a chain write this backend performed, the player's process copy has to land
// before the client is told it succeeded. Retries reload the copy only.

import { commitPublicCopy } from '@/lib/cache/commit-public-copy';
import {
  invalidatePlayerGamePassCacheForAddress,
  invalidatePlayerStatsCacheForAddress,
  platformGamePassClient,
  platformGameScoreClient,
  readStoredGamePass,
  readStoredPlayerStats,
  storeGamePassStatus,
  storePlayerStats,
  type CallPlatformBackendOptions,
} from '@/lib/services/platform/client/platform-client';
import { holdingsUnitKey } from '@/lib/services/store/catalog/item-id';
import {
  invalidateAppHoldingsRead,
  readAppHoldings,
  readStoredAppHoldings,
  storeAppHoldingsRead,
} from '@/lib/services/platform/reservoir/wallet-holdings';

export type PlayerProcessCopy = {
  stats?: Awaited<ReturnType<typeof platformGameScoreClient.getPlayerStats>>;
  gamePass?: Awaited<ReturnType<typeof platformGamePassClient.getGamePassStatus>>;
  inventory?: Record<string, number>;
  tournamentScore?: { objectId: string; score: number; rank: number | null };
};

function gamePassFromCounts(credits: number, tickets: number) {
  return {
    success: true as const,
    credits,
    tickets,
    hasPass: credits > 0,
    gamesRemaining: credits,
    isActive: credits > 0,
    ticketCount: tickets,
  };
}

/** Write credits, tickets, and item counts this backend already knows. Does not read the chain. */
export function applyKnownHoldingsChange(
  address: string,
  change: {
    creditDelta?: number;
    ticketDelta?: number;
    credits?: number;
    tickets?: number;
    items?: Array<{ itemId?: string; itemKey?: string; level?: number; quantity: number }>;
  }
): PlayerProcessCopy {
  const storedPass = readStoredGamePass(address);
  const storedHoldings = readStoredAppHoldings(address);
  const credits = Math.max(
    0,
    change.credits ??
      Math.max(0, (storedPass?.credits ?? storedPass?.gamesRemaining ?? storedHoldings?.credits ?? 0) + (change.creditDelta ?? 0))
  );
  const tickets = Math.max(
    0,
    change.tickets ??
      Math.max(0, (storedPass?.ticketCount ?? storedPass?.tickets ?? storedHoldings?.tickets ?? 0) + (change.ticketDelta ?? 0))
  );
  const gamePass = gamePassFromCounts(credits, tickets);
  storeGamePassStatus(address, gamePass);

  const inventory: Record<string, number> = {};
  const source = storedHoldings?.inventory ?? {};
  for (const [itemKey, raw] of Object.entries(source)) {
    const n = Number(raw);
    if (Number.isFinite(n)) inventory[itemKey] = n;
  }
  for (const item of change.items ?? []) {
    const id = item.itemKey || item.itemId;
    if (!id) continue;
    const unitKey = holdingsUnitKey(id, item.level);
    inventory[unitKey] = Math.max(0, (inventory[unitKey] ?? 0) - item.quantity);
  }
  if (storedHoldings) {
    storeAppHoldingsRead(address, {
      ...storedHoldings,
      success: true,
      credits,
      tickets,
      inventory,
    });
  }
  return { gamePass, inventory };
}

/** Add this run onto the stored stats. Does not read the chain. */
export function applyKnownStatsRun(
  address: string,
  run: {
    score: number;
    distance: number;
    coins: number;
    bossesDefeated: number;
    enemiesDefeated: number;
    longestCoinStreak: number;
  },
  options?: { alreadyStored?: boolean; priorTotalGames?: number | null }
): PlayerProcessCopy['stats'] {
  const prior = readStoredPlayerStats(address);
  const priorGames = prior?.totalGames ?? options?.priorTotalGames ?? 0;
  const totalGames = options?.alreadyStored ? priorGames : priorGames + 1;
  const max = (current: number | undefined, next: number) => Math.max(current ?? 0, next);
  const add = (current: number | undefined, next: number) => (current ?? 0) + (options?.alreadyStored ? 0 : next);
  const stats = {
    success: true as const,
    hasStats: totalGames > 0,
    totalGames,
    bestScore: max(prior?.bestScore, run.score),
    bestDistance: max(prior?.bestDistance, run.distance),
    bestCoins: max(prior?.bestCoins, run.coins),
    bestBossesDefeated: max(prior?.bestBossesDefeated, run.bossesDefeated),
    bestEnemiesDefeated: max(prior?.bestEnemiesDefeated, run.enemiesDefeated),
    bestCoinStreak: max(prior?.bestCoinStreak, run.longestCoinStreak),
    totalScore: add(prior?.totalScore, run.score),
    totalDistance: add(prior?.totalDistance, run.distance),
    totalCoins: add(prior?.totalCoins, run.coins),
    totalBossesDefeated: add(prior?.totalBossesDefeated, run.bossesDefeated),
    totalEnemiesDefeated: add(prior?.totalEnemiesDefeated, run.enemiesDefeated),
    totalCoinStreak: add(prior?.totalCoinStreak, run.longestCoinStreak),
    firstGameDate: prior?.firstGameDate ?? Date.now(),
    lastGameDate: Date.now(),
    averageScore: totalGames > 0 ? add(prior?.totalScore, run.score) / totalGames : 0,
    averageDistance: totalGames > 0 ? add(prior?.totalDistance, run.distance) / totalGames : 0,
    averageCoins: totalGames > 0 ? add(prior?.totalCoins, run.coins) / totalGames : 0,
    averageBossesDefeated: totalGames > 0 ? add(prior?.totalBossesDefeated, run.bossesDefeated) / totalGames : 0,
    averageEnemiesDefeated: totalGames > 0 ? add(prior?.totalEnemiesDefeated, run.enemiesDefeated) / totalGames : 0,
    averageCoinStreak: totalGames > 0 ? add(prior?.totalCoinStreak, run.longestCoinStreak) / totalGames : 0,
  };
  storePlayerStats(address, stats);
  return stats;
}

export async function commitPlayerProcessCopy(args: {
  address: string;
  slices: Array<'stats' | 'gamePass' | 'inventory'>;
  options?: CallPlatformBackendOptions;
  expect?: {
    minTotalGames?: number;
    creditsAtMost?: number;
    ticketsAtMost?: number;
    inventoryChangedFrom?: string;
  };
}): Promise<PlayerProcessCopy> {
  const copy: PlayerProcessCopy = {};
  const { address, slices, options, expect } = args;

  if (slices.includes('stats')) {
    await commitPublicCopy('player stats', async () => {
      invalidatePlayerStatsCacheForAddress(address);
      const stats = await platformGameScoreClient.getPlayerStats(address, options);
      if (!stats.success) throw new Error(stats.error || 'stats were not read');
      if (expect?.minTotalGames != null && (stats.totalGames ?? 0) < expect.minTotalGames) {
        throw new Error('recorded game is not in stats yet');
      }
      copy.stats = stats;
    });
  }

  if (slices.includes('gamePass')) {
    await commitPublicCopy('player credits and tickets', async () => {
      invalidatePlayerGamePassCacheForAddress(address);
      const gamePass = await platformGamePassClient.getGamePassStatus(address, options);
      if (!gamePass.success) throw new Error(gamePass.error || 'credits and tickets were not read');
      if (expect?.creditsAtMost != null && (gamePass.credits ?? gamePass.gamesRemaining ?? 0) > expect.creditsAtMost) {
        throw new Error('spent credits are not in the stored copy yet');
      }
      if (expect?.ticketsAtMost != null && (gamePass.ticketCount ?? gamePass.tickets ?? 0) > expect.ticketsAtMost) {
        throw new Error('spent tickets are not in the stored copy yet');
      }
      copy.gamePass = gamePass;
    });
  }

  if (slices.includes('inventory')) {
    await commitPublicCopy('player inventory', async () => {
      invalidateAppHoldingsRead(address);
      const holdings = await readAppHoldings(address, options);
      if (!holdings.success) throw new Error('inventory was not read');
      const encoded = JSON.stringify(holdings.inventory ?? {});
      if (expect?.inventoryChangedFrom != null && encoded === expect.inventoryChangedFrom) {
        throw new Error('inventory change is not in the stored copy yet');
      }
      copy.inventory = holdings.inventory ?? {};
    });
  }

  return copy;
}
