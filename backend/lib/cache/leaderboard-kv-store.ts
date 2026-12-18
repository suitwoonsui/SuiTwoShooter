// Public leaderboard store: one in-memory row per regular-game submission, plus a chain cursor.
// The rows live on globalThis so the startup fill and the API routes share one list.
// Opening the board reads this store. It does not query chain events.
// The first fill, when the store is empty, walks chain pages once and saves the cursor.
// Later submits append the row. A tail reconcile reads only events newer than the saved anchor.

import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { platformStatsClient } from '@/lib/services/platform/client/platform-client';

const FILL_PAGES_PER_CALL = 25;
const TAIL_PAGES_PER_CALL = 5;
const CHAIN_PAGE_SIZE = 200;

type ChainState = {
  filled: boolean;
  anchorSession: string | null;
  resumeCursor: string | null;
};

export type LeaderboardStoredRow = {
  walletAddress: string;
  playerAddress: string;
  playerName: string;
  timestamp: number;
  sessionId: string;
  score: number;
  distance: number;
  coins: number;
  bossesDefeated: number;
  enemiesDefeated: number;
  longestCoinStreak: number;
};

const BOARDS: Array<{ statKey: string; field: keyof LeaderboardStoredRow }> = [
  { statKey: 'bestScore', field: 'score' },
  { statKey: 'bestDistance', field: 'distance' },
  { statKey: 'bestBossesDefeated', field: 'bossesDefeated' },
  { statKey: 'bestEnemiesDefeated', field: 'enemiesDefeated' },
  { statKey: 'bestCoins', field: 'coins' },
  { statKey: 'bestCoinStreak', field: 'longestCoinStreak' },
];

type ChainPage = {
  success?: boolean;
  leaderboard?: Array<Record<string, unknown>>;
  hasNextPage?: boolean;
  nextCursor?: string | null;
  error?: string;
};

type LeaderboardMemory = {
  memoryRev: number;
  memoryRows: Map<string, LeaderboardStoredRow>;
  chainState: ChainState;
  fillInFlight: Promise<void> | null;
};

const LEADERBOARD_SLOT = '__shooterLeaderboardMemory';

function leaderboardMemory(): LeaderboardMemory {
  const slot = globalThis as typeof globalThis & { [LEADERBOARD_SLOT]?: LeaderboardMemory };
  if (!slot[LEADERBOARD_SLOT]) {
    slot[LEADERBOARD_SLOT] = {
      memoryRev: -1,
      memoryRows: new Map(),
      chainState: { filled: false, anchorSession: null, resumeCursor: null },
      fillInFlight: null,
    };
  }
  return slot[LEADERBOARD_SLOT];
}

const lb = leaderboardMemory();

function sessionKey(sessionId: unknown): string {
  if (typeof sessionId === 'string' && sessionId.trim()) return sessionId.trim();
  if (Array.isArray(sessionId)) return JSON.stringify(sessionId);
  return '';
}

