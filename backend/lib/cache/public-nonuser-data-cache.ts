// ==========================================
// Single in-memory cache for non-user-specific data (store, tournaments, game-config,
// milestone definitions, leaderboard). Menu bootstrap and public API routes read/write here.
// A stored slice is served until a write replaces it. Process start fills a slice that is empty.
// The copy and the in-flight loads live on globalThis so the startup compile and the API
// routes share one walk.
// ==========================================

import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';
import { fetchNormalizedMilestoneDefinitions } from '@/lib/services/achievements/milestones/milestone-definitions-public-load';
import type { NormalizedMilestoneDefinitions } from '@/lib/services/achievements/milestones/milestone-definitions-public-load';
import {
  fetchCompleteStoreCatalogWithRetry,
  shouldAcceptAsNewSnapshot,
  type StoreCatalogPayload,
} from '@/lib/services/store/terminal-store-catalog';
import { loadGameConfigApiResponse } from '@/lib/services/config/game-config-public-response';
import { loadLeaderboardApiResponse } from '@/lib/services/stats/leaderboard-public-load';
import { getTournamentService } from '@/lib/services/tournament/core/tournament-service';
import { ensureLeaderboardHistoryFilled, leaderboardStoreIsWarm } from '@/lib/cache/leaderboard-kv-store';
import { commitPublicCopy } from '@/lib/cache/commit-public-copy';
import { rememberPlayerEnteredTournament } from '@/lib/cache/player-entered-store';
import {
  clearPlatformAppConfigFillCache,
  isPlatformAppConfigCacheFresh,
} from '@/lib/services/platform/app-config/platform-app-config';

export { PUBLIC_GAME_CONFIG_TTL_MS } from '@/lib/cache/game-config-ttl';

function readMsFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function readAchievementMilestoneDefinitionsTtlMs(): number {
  return readMsFromEnv('ACHIEVEMENT_MILESTONE_DEFINITIONS_CACHE_TTL_MS', 24 * 60 * 60 * 1000);
}

// Store catalog changes infrequently; keep a longer default TTL. Override with PUBLIC_DATA_STORE_CATALOG_TTL_MS if needed.
export const PUBLIC_STORE_CATALOG_TTL_MS = readMsFromEnv('PUBLIC_DATA_STORE_CATALOG_TTL_MS', 60 * 60 * 1000);
export const PUBLIC_TOURNAMENTS_TTL_MS = readMsFromEnv('PUBLIC_DATA_TOURNAMENTS_TTL_MS', 2 * 60 * 1000);
export const PUBLIC_MILESTONE_DEFINITIONS_TTL_MS = readMsFromEnv(
  'PUBLIC_DATA_MILESTONE_DEFINITIONS_TTL_MS',
  readAchievementMilestoneDefinitionsTtlMs()
);
export const PUBLIC_LEADERBOARD_TTL_MS = readMsFromEnv('PUBLIC_DATA_LEADERBOARD_TTL_MS', 2 * 60 * 1000);

/** Display window for the menu bootstrap board. The stored list is not capped at this number. */
export const PUBLIC_LEADERBOARD_BOOTSTRAP_LIMIT = 200;

// --- Shared copy ---
// Next compiles instrumentation and the API routes separately. Module locals in those
// copies are not the same memory. This bag is the one copy both of them read.

type TournamentListPayload = { success: boolean; tournaments: unknown[]; prizeModel?: string };

const TICKET_PRIZE_MODEL = 'tickets-plus-ante';

type PublicCacheState = {
  storeCatalogEntry: { at: number; data: StoreCatalogPayload } | null;
  storeCatalogInFlight: Promise<StoreCatalogPayload> | null;
  /** Bumped when the merged catalog snapshot must be discarded (invalidate / notify / forceRefresh). */
  storeCatalogLastInvalidatedAt: number;
  tournamentEntries: Map<string, { at: number; data: TournamentListPayload }>;
  tournamentInFlight: Map<string, Promise<TournamentListPayload>>;
  tournamentFetchGen: Map<string, number>;
  gameConfigEntry: Record<string, unknown> | null;
  gameConfigInFlight: Promise<Record<string, unknown>> | null;
  milestoneDefinitionsEntry: { at: number; data: NormalizedMilestoneDefinitions } | null;
  milestoneDefinitionsInFlight: Promise<NormalizedMilestoneDefinitions> | null;
  milestoneDefinitionsFetchGen: number;
  leaderboardEntries: Map<string, { at: number; data: Record<string, unknown> }>;
  leaderboardInFlight: Map<string, Promise<Record<string, unknown>>>;
  leaderboardFetchGen: Map<string, number>;
};