function firstPositive(source: Record<string, unknown> | undefined, fields: string[]): number {
  if (!source) return 0;
  for (const field of fields) {
    const n = Number(source[field]);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return 0;
}

export function submissionRowFromChain(row: Record<string, unknown>): LeaderboardStoredRow | null {
  const playerAddress = String(row.playerAddress || row.walletAddress || '');
  if (!playerAddress.startsWith('0x')) return null;
  const sid = sessionKey(row.sessionId);
  if (!sid) return null;
  const stats = row.stats && typeof row.stats === 'object' ? (row.stats as Record<string, unknown>) : undefined;
  const flat: Record<string, unknown> = { ...(stats ?? {}), ...row };
  const entry: LeaderboardStoredRow = {
    walletAddress: playerAddress,
    playerAddress,
    playerName: typeof row.playerName === 'string' ? row.playerName : '',
    timestamp: Number(row.timestamp) || 0,
    sessionId: sid,
    score: firstPositive(flat, ['score', 'bestScore', 'totalScore']),
    distance: firstPositive(flat, ['distance', 'bestDistance', 'totalDistance']),
    coins: firstPositive(flat, ['coins', 'bestCoins', 'totalCoins']),
    bossesDefeated: firstPositive(flat, ['bossesDefeated', 'bestBossesDefeated', 'totalBossesDefeated']),
    enemiesDefeated: firstPositive(flat, ['enemiesDefeated', 'bestEnemiesDefeated', 'totalEnemiesDefeated']),
    longestCoinStreak: firstPositive(flat, ['longestCoinStreak', 'bestCoinStreak', 'totalCoinStreak']),
  };
  const any =
    entry.score > 0 ||
    entry.distance > 0 ||
    entry.coins > 0 ||
    entry.bossesDefeated > 0 ||
    entry.enemiesDefeated > 0 ||
    entry.longestCoinStreak > 0;
  return any ? entry : null;
}

function rank(rows: LeaderboardStoredRow[], field: keyof LeaderboardStoredRow): Record<string, unknown>[] {
  return rows
    .slice()
    .sort(
      (a, b) =>
        (Number(b[field]) || 0) - (Number(a[field]) || 0) || (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
    )
    .map((row, index) => ({ ...row, rank: index + 1 }));
}

async function writeRow(row: LeaderboardStoredRow): Promise<boolean> {
  if (lb.memoryRows.has(row.sessionId)) return false;
  lb.memoryRows.set(row.sessionId, row);
  return true;
}

/** True when this run is already in the stored board. A retry can skip the chain write. */
export async function leaderboardHasSession(sessionId: string): Promise<boolean> {
  return lb.memoryRows.has(sessionId.trim());
}

function bumpRev(): void {
  lb.memoryRev += 1;
}

async function fetchChainPage(cursor: string | null): Promise<ChainPage> {
  return platformStatsClient.getGameResults(CHAIN_PAGE_SIZE, undefined, {
    cursor,
  }) as Promise<ChainPage>;
}

async function ingestPage(page: ChainPage, setAnchorFromHead: boolean): Promise<void> {
  const raw = Array.isArray(page.leaderboard) ? page.leaderboard : [];
  let wrote = false;
  for (const row of raw) {
    const entry = submissionRowFromChain(row);
    if (!entry) continue;
    if (setAnchorFromHead && !lb.chainState.anchorSession) lb.chainState.anchorSession = entry.sessionId;
    const added = await writeRow(entry);
    if (added) wrote = true;
  }
  if (wrote) bumpRev();
}

/**
 * Empty-store fill. Walks chain history once, continuing from the saved cursor.
 * A store that is already filled returns without a chain read.
 */
export async function ensureLeaderboardHistoryFilled(): Promise<void> {
  for (let pass = 0; pass < 40 && !lb.chainState.filled; pass++) {
    await fillFromChain();
  }
}

/** Walk chain history into the store. Continues from the saved cursor. Stops when the chain says there is no next page. */
async function fillFromChain(): Promise<void> {
  if (lb.chainState.filled) return;
  if (lb.fillInFlight) return lb.fillInFlight;
  lb.fillInFlight = (async () => {
    let cursor = lb.chainState.resumeCursor;
    for (let page = 0; page < FILL_PAGES_PER_CALL; page++) {
      const res = await fetchChainPage(cursor);
      if (res.success === false && !Array.isArray(res.leaderboard)) {
        throw new Error(res.error || 'Leaderboard chain fill failed');
      }
      await ingestPage(res, page === 0 && !lb.chainState.anchorSession);
      const next = typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      const more = Boolean(res.hasNextPage) && next != null && next !== cursor;
      lb.chainState.resumeCursor = more ? next : null;
      lb.chainState.filled = !more;
      if (!more) break;
      cursor = next;
    }
    PlatformLogger.info('[LEADERBOARD STORE] chain fill', {
      filled: lb.chainState.filled,
      rows: lb.memoryRows.size,
    });
  })().finally(() => {
    lb.fillInFlight = null;
  });
  return lb.fillInFlight;
}

/**
 * Copy chain events newer than the saved anchor. Stops at the anchor.
 * Does not walk history older than that event.
 */
export async function reconcileLeaderboardTail(): Promise<void> {
  if (!lb.chainState.filled || !lb.chainState.anchorSession) return;
  let cursor: string | null = null;
  let newest: string | null = null;
  let wrote = false;
  for (let page = 0; page < TAIL_PAGES_PER_CALL; page++) {
    const res = await fetchChainPage(cursor);
    const raw = Array.isArray(res.leaderboard) ? res.leaderboard : [];
    let hitAnchor = false;
    for (const row of raw) {
      const entry = submissionRowFromChain(row);
      if (!entry) continue;
      if (!newest) newest = entry.sessionId;
      if (entry.sessionId === lb.chainState.anchorSession) {
        hitAnchor = true;
        break;
      }
      if (await writeRow(entry)) wrote = true;
    }
    if (hitAnchor || !res.hasNextPage) break;
    const next = typeof res.nextCursor === 'string' ? res.nextCursor : null;
    if (!next || next === cursor) break;
    cursor = next;
  }
  if (newest) lb.chainState.anchorSession = newest;
  if (wrote) bumpRev();
}

/** Append the submission this backend just accepted. The submitting player is on the board without a chain read. */
export async function appendLeaderboardSubmission(row: LeaderboardStoredRow): Promise<void> {
  const added = await writeRow(row);
  if (added) bumpRev();
  if (lb.chainState.filled) {
    try {
      await reconcileLeaderboardTail();
    } catch (e) {
      PlatformLogger.warn('[LEADERBOARD STORE] tail reconcile failed', {
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

export async function loadRankedLeaderboard(displayLimit: number): Promise<{
  rows: LeaderboardStoredRow[];
  byStat: Record<string, Record<string, unknown>[]>;
  totalCount: number;
}> {
  if (!lb.chainState.filled) {
    try {
      await fillFromChain();
    } catch (e) {
      PlatformLogger.warn('[LEADERBOARD STORE] fill failed', {
        message: e instanceof Error ? e.message : String(e),
        rows: lb.memoryRows.size,
      });
    }
  }
  const all = Array.from(lb.memoryRows.values());
  const limit = Math.max(1, displayLimit);
  const byStat: Record<string, Record<string, unknown>[]> = {};
  for (const board of BOARDS) {
    byStat[board.statKey] = rank(all, board.field).slice(0, limit);
  }
  const scoreRanked = rank(all, 'score');
  return {
    rows: scoreRanked.slice(0, limit) as unknown as LeaderboardStoredRow[],
    byStat,
    totalCount: all.length,
  };
}

export function leaderboardStoreIsWarm(): boolean {
  return lb.memoryRev >= 0 || lb.memoryRows.size > 0 || lb.chainState.filled;
}

/** Unique players on the stored run list. Fills from chain game-results when the list is empty. */
export async function listLeaderboardPlayerAddresses(): Promise<string[]> {
  if (!lb.chainState.filled) {
    try {
      await fillFromChain();
    } catch (e) {
      PlatformLogger.warn('[LEADERBOARD STORE] fill failed', {
        message: e instanceof Error ? e.message : String(e),
        rows: lb.memoryRows.size,
      });
    }
  }
  const wallets = new Set<string>();
  for (const row of lb.memoryRows.values()) {
    const address = row.playerAddress.trim().toLowerCase();
    if (address.startsWith('0x')) wallets.add(address);
  }
  return [...wallets];
}