const PUBLIC_CACHE_SLOT = '__shooterPublicNonuserCache';

function sharedPublicCache(): PublicCacheState {
  const slot = globalThis as typeof globalThis & { [PUBLIC_CACHE_SLOT]?: PublicCacheState };
  if (!slot[PUBLIC_CACHE_SLOT]) {
    slot[PUBLIC_CACHE_SLOT] = {
      storeCatalogEntry: null,
      storeCatalogInFlight: null,
      storeCatalogLastInvalidatedAt: 0,
      tournamentEntries: new Map(),
      tournamentInFlight: new Map(),
      tournamentFetchGen: new Map(),
      gameConfigEntry: null,
      gameConfigInFlight: null,
      milestoneDefinitionsEntry: null,
      milestoneDefinitionsInFlight: null,
      milestoneDefinitionsFetchGen: 0,
      leaderboardEntries: new Map(),
      leaderboardInFlight: new Map(),
      leaderboardFetchGen: new Map(),
    };
  }
  return slot[PUBLIC_CACHE_SLOT];
}

const pub = sharedPublicCache();

export async function getOrLoadStoreCatalogPayload(options?: {
  forceRefresh?: boolean;
}): Promise<StoreCatalogPayload> {
  if (options?.forceRefresh) {
    invalidateStoreCatalogPublicCache();
  }

  if (!options?.forceRefresh && pub.storeCatalogEntry) {
    PlatformLogger.debug('[PUBLIC CACHE] store catalog hit');
    return pub.storeCatalogEntry.data;
  }

  if (pub.storeCatalogInFlight) return pub.storeCatalogInFlight;

  pub.storeCatalogInFlight = (async () => {
    try {
      let fetchStartedAt = Date.now();
      let fresh = await fetchCompleteStoreCatalogWithRetry();
      if (fetchStartedAt < pub.storeCatalogLastInvalidatedAt) {
        fetchStartedAt = Date.now();
        fresh = await fetchCompleteStoreCatalogWithRetry();
      }
      const prev = pub.storeCatalogEntry?.data ?? null;
      let served: StoreCatalogPayload;
      if (!prev) {
        served = fresh;
        pub.storeCatalogEntry = { at: Date.now(), data: served };
      } else if (shouldAcceptAsNewSnapshot(fresh, prev)) {
        served = fresh;
        pub.storeCatalogEntry = { at: Date.now(), data: served };
      } else {
        served = prev;
      }

      return served;
    } catch (e) {
      if (pub.storeCatalogEntry) return pub.storeCatalogEntry.data;
      throw e;
    } finally {
      pub.storeCatalogInFlight = null;
    }
  })();
  return pub.storeCatalogInFlight;
}

export function invalidateStoreCatalogPublicCache(): void {
  pub.storeCatalogEntry = null;
  pub.storeCatalogInFlight = null;
  pub.storeCatalogLastInvalidatedAt = Date.now();
}

/**
 * Call after any admin change that affects the merged public store catalog.
 * Refetches the merged catalog and stores that snapshot in this process.
 * A failed refetch leaves the previous snapshot in place.
 */
export async function notifyPublicStoreCatalogChanged(meta?: { reason?: string }): Promise<void> {
  PlatformLogger.info('[PUBLIC CACHE] store catalog changed', meta ?? {});
  invalidateStoreCatalogPublicCache();
  try {
    const fresh = await fetchCompleteStoreCatalogWithRetry();
    pub.storeCatalogEntry = { at: Date.now(), data: fresh };
  } catch (e) {
    PlatformLogger.warn('[PUBLIC CACHE] store catalog snapshot replace failed', {
      message: e instanceof Error ? e.message : String(e),
    });
  }
}

// --- Tournaments (anonymous list only; same branches as GET /api/tournaments) ---

export type TournamentListBranch = 'activeAndUpcoming' | 'upcoming' | 'active' | 'ended';

/** Phase for the menu comes from the times stored on the snapshot. */
function withClockPhase(row: unknown): unknown {
  if (!row || typeof row !== 'object') return row;
  const t = row as { startTime?: number; endTime?: number; status?: string };
  if (t.status === 'cancelled' || t.status === 'removed') return row;
  const start = Number(t.startTime);
  const end = Number(t.endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return row;
  const now = Date.now();
  const status = now < start ? 'upcoming' : now <= end ? 'active' : 'ended';
  return { ...t, status };
}

function phaseList(payload: TournamentListPayload): TournamentListPayload {
  return {
    success: payload.success,
    prizeModel: payload.prizeModel,
    tournaments: Array.isArray(payload.tournaments) ? payload.tournaments.map(withClockPhase) : [],
  };
}

export async function getOrLoadTournamentsPublicList(
  branch: TournamentListBranch,
  options?: { forceRefresh?: boolean }
): Promise<{ success: boolean; tournaments: unknown[] }> {
  if (options?.forceRefresh) {
    pub.tournamentEntries.delete(branch);
    pub.tournamentFetchGen.set(branch, (pub.tournamentFetchGen.get(branch) ?? 0) + 1);
    pub.tournamentInFlight.delete(branch);
  }
  const genAtStart = pub.tournamentFetchGen.get(branch) ?? 0;
  const hit = pub.tournamentEntries.get(branch);
  if (hit && hit.data.prizeModel !== TICKET_PRIZE_MODEL) {
    pub.tournamentEntries.delete(branch);
  } else if (hit) {
    PlatformLogger.debug('[PUBLIC CACHE] tournaments hit', { branch });
    return phaseList(hit.data);
  }
  const inflight = pub.tournamentInFlight.get(branch);
  if (inflight) return inflight;

  const p = (async () => {
    try {
      const tournamentService = getTournamentService();
      const forceRefresh = Boolean(options?.forceRefresh);
      let tournaments: unknown[] = [];
      if (branch === 'upcoming') {
        tournaments = await tournamentService.getUpcomingTournaments(forceRefresh);
      } else if (branch === 'active') {
        tournaments = await tournamentService.getActiveTournamentsOnly(forceRefresh);
      } else if (branch === 'ended') {
        tournaments = await tournamentService.getPastTournaments(200);
      } else {
        tournaments = await tournamentService.getActiveTournaments(forceRefresh);
      }
      if ((pub.tournamentFetchGen.get(branch) ?? 0) !== genAtStart) {
        const stale = pub.tournamentEntries.get(branch);
        return stale?.data ?? { success: true as const, tournaments: [] as unknown[] };
      }
      const data = { success: true as const, tournaments, prizeModel: TICKET_PRIZE_MODEL };
      pub.tournamentEntries.set(branch, { at: Date.now(), data });
      return data;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      if (
        errorMessage.includes('Tournament registry not configured') ||
        errorMessage.includes('not configured')
      ) {
        if ((pub.tournamentFetchGen.get(branch) ?? 0) !== genAtStart) {
          const stale = pub.tournamentEntries.get(branch);
          return stale?.data ?? { success: true as const, tournaments: [] as unknown[] };
        }
        const data = { success: true as const, tournaments: [] as unknown[] };
        pub.tournamentEntries.set(branch, { at: Date.now(), data });
        return data;
      }
      throw error;
    } finally {
      pub.tournamentInFlight.delete(branch);
    }
  })();
  pub.tournamentInFlight.set(branch, p);
  return p;
}

/**
 * Refetch the public tournament lists from Station and store that directory in this process.
 * Called from create, enter, score, close, and distribute. Menu reads use the snapshot.
 */
export async function replaceTournamentsPublicSnapshot(): Promise<void> {
  const tournamentService = getTournamentService();
  const [activeAndUpcoming, upcoming, active] = await Promise.all([
    tournamentService.getActiveTournaments(true),
    tournamentService.getUpcomingTournaments(true),
    tournamentService.getActiveTournamentsOnly(true),
  ]);
    const branches: Partial<Record<TournamentListBranch, TournamentListPayload>> = {
    activeAndUpcoming: { success: true, tournaments: activeAndUpcoming, prizeModel: TICKET_PRIZE_MODEL },
    upcoming: { success: true, tournaments: upcoming, prizeModel: TICKET_PRIZE_MODEL },
    active: { success: true, tournaments: active, prizeModel: TICKET_PRIZE_MODEL },
  };
  for (const branch of ['activeAndUpcoming', 'upcoming', 'active'] as TournamentListBranch[]) {
    const data = branches[branch];
    if (data) pub.tournamentEntries.set(branch, { at: Date.now(), data });
  }
  PlatformLogger.info('[PUBLIC CACHE] tournament directory replaced');
}

function findStoredTournament(objectId: string): { objectId?: string } | null {
  for (const branch of ['activeAndUpcoming', 'upcoming', 'active'] as TournamentListBranch[]) {
    const rows = pub.tournamentEntries.get(branch)?.data.tournaments ?? [];
    for (const row of rows) {
      if (row && typeof row === 'object' && (row as { objectId?: string }).objectId === objectId) {
        return row as { objectId?: string };
      }
    }
  }
  return null;
}

/** Refresh the public tournament list. Retries until the refresh lands. Does not submit another chain transaction. */
export async function commitTournamentsPublicSnapshot(): Promise<void> {
  await commitPublicCopy('tournament list', () => replaceTournamentsPublicSnapshot());
}

/** Refresh the list until the tournament this backend just created is in it. */
export async function commitTournamentCreated(objectId: string): Promise<void> {
  await commitPublicCopy('tournament list', async () => {
    await replaceTournamentsPublicSnapshot();
    if (!findStoredTournament(objectId)) {
      throw new Error('new tournament is not in the stored list yet');
    }
  });
}

/**
 * After an enter this backend confirmed: the stored public card gains one participant,
 * and that card is added to this player's entered list. The directory and the player index are not read again.
 */
export async function commitTournamentEntryMenuCopy(
  objectId: string,
  playerAddress: string,
  addedTicketUsdCents = 0
): Promise<void> {
  const added = Math.max(0, Math.floor(Number(addedTicketUsdCents) || 0));
  const tournament = patchStoredTournament(objectId, (row) => ({
    ...row,
    participants: Number((row as { participants?: number }).participants ?? 0) + 1,
    prizePoolUSDCents: Number((row as { prizePoolUSDCents?: number }).prizePoolUSDCents ?? 0) + added,
  }));
  await rememberPlayerEnteredTournament(playerAddress, tournament ?? { objectId });
}

/** Update one tournament already in the stored directory. Returns the updated card. */
export function patchStoredTournament(
  objectId: string,
  patch: (row: Record<string, unknown>) => Record<string, unknown>
): Record<string, unknown> | null {
  let updated: Record<string, unknown> | null = null;
  for (const branch of ['activeAndUpcoming', 'upcoming', 'active', 'ended'] as TournamentListBranch[]) {
    const entry = pub.tournamentEntries.get(branch);
    if (!entry) continue;
    const tournaments = entry.data.tournaments.map((row) => {
      if (!row || typeof row !== 'object' || (row as { objectId?: string }).objectId !== objectId) return row;
      updated = patch({ ...(row as Record<string, unknown>) });
      return updated;
    });
    pub.tournamentEntries.set(branch, { at: Date.now(), data: { ...entry.data, tournaments } });
  }
  return updated;
}

export function markStoredTournamentEnded(objectId: string): void {
  const card = patchStoredTournament(objectId, (row) => ({ ...row, status: 'ended' }));
  if (!card) return;
  const entry = pub.tournamentEntries.get('ended');
  const tournaments = entry?.data.tournaments ?? [];
  if (tournaments.some((row) => row && typeof row === 'object' && (row as { objectId?: string }).objectId === objectId)) {
    return;
  }
  pub.tournamentEntries.set('ended', {
    at: Date.now(),
    data: { success: true, tournaments: [card, ...tournaments] },
  });
}

export function markStoredTournamentDistributed(objectId: string): void {
  patchStoredTournament(objectId, (row) => ({ ...row, rewardsDistributed: true, distributionStatus: 1 }));
}

export function invalidateTournamentsPublicCache(branch?: TournamentListBranch): void {
  if (branch) {
    pub.tournamentEntries.delete(branch);
    pub.tournamentFetchGen.set(branch, (pub.tournamentFetchGen.get(branch) ?? 0) + 1);
    pub.tournamentInFlight.delete(branch);
    return;
  }
  pub.tournamentEntries.clear();
  pub.tournamentInFlight.clear();
  for (const b of ['activeAndUpcoming', 'upcoming', 'active', 'ended'] as TournamentListBranch[]) {
    pub.tournamentFetchGen.set(b, (pub.tournamentFetchGen.get(b) ?? 0) + 1);
  }
}

// --- Game config ---

export async function getOrLoadGameConfigResponse(options?: {
  forceRefresh?: boolean;
}): Promise<Record<string, unknown>> {
  if (options?.forceRefresh) {
    pub.gameConfigEntry = null;
    pub.gameConfigInFlight = null;
    clearPlatformAppConfigFillCache();
  }
  if (!options?.forceRefresh && pub.gameConfigEntry?.success === true) {
    PlatformLogger.debug('[PUBLIC CACHE] game-config hit');
    return pub.gameConfigEntry;
  }
  if (pub.gameConfigInFlight) return pub.gameConfigInFlight;
  pub.gameConfigInFlight = (async () => {
    try {
      const fresh = await loadGameConfigApiResponse();
      if (fresh.success === true) {
        pub.gameConfigEntry = fresh;
      }
      return fresh;
    } finally {
      pub.gameConfigInFlight = null;
    }
  })();
  return pub.gameConfigInFlight;
}

/** After a config transaction is visible, store the new public config in this process. */
export async function replaceGameConfigPublicSnapshot(): Promise<void> {
  clearPlatformAppConfigFillCache();
  await getOrLoadGameConfigResponse({ forceRefresh: true });
}

export function invalidateGameConfigPublicCache(): void {
  pub.gameConfigEntry = null;
  pub.gameConfigInFlight = null;
  clearPlatformAppConfigFillCache();
}

// --- Milestone definitions (normalized, shared by HTTP + AchievementService) ---

export async function getOrLoadNormalizedMilestoneDefinitions(
  request: Request | undefined,
  options?: { forceRefresh?: boolean }
): Promise<NormalizedMilestoneDefinitions> {
  if (options?.forceRefresh) {
    pub.milestoneDefinitionsEntry = null;
    pub.milestoneDefinitionsFetchGen += 1;
    pub.milestoneDefinitionsInFlight = null;
  }
  const genAtStart = pub.milestoneDefinitionsFetchGen;
  if (pub.milestoneDefinitionsEntry) {
    PlatformLogger.debug('[PUBLIC CACHE] milestone definitions hit');
    return pub.milestoneDefinitionsEntry.data;
  }
  if (pub.milestoneDefinitionsInFlight) return pub.milestoneDefinitionsInFlight;
  pub.milestoneDefinitionsInFlight = (async () => {
    try {
      const platformOptions = buildPlatformCallOptions(request, undefined);
      const data = await fetchNormalizedMilestoneDefinitions(platformOptions);
      if (pub.milestoneDefinitionsFetchGen !== genAtStart) {
        return pub.milestoneDefinitionsEntry?.data ?? data;
      }
      pub.milestoneDefinitionsEntry = { at: Date.now(), data };
      return data;
    } finally {
      pub.milestoneDefinitionsInFlight = null;
    }
  })();
  return pub.milestoneDefinitionsInFlight;
}

export function invalidateMilestoneDefinitionsPublicCache(): void {
  pub.milestoneDefinitionsEntry = null;
  pub.milestoneDefinitionsInFlight = null;
  pub.milestoneDefinitionsFetchGen += 1;
}

/** Refetch definitions and write the shared snapshot. Await after an admin definition save. */
export async function replaceMilestoneDefinitionsPublicSnapshot(
  request?: Request
): Promise<NormalizedMilestoneDefinitions> {
  return getOrLoadNormalizedMilestoneDefinitions(request, { forceRefresh: true });
}

// --- Leaderboard ---

function leaderboardKey(limit: number, useMock: boolean): string {
  return `${limit}:${useMock ? '1' : '0'}`;
}

export async function getOrLoadLeaderboardResponse(
  params: { limit: number; useMock: boolean },
  options?: { forceRefresh?: boolean }
): Promise<Record<string, unknown>> {
  const key = leaderboardKey(params.limit, params.useMock);
  if (options?.forceRefresh) {
    pub.leaderboardEntries.delete(key);
    pub.leaderboardFetchGen.set(key, (pub.leaderboardFetchGen.get(key) ?? 0) + 1);
    pub.leaderboardInFlight.delete(key);
  }
  const genAtStart = pub.leaderboardFetchGen.get(key) ?? 0;
  const inflight = pub.leaderboardInFlight.get(key);
  if (inflight) return inflight;
  const p = (async () => {
    try {
      const data = await loadLeaderboardApiResponse(params);
      if ((pub.leaderboardFetchGen.get(key) ?? 0) !== genAtStart) {
        return pub.leaderboardEntries.get(key)?.data ?? data;
      }
      // An empty board from a failed stat read is not a real ranking. Caching it
      // keeps "no scores" on screen after the platform index is readable again.
      if (!data.error) {
        pub.leaderboardEntries.set(key, { at: Date.now(), data });
      }
      return data;
    } finally {
      pub.leaderboardInFlight.delete(key);
    }
  })();
  pub.leaderboardInFlight.set(key, p);
  return p;
}

export function invalidateLeaderboardPublicCache(): void {
  pub.leaderboardEntries.clear();
  pub.leaderboardInFlight.clear();
  for (const k of pub.leaderboardFetchGen.keys()) {
    pub.leaderboardFetchGen.set(k, (pub.leaderboardFetchGen.get(k) ?? 0) + 1);
  }
}

const TOURNAMENT_BRANCHES: TournamentListBranch[] = ['activeAndUpcoming', 'upcoming', 'active', 'ended'];

/**
 * Process start. Loads each non-player slice that has no stored copy.
 * A slice already in this process is not fetched from the platform.
 */
export async function fillNonPlayerPublicDataAtStartup(): Promise<void> {
  const started = Date.now();
  const jobs: Array<[string, () => Promise<unknown>]> = [
    ['store-catalog', () => getOrLoadStoreCatalogPayload()],
    ['game-config', () => getOrLoadGameConfigResponse()],
    ['milestones', () => getOrLoadNormalizedMilestoneDefinitions(undefined)],
    ['tournaments', () => Promise.all(TOURNAMENT_BRANCHES.map((branch) => getOrLoadTournamentsPublicList(branch)))],
    ['leaderboard', () => ensureLeaderboardHistoryFilled()],
  ];
  const results = await Promise.allSettled(jobs.map(([, run]) => run()));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      PlatformLogger.warn('[PUBLIC CACHE] startup fill failed', {
        slice: jobs[index][0],
        message: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  });
  PlatformLogger.info('[PUBLIC CACHE] startup fill finished', { elapsedMs: Date.now() - started });
}

/** Whether each non-player slice is already stored in this process. */
export function getPublicBootstrapCacheDiagnostics(): {
  storeServedFromCache: boolean;
  tournamentsServedFromCache: boolean;
  gameConfigServedFromCache: boolean;
  milestonesServedFromCache: boolean;
  leaderboardServedFromCache: boolean;
} {
  return {
    storeServedFromCache: pub.storeCatalogEntry != null,
    tournamentsServedFromCache: pub.tournamentEntries.has('activeAndUpcoming'),
    gameConfigServedFromCache: pub.gameConfigEntry?.success === true || isPlatformAppConfigCacheFresh(),
    milestonesServedFromCache: pub.milestoneDefinitionsEntry != null,
    leaderboardServedFromCache: leaderboardStoreIsWarm(),
  };
}
