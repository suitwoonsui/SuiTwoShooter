// ==========================================
// Tournament Service - Handles tournament operations (platform-primary)
// ==========================================
// Create, enter, submit score, leaderboard, list: platform only via HTTP API (tournament/station).
// Events follow the platform’s three-table model: **Upcoming**, **Active**, **Ended** (past).
// We list upcoming (getUpcomingEvents), active (getActiveEvents), and past (getPastEvents); the lifecycle cycle advances ended events to pending (public advance) and distributes them.

import { Transaction } from '@mysten/sui/transactions';
import { getConfig } from '@/config/config';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { PaymentToken } from '@/lib/services/wallet/payments/payment-transaction-builder';
import { priceConverter } from '@/lib/services/payments/converter/price-converter';
import { calculateRewardCost, calculateTotalPayment, TournamentRewardConfig as RewardCostConfig } from '@/lib/services/tournament/cost/reward-cost-calculator';
import { callPlatformBackend, getEcosystemIdFromEnv, getAppIdFromEnv, getCorridorAdminCapabilityObjectIdFromEnv, getCorridorCapabilityObjectIdFromEnv, platformTournamentClient, platformEventsClient, platformTxClient, buildBatchViaChannel, buildPlatformCallOptions, signAndExecuteSigned, type CallPlatformBackendOptions } from '@/lib/services/platform/client/platform-client';

import { getGameConfigService } from '@/lib/services/config/game-config/game-config-service';
import { getSystemDefaultRewards } from '@/lib/services/tournament/rewards-config/default-rewards-constants';
import { shooterTournamentRules, tournamentDurationError } from '@/lib/services/tournament/payout-rules';
import { attachUniqueCustodyVault, custodyTicketValueUsdCents } from '@/lib/services/tournament/unique-custody';
import { getTournamentSettings } from '@/lib/services/tournament/tournament-settings';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { readPlayerEnteredTournaments, writePlayerEnteredTournaments } from '@/lib/cache/player-entered-store';

// Tournament category constants (matching Move contract)
const CATEGORY_TOTAL_COINS = 0;
const CATEGORY_LONGEST_STREAK = 1;
const CATEGORY_HIGHEST_SCORE = 2;
const CATEGORY_LONGEST_DISTANCE = 3;
const CATEGORY_MOST_BOSSES = 4;
const CATEGORY_MOST_ENEMIES = 5;

// Distribution status constants (matching Move contract)
export const DISTRIBUTION_PENDING = 0;           // Not yet distributed
export const DISTRIBUTION_COMPLETED = 1;         // Rewards distributed to players
export const DISTRIBUTION_NO_PARTICIPANTS = 2;   // No participants to distribute to
export const DISTRIBUTION_NO_REWARDS = 3;        // No rewards configured/available

// Helper to check if distribution is done (any status > 0)
export function isDistributionComplete(status: number | undefined): boolean {
  return status !== undefined && status > 0;
}

// Get human-readable distribution status
export function getDistributionStatusLabel(status: number | undefined): string {
  switch (status) {
    case DISTRIBUTION_PENDING: return 'Pending';
    case DISTRIBUTION_COMPLETED: return 'Distributed';
    case DISTRIBUTION_NO_PARTICIPANTS: return 'No Participants';
    case DISTRIBUTION_NO_REWARDS: return 'No Rewards';
    default: return 'Unknown';
  }
}

export interface Tournament {
  tournamentId: number;
  name: string;
  category: 'totalCoins' | 'longestStreak' | 'highestScore' | 'longestDistance' | 'mostBosses' | 'mostEnemies';
  startTime: number;
  endTime: number;
  entryFeeTickets: number;  // Number of tournament tickets required (typically 1)
  /** Value per ticket in USD cents; when a user enters, this × entryFeeTickets is added to the pool. */
  ticketValueUSDCents?: number;
  prizePoolUSDCents: number;  // Total prize pool in USD (cents, sum of ticket USD values + starting ante)
  participants: number;
  status: 'upcoming' | 'active' | 'ended';
  createdAt: number;
  objectId: string;  // Sui object ID
  distributionStatus?: number;  // 0=pending, 1=distributed, 2=no_participants, 3=no_rewards
  rewardsDistributed?: boolean;  // Convenience: true if distributionStatus > 0 (for backwards compat)
  
  // NEW FIELDS
  rewardConfig?: RewardCostConfig | null; // Custom reward configuration (null = default rewards)
  startingAnteUSDCents?: number;  // Starting ante (creator's contribution to prize pool)
  rewardToken?: 'SUI' | 'MEWS' | 'USDC';  // Token type used for reward distribution
  createdBy?: string;              // Tournament creator address
  creationFeePaid?: number;        // Creation fee paid (in USD cents, 0 for admin-created)
  creatorRewardUSDCents?: number;  // Creator reward amount (calculated at tournament end)
  creatorRewardPaid?: boolean;      // Whether creator reward has been paid
  hasCustomRewards?: boolean;      // Convenience flag: true if rewardConfig is not null
  /** Pool vault object ID for this tournament (when useVaultPool was used at create). */
  poolVaultId?: string;
  /** Pool vault on-chain balance (raw token units, e.g. MIST for SUI). */
  poolVaultBalanceRaw?: string;
  /** Full Move coin type for pool vault (e.g. 0x2::sui::SUI). */
  poolVaultCoinTypeId?: string;
}

export interface LeaderboardEntry {
  rank: number;
  playerAddress: string;
  playerName?: string;  // Optional player name (if provided)
  value: number;  // Score/value for this category
  displayValue: string;  // Formatted for display
}

export interface TournamentEntry {
  ticketId: number;
  ticketValueUSDCents: number;
  enteredAt: number;
}

/**
 * TournamentService - Handles tournament-related blockchain operations
 */
/** Created Station event id from a channel execute objectChanges list. */
function createdStationEventObjectId(objectChanges: unknown): string | undefined {
  if (!Array.isArray(objectChanges)) return undefined;
  const rows = objectChanges.filter((raw) => raw && typeof raw === 'object') as Array<{
    type?: string;
    objectType?: string;
    objectId?: string;
    object_type?: string;
    object_id?: string;
  }>;
  const created = rows.filter((ch) => ch.type === 'created');
  const idOf = (ch: (typeof created)[number]) => ch.objectId ?? ch.object_id;
  const typeOf = (ch: (typeof created)[number]) => ch.objectType ?? ch.object_type ?? '';
  for (const ch of created) {
    const typ = typeOf(ch);
    const oid = idOf(ch);
    if (oid && typ.includes('::station::') && typ.includes('Event')) return oid;
  }
  for (const ch of created) {
    const typ = typeOf(ch);
    const oid = idOf(ch);
    if (oid && typ.includes('Event') && !typ.includes('Vault')) return oid;
  }
  return undefined;
}

function createdLockedVaultObjectId(objectChanges: unknown): string | undefined {
  if (!Array.isArray(objectChanges)) return undefined;
  for (const raw of objectChanges) {
    if (!raw || typeof raw !== 'object') continue;
    const row = raw as { type?: string; objectType?: string; object_type?: string; objectId?: string; object_id?: string };
    if (row.type !== 'created') continue;
    const typ = row.objectType ?? row.object_type ?? '';
    const id = row.objectId ?? row.object_id ?? '';
    if (id.startsWith('0x') && typ.includes('LockedVault')) return id;
  }
  return undefined;
}

/** Glacier vault, then Station bind. Separate transactions because published Glacier links an older Station. */
async function attachEventPoolVault(params: {
  eventObjectId: string;
  senderAddress: string;
  keypair: Parameters<typeof signAndExecuteSigned>[0]['keypair'];
  endTime: number;
  gracePeriodMs: number;
  label: string;
  startingAnteAmountRaw: string;
  vaultCoinTypeId?: string;
}): Promise<{ success: boolean; error?: string }> {
  const corridorAdminCapId = getCorridorAdminCapabilityObjectIdFromEnv();
  if (!corridorAdminCapId.startsWith('0x')) {
    return { success: false, error: 'Corridor admin capability is not configured.' };
  }
  const anteRaw = params.startingAnteAmountRaw.trim() || '0';
  if (BigInt(anteRaw) > 0n && !(params.vaultCoinTypeId ?? '').includes('::')) {
    return { success: false, error: 'Prize vault coin type is required when the tournament has an ante.' };
  }
  const options = buildPlatformCallOptions();
  const unlockAtMs = params.endTime + params.gracePeriodMs;
  const created = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'glacier-create-event-pool-vault',
          params: {
            senderAddress: params.senderAddress,
            corridorAdminCapId,
            unlockAtMs,
            depositDeadlineMs: unlockAtMs,
            label: params.label,
            startingAnteAmountRaw: anteRaw,
            vaultCoinTypeId: params.vaultCoinTypeId,
          },
        },
      ],
    },
    options
  );
  const createTx = created.transactions?.[0];
  if (!created.success || !createTx) {
    return { success: false, error: created.error ?? created.errors?.[0] ?? 'Could not build the prize vault.' };
  }
  const exec = (await signAndExecuteSigned({
    keypair: params.keypair,
    transactionBytesBase64: createTx,
    options,
  })) as { success: boolean; error?: string; objectChanges?: unknown };
  if (!exec.success) return { success: false, error: exec.error ?? 'Prize vault create failed.' };
  const vaultId = createdLockedVaultObjectId(exec.objectChanges);
  if (!vaultId) {
    return { success: false, error: 'Prize vault transaction succeeded but the vault id was not in the result.' };
  }
  const bound = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'events-bind-pool-vault',
          params: {
            eventObjectId: params.eventObjectId,
            vaultId,
            corridorAdminCapId,
            senderAddress: params.senderAddress,
          },
        },
      ],
    },
    options
  );
  const bindTx = bound.transactions?.[0];
  if (!bound.success || !bindTx) {
    return { success: false, error: bound.error ?? bound.errors?.[0] ?? 'Could not bind the prize vault.' };
  }
  const bindExec = await signAndExecuteSigned({
    keypair: params.keypair,
    transactionBytesBase64: bindTx,
    options,
  });
  if (!bindExec.success) return { success: false, error: bindExec.error ?? 'Prize vault bind failed.' };
  return { success: true };
}

/** Creation fee in USD cents for player-created tournaments ($5.00). Used for creator reward and mapping from platform events. */
const PLAYER_CREATION_FEE_USD_CENTS = 500;

export class TournamentService {
  private config: ReturnType<typeof getConfig>;
  private _adminWallet: ReturnType<typeof getAdminWalletService> | null = null;

  // Cache for active tournaments to reduce RPC calls
  private _activeTournamentsCache: Tournament[] | null = null;
  private _activeTournamentsCacheTimestamp: number = 0;
  private readonly _activeTournamentsCacheTTL = 120000; // 2 minutes (the lifecycle cycle refreshes the listing after each advance/distribute)
  // Coalesce platform station reads to avoid duplicate concurrent calls.
  private _inFlightEventFetches: Map<string, Promise<{ success: boolean; events?: any[]; error?: string }>> = new Map();

  constructor() {
    this.config = getConfig();
    // Tournament create/enter/submit/list/leaderboard go through platform backend API only (platformEventsClient, platformTournamentClient).
  }

  /** Canonical 0x + 64 hex so listed Station keys match the connected wallet. */
  private normalizePlayerAddress(raw: string): string {
    let hex = raw.trim().toLowerCase();
    if (hex.startsWith('0x')) hex = hex.slice(2);
    if (!hex || hex.length > 64 || !/^[0-9a-f]+$/.test(hex)) return '';
    return `0x${hex.padStart(64, '0')}`;
  }

  /**
   * Wallet from platform GET api/station/:id/entries. Station returns `participantAddress`;
   * older code paths assumed `participant` / `playerAddress` only — without this, every row looked "empty".
   */
  private addressFromStationEventEntry(entry: {
    participantAddress?: string;
    participant?: string;
    address?: string;
    playerAddress?: string;
    entryData?: Record<string, unknown>;
  }): string {
    const raw =
      entry.participantAddress ??
      entry.participant ??
      entry.address ??
      entry.playerAddress ??
      entry.entryData?.['participant'];
    return typeof raw === 'string' ? this.normalizePlayerAddress(raw) : '';
  }

  /**
   * Lazy getter for admin wallet (only needed for backward compatibility)
   * Tournament operations now go through platform backend API
   */
  private get adminWallet(): ReturnType<typeof getAdminWalletService> {
    if (!this._adminWallet) {
      try {
        this._adminWallet = getAdminWalletService();
      } catch (error) {
        // If admin wallet is not available, that's okay for new tournament operations
        // Only old tournament operations need it
        throw new Error('Admin wallet not available. Tournament operations should use platform backend API. If you need to access old tournaments, set GAME_WALLET_PRIVATE_KEY in .env');
      }
    }
    return this._adminWallet;
  }

  /**
   * Convert item ID string to u8 (matching Move contract constants)
   */
  private itemIdToU8(itemId: string): number {
    const itemIdMap: Record<string, number> = {
      'orb_level': 0,
      'force_field': 1,
      'extra_lives': 2,
      'slow_time': 3,
      'coin_tractor_beam': 4,
      'destroy_all': 5,
      'boss_kill_shot': 6,
      'random': 255, // Special value - resolved to random L1 item at distribution time
    };
    
    const value = itemIdMap[itemId];
    if (value === undefined) {
      PlatformLogger.warn('🏆 [TOURNAMENT CREATE] Unknown item ID, defaulting to 0', { itemId });
      return 0;
    }
    return value;
  }

  /**
   * App registry is managed by the platform. Tournament create via platform API will fail with a clear error if registry is missing.
   * This helper is kept for callers that check before create; we do not call platform for registry (platform owns that).
   */
  private async getOrCreateAppRegistry(_appId: string): Promise<{ success: boolean; registryId?: string; error?: string }> {
    return {
      success: false,
      error: 'App registry is managed by the platform. Create tournaments via the platform API; it will create the registry when needed.',
    };
  }

  // Cache for default reward config
  private _defaultRewardConfigCache: {
    config: {
      rewardDepth: number;
      poolDepth: number;
      poolDistribution: number[];
      poolSource: number;
      itemRewards: Record<number, Array<{ itemId: string; level: number; quantity: number }>>;
    } | null;
    timestamp: number;
  } = { config: null, timestamp: 0 };
  private readonly _defaultRewardConfigCacheTTL = 60000; // 1 minute

  /** Drop the cached Helm default so the next create reads the value just saved. */
  invalidateDefaultRewardConfigCache(): void {
    this._defaultRewardConfigCache = { config: null, timestamp: 0 };
  }

  /**
   * Reward config copied onto a new event. Admin defaults live in Helm (`default_reward_config`).
   * A missing Helm value falls back to the game's code defaults.
   */
  private async getDefaultRewardConfig(options?: CallPlatformBackendOptions): Promise<{
    rewardDepth: number;
    poolDepth: number;
    poolDistribution: number[];
    poolSource: number;
    itemRewards: Record<number, Array<{ itemId: string; level: number; quantity: number }>>;
  }> {
    const now = Date.now();
    if (this._defaultRewardConfigCache.config &&
        (now - this._defaultRewardConfigCache.timestamp) < this._defaultRewardConfigCacheTTL) {
      return this._defaultRewardConfigCache.config;
    }

    void options;
    try {
      const { readDefaultRewardConfig } = await import('@/lib/services/tournament/rewards-config/default-reward-config-store');
      const stored = await readDefaultRewardConfig();
      if (stored.source === 'helm' && stored.config) {
        this._defaultRewardConfigCache = { config: stored.config, timestamp: now };
        PlatformLogger.info('⚙️ [DEFAULT REWARDS] Using Helm default rewards for tournament creation');
        return stored.config;
      }
    } catch (e) {
      PlatformLogger.warn('⚙️ [DEFAULT REWARDS] Helm default not available', {
        error: e instanceof Error ? e.message : 'Unknown',
      });
    }

    const raw = getSystemDefaultRewards();
    const defaults = {
      rewardDepth: raw.rewardDepth,
      poolDepth: raw.poolDepth,
      poolDistribution: raw.poolDistribution,
      poolSource: raw.poolSource,
      itemRewards: Object.fromEntries(
        Object.entries(raw.itemRewards).map(([rank, items]) => [
          Number(rank),
          items.map((item) => ({
            itemId: item.itemId,
            level: item.level ?? 1,
            quantity: item.quantity,
          })),
        ])
      ),
    };
    PlatformLogger.info('⚙️ [DEFAULT REWARDS] Using code defaults for tournament creation');
    this._defaultRewardConfigCache = { config: defaults, timestamp: now };
    return defaults;
  }

  /**
   * Convert category string to u8 value
   */
  private categoryToU8(category: Tournament['category']): number {
    const map: Record<string, number> = {
      'totalCoins': CATEGORY_TOTAL_COINS,
      'longestStreak': CATEGORY_LONGEST_STREAK,
      'highestScore': CATEGORY_HIGHEST_SCORE,
      'longestDistance': CATEGORY_LONGEST_DISTANCE,
      'mostBosses': CATEGORY_MOST_BOSSES,
      'mostEnemies': CATEGORY_MOST_ENEMIES,
    };
    return map[category] ?? CATEGORY_HIGHEST_SCORE;
  }

  /**
   * Convert u8 category to string
   */
  private u8ToCategory(categoryU8: number): Tournament['category'] {
    const map: Record<number, Tournament['category']> = {
      [CATEGORY_TOTAL_COINS]: 'totalCoins',
      [CATEGORY_LONGEST_STREAK]: 'longestStreak',
      [CATEGORY_HIGHEST_SCORE]: 'highestScore',
      [CATEGORY_LONGEST_DISTANCE]: 'longestDistance',
      [CATEGORY_MOST_BOSSES]: 'mostBosses',
      [CATEGORY_MOST_ENEMIES]: 'mostEnemies',
    };
    return map[categoryU8] ?? 'highestScore';
  }

  /**
   * Score submit writes the category metric on `value`. The platform ranks that field.
   * The category itself is stored on the event config so listings can tell the modes apart.
   */
  private rankingConfigForCreate(): { valueKey: 'value'; sort: 'desc' } {
    return { valueKey: 'value', sort: 'desc' };
  }

  /** Shooter house rule written onto the event. The platform does not choose the headcount. */
  private async payoutRulesForCreate(): Promise<Record<string, unknown>> {
    return shooterTournamentRules();
  }

  /** Prize in USD cents: ticket face values in custody, plus the ante posted at create. */
  private async prizePoolUsdCents(params: {
    startingAnteUSDCents?: number;
    multiDomainVaultId?: string;
  }): Promise<number> {
    const ante = Math.max(0, Math.floor(Number(params.startingAnteUSDCents) || 0));
    const vaultId = typeof params.multiDomainVaultId === 'string' ? params.multiDomainVaultId : '';
    const tickets = await custodyTicketValueUsdCents(vaultId);
    return ante + tickets;
  }

  /** Rank field is `value`; category-named fields are denormalized copies. */
  private categoryValueFromSubmission(
    data: Record<string, unknown>,
    category: Tournament['category']
  ): number {
    const named: Record<Tournament['category'], string[]> = {
      totalCoins: ['value', 'coins', 'totalCoins'],
      longestStreak: ['value', 'longestCoinStreak'],
      highestScore: ['value', 'score'],
      longestDistance: ['value', 'distance'],
      mostBosses: ['value', 'bossesDefeated'],
      mostEnemies: ['value', 'enemiesDefeated'],
    };
    for (const key of named[category] ?? ['value']) {
      if (data[key] === undefined || data[key] === null) continue;
      const n = Number(data[key]);
      if (Number.isFinite(n)) return n;
    }
    return 0;
  }

  /** Fields compared after `value` is equal. Higher wins. Names match the score submission. */
  private tieBreaksForCategory(category: Tournament['category']): Array<{ valueKey: string; sort: 'desc' }> {
    switch (category) {
      case 'longestStreak':
        return [
          { valueKey: 'coins', sort: 'desc' },
          { valueKey: 'score', sort: 'desc' },
        ];
      case 'totalCoins':
        return [
          { valueKey: 'score', sort: 'desc' },
          { valueKey: 'distance', sort: 'desc' },
        ];
      case 'longestDistance':
        return [
          { valueKey: 'score', sort: 'desc' },
          { valueKey: 'enemiesDefeated', sort: 'desc' },
        ];
      case 'mostBosses':
        return [
          { valueKey: 'score', sort: 'desc' },
          { valueKey: 'enemiesDefeated', sort: 'desc' },
        ];
      case 'mostEnemies':
        return [
          { valueKey: 'score', sort: 'desc' },
          { valueKey: 'bossesDefeated', sort: 'desc' },
        ];
      case 'highestScore':
      default:
        return [
          { valueKey: 'coins', sort: 'desc' },
          { valueKey: 'distance', sort: 'desc' },
        ];
    }
  }

  /** Listing must not depend on the admin key. A missing key used to fail the whole past list. */
  private creationFeePaidFor(createdBy: unknown): number {
    if (typeof createdBy !== 'string' || !createdBy) return 0;
    try {
      return createdBy !== this.adminWallet.getAddress() ? PLAYER_CREATION_FEE_USD_CENTS : 0;
    } catch {
      return 0;
    }
  }

  private categoryFromMetadata(metadata: Record<string, unknown> | null | undefined): Tournament['category'] {
    const record = metadata && typeof metadata === 'object' ? metadata : {};
    const nested = record.config && typeof record.config === 'object' && !Array.isArray(record.config)
      ? (record.config as Record<string, unknown>)
      : {};
    const label = record.categoryLabel ?? nested.categoryLabel;
    const labels: Tournament['category'][] = [
      'totalCoins',
      'longestStreak',
      'highestScore',
      'longestDistance',
      'mostBosses',
      'mostEnemies',
    ];
    if (typeof label === 'string' && (labels as string[]).includes(label)) {
      return label as Tournament['category'];
    }
    const raw = record.category ?? nested.category ?? 2;
    const n = typeof raw === 'number' ? raw : Number(raw);
    return this.u8ToCategory(Number.isFinite(n) ? n : 2);
  }

  /**
   * Get tournament and vault fees from the platform (on-chain lookup, MIST).
   * Gas is determined by the platform via Channel dry-run when building the create transaction; the game does not fetch gas.
   */
  private async getPlatformFees(
    options?: CallPlatformBackendOptions
  ): Promise<{ tournamentCreationFeeMist: number; vaultCreationFeeMist: number } | null> {
    try {
      const [tournamentRes, vaultRes] = await Promise.all([
        platformTournamentClient.getTournamentFee(options),
        platformTournamentClient.getVaultFee(options),
      ]);
      if (!tournamentRes.success || typeof tournamentRes.tournamentCreationFeeMist !== 'number' || tournamentRes.tournamentCreationFeeMist < 0) return null;
      if (!vaultRes.success || typeof vaultRes.vaultCreationFeeMist !== 'number' || vaultRes.vaultCreationFeeMist < 0) return null;
      return {
        tournamentCreationFeeMist: tournamentRes.tournamentCreationFeeMist,
        vaultCreationFeeMist: vaultRes.vaultCreationFeeMist,
      };
    } catch {
      return null;
    }
  }

  private static readonly SUI_COIN_TYPE = '0x2::sui::SUI';
  private static readonly CLOCK_OBJECT_ID = '0x6';

  /**
   * Create a new tournament (admin-created flow only).
   * Admin pays gas/vault/tournament fees and optional starting ante; admin wallet holds CorridorAdminCap and signs vault create (Glacier).
   * For user-created tournaments (user pays), use a separate flow when implemented — do not use this method.
   * Supports custom rewards and starting ante. Uses platform tournament API.
   */
  async createTournament(
    config: {
      name: string;
      category: Tournament['category'];
      startTime: number;  // Unix timestamp (milliseconds)
      endTime: number;    // Unix timestamp (milliseconds)
      entryFeeTickets: number;   // Number of tournament tickets required (typically 1)
      /** Value per ticket in USD cents; when a user enters, this × entryFeeTickets is added to the pool. Required by platform; default 100 ($1). */
      ticketValueUSDCents?: number;
      /** Competition type (e.g. 'all-vs-all'). Required by platform; default 'all-vs-all'. */
      competitionType?: string;
      /** 'individual' or 'team'. Required by platform; default 'individual'. */
      participationMode?: 'individual' | 'team';
      rewardConfig?: RewardCostConfig | null;  // Optional custom reward config (null = default rewards)
      startingAnteUSDCents?: number;  // Optional starting ante (default: 0)
      /** Optional: raw token amount to deposit into pool vault at create (e.g. MIST). When set with rewardTokenTypeId, vault is funded. */
      startingAnteAmountRaw?: string;
      rewardToken?: 'SUI' | 'MEWS' | 'USDC';  // Token type for reward distribution (default: MEWS)
      /** Full Move coin type for pool vault (e.g. 0x2::sui::SUI). When set, a vault is created. */
      rewardTokenTypeId?: string;
      createdBy?: string;  // Tournament creator address (default: admin wallet)
      createdByApiKey?: string;  // Optional API key for creator tracking
      /** Grace after end before the event closes (ms). Defaults to the app's grace setting; the app owns this. */
      gracePeriodMs?: number;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; tournament?: Tournament; error?: string }> {
    const durationError = tournamentDurationError(config.startTime, config.endTime);
    if (durationError) return { success: false, error: durationError };
    try {
      // Use platform identity from env (APP_ID); same as inventory and game config
      const appId = getAppIdFromEnv() || this.config.server.appId || '';

      // Build tournament metadata
      const startingAnteUSDCents = config.startingAnteUSDCents || 0;
      const rewardToken = config.rewardToken || 'MEWS';
      // Full Move coin type for pool vault (so platform creates vault and we can add ante for SUI/MEWS/USDC)
      const mewsType = this.config.token?.mewsTokenTypeId?.trim();
      const usdcType = this.config.token?.usdcTokenTypeId?.trim();
      const rewardTokenTypeId =
        config.rewardTokenTypeId?.trim() ||
        (rewardToken === 'SUI'
          ? '0x2::sui::SUI'
          : rewardToken === 'MEWS' && mewsType
            ? mewsType
            : rewardToken === 'USDC' && usdcType
              ? usdcType
              : undefined);

      // Get default reward config if not provided (on-chain only; throws if not set)
      let rewardConfig = config.rewardConfig;
      if (!rewardConfig || Object.keys(rewardConfig.itemRewards || {}).length === 0) {
        rewardConfig = await this.getDefaultRewardConfig(options);
      }
      // Ensure we never read .poolDistribution etc on undefined (fallback if getDefaultRewardConfig failed)
      const rc = rewardConfig && typeof rewardConfig === 'object' ? rewardConfig : null;
      const safeRewardConfig = {
        rewardDepth: typeof rc?.rewardDepth === 'number' ? rc.rewardDepth : 10,
        poolDepth: typeof rc?.poolDepth === 'number' ? rc.poolDepth : 3,
        poolDistribution: Array.isArray(rc?.poolDistribution) ? rc.poolDistribution : [50, 30, 20],
        poolSource: typeof rc?.poolSource === 'number' ? rc.poolSource : 0,
        itemRewards: rc?.itemRewards && typeof rc.itemRewards === 'object' ? rc.itemRewards : {},
      };

      const tournamentMetadata = {
        category: this.categoryToU8(config.category),
        categoryLabel: config.category,
        entryFeeTickets: config.entryFeeTickets,
        startingAnteUSDCents,
        rewardToken,
        rewardConfig: safeRewardConfig,
      };

      PlatformLogger.info('🏆 [TOURNAMENT CREATE] Creating tournament via platform backend API', {
        name: config.name,
        category: config.category,
        appId,
      });

      // Get fees from platform (on-chain). Gas is determined by the platform via Channel dry-run when it builds the create transaction.
      const fees = await this.getPlatformFees(options);
      if (!fees) {
        return {
          success: false,
          error: 'Could not get tournament and vault fees from platform. Ensure platform is reachable and fees are configured.',
        };
      }
      PlatformLogger.info('🏆 [TOURNAMENT CREATE] Got fees from platform; platform will build create tx via Channel (gas from dry-run)', {
        tournamentCreationFeeMist: fees.tournamentCreationFeeMist,
        vaultCreationFeeMist: fees.vaultCreationFeeMist,
      });

      // Admin-created flow: Station event, then a Glacier prize vault, then bind. Glacier cannot share the event transaction.
      const createdBy = config.createdBy?.trim() || this.adminWallet.getAddress();
      const appAdminAddress = this.adminWallet.getAddress();
      const adminCapId = options?.corridorAdminCapabilityObjectId ?? getCorridorAdminCapabilityObjectIdFromEnv();
      if (!adminCapId?.startsWith('0x')) {
        return { success: false, error: 'Corridor admin capability is not configured.' };
      }
      let anteRaw = config.startingAnteAmountRaw?.trim() || '0';
      if ((!anteRaw || BigInt(anteRaw) === 0n) && startingAnteUSDCents > 0) {
        const conversion = await priceConverter.convertUSDToToken(startingAnteUSDCents / 100, rewardToken);
        if (!conversion.success || !conversion.tokenAmount) {
          return {
            success: false,
            error: conversion.error || 'Could not convert the starting ante into the reward token.',
          };
        }
        anteRaw = conversion.tokenAmount;
      }
      const competitionType = (config.competitionType?.trim() || 'all-vs-all');
      const participationMode = config.participationMode === 'team' ? 'team' : 'individual';
      const feeMist = fees.tournamentCreationFeeMist + fees.vaultCreationFeeMist;
      const callOptions = buildPlatformCallOptions();
      const gracePeriodMs =
        typeof config.gracePeriodMs === 'number' && config.gracePeriodMs > 0
          ? Math.floor(config.gracePeriodMs)
          : (await getTournamentSettings()).gracePeriodMs;
      const buildRes = await buildBatchViaChannel(
        {
          operations: [{
            operationId: 'regatta-create-tournament',
            params: {
              gracePeriodMs,
              name: config.name,
              competitionType,
              participationMode,
              startTime: config.startTime,
              endTime: config.endTime,
              entryFeeTickets: config.entryFeeTickets,
              ticketValueUSDCents: config.ticketValueUSDCents ?? 100,
              startingAnteUSDCents,
              startingAnteAmountRaw: anteRaw,
              rewardToken,
              rewardTokenTypeId,
              rewardConfig: tournamentMetadata.rewardConfig,
              rankingConfig: this.rankingConfigForCreate(),
              rules: await this.payoutRulesForCreate(),
              submissionWritePolicy: 'replace',
              tieBreaks: this.tieBreaksForCategory(config.category),
              config: {
                category: tournamentMetadata.category,
                categoryLabel: tournamentMetadata.categoryLabel,
                entryFeeTickets: config.entryFeeTickets,
                ticketValueUSDCents: config.ticketValueUSDCents ?? 100,
                submissionWritePolicy: 'replace',
              },
              createdBy,
              createdByApiKey: config.createdByApiKey,
              appAdminAddress,
              corridorAdminCapId: adminCapId,
              platformGasPaymentAmountMist: feeMist,
              skipPlatformPayment: feeMist === 0,
            },
          }],
        },
        callOptions
      );
      if (!buildRes.success || !buildRes.transactions?.[0]) {
        return {
          success: false,
          error: buildRes.error ?? buildRes.errors?.[0] ?? 'Platform did not return a tournament transaction.',
        };
      }
      const exec = await signAndExecuteSigned({
        keypair: this.adminWallet.getKeypair(),
        transactionBytesBase64: buildRes.transactions[0],
        options: callOptions,
      }) as { success: boolean; digest?: string; error?: string; objectChanges?: unknown };
      if (!exec.success) {
        return { success: false, error: exec.error ?? 'Tournament create transaction failed.' };
      }
      const eventObjectId = createdStationEventObjectId(exec.objectChanges);
      if (!eventObjectId) {
        return {
          success: false,
          error: `Tournament transaction succeeded (${exec.digest ?? 'no digest'}) but the event object id was not in the result.`,
        };
      }
      const pool = await attachEventPoolVault({
        eventObjectId,
        senderAddress: appAdminAddress,
        keypair: this.adminWallet.getKeypair(),
        endTime: config.endTime,
        gracePeriodMs,
        label: `tournament-${config.name.trim().slice(0, 32)}`,
        startingAnteAmountRaw: anteRaw,
        vaultCoinTypeId: rewardTokenTypeId,
      });
      if (!pool.success) {
        return {
          success: false,
          error: pool.error ?? 'Tournament was created but the prize vault could not be bound.',
        };
      }
      const custody = await attachUniqueCustodyVault({
        eventObjectId,
        label: config.name.trim().slice(0, 64) || 'tournament-custody',
        senderAddress: appAdminAddress,
        keypair: this.adminWallet.getKeypair(),
      });
      if (!custody.success) {
        return {
          success: false,
          error: custody.error ?? 'Tournament was created but the unique-item vault could not be bound.',
        };
      }
      const loaded = await this.getTournament(eventObjectId);
      const tournamentResponse = loaded.success && loaded.tournament
        ? loaded.tournament
        : {
            tournamentId: 0,
            name: config.name,
            category: config.category,
            startTime: config.startTime,
            endTime: config.endTime,
            entryFeeTickets: config.entryFeeTickets,
            ticketValueUSDCents: config.ticketValueUSDCents ?? 100,
            prizePoolUSDCents: startingAnteUSDCents,
            participants: 0,
            status: 'upcoming' as const,
            createdAt: Date.now(),
            objectId: eventObjectId,
            startingAnteUSDCents,
            rewardToken,
            createdBy,
          };

      // Map platform response to Tournament interface
      const mappedTournament: Tournament = {
        tournamentId: tournamentResponse.tournamentId,
        name: tournamentResponse.name,
        category: tournamentResponse.category,
        startTime: tournamentResponse.startTime,
        endTime: tournamentResponse.endTime,
        entryFeeTickets: tournamentResponse.entryFeeTickets,
        ticketValueUSDCents: tournamentResponse.ticketValueUSDCents ?? config.ticketValueUSDCents ?? 100,
        prizePoolUSDCents: tournamentResponse.prizePoolUSDCents || startingAnteUSDCents,
        participants: tournamentResponse.participants || 0,
        status: tournamentResponse.status,
        createdAt: tournamentResponse.createdAt,
        objectId: tournamentResponse.objectId,
        rewardConfig: config.rewardConfig || null,
        startingAnteUSDCents: tournamentResponse.startingAnteUSDCents || startingAnteUSDCents,
        rewardToken: tournamentResponse.rewardToken || rewardToken,
        createdBy: tournamentResponse.createdBy,
        creationFeePaid: 0, // Admin-created: no creation fee paid by creator
        creatorRewardUSDCents: 0,
        creatorRewardPaid: false,
        hasCustomRewards: !!(config.rewardConfig && Object.keys(config.rewardConfig.itemRewards || {}).length > 0),
        poolVaultId: tournamentResponse.poolVaultId,
        poolVaultBalanceRaw: tournamentResponse.poolVaultBalanceRaw,
        poolVaultCoinTypeId: tournamentResponse.poolVaultCoinTypeId,
      };

      // Clear cache so the new tournament appears in listings immediately
      this.clearActiveTournamentsCache();

      PlatformLogger.info('🏆 [TOURNAMENT CREATE] Tournament created successfully', {
        tournamentId: mappedTournament.tournamentId,
        objectId: mappedTournament.objectId,
        name: mappedTournament.name,
      });

      return {
        success: true,
        tournament: mappedTournament,
      };
    } catch (error) {
      PlatformLogger.error('🏆 [TOURNAMENT CREATE] Error creating tournament', {
        error: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack : undefined,
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Get tournament by object ID
   * Uses platform EventService to read event data
   */
  async getTournament(objectId: string): Promise<{ success: boolean; tournament?: Tournament; error?: string }> {
    try {
      const eventResult = await platformEventsClient.getEvent(objectId);
      
      if (eventResult.success && eventResult.event) {
        const event = eventResult.event;
        
        // Verify this is a tournament event
        if (Number((event as any)?.type) !== 0) { // EVENT_TYPE_TOURNAMENT = 0
          return {
            success: false,
            error: 'Object is not a tournament event',
          };
        }

        // Parse tournament metadata
        const metadata = event.metadata || {};
        const category = this.categoryFromMetadata(metadata);
        const entryFeeTickets = metadata.entryFeeTickets ?? metadata.config?.entryFeeTickets ?? 1;
        const startingAnteUSDCents = metadata.startingAnteUSDCents ?? 0;
        const rewardToken = metadata.rewardToken || 'MEWS';
        const rewardConfig = metadata.rewardConfig || metadata.config?.rewardConfig || null;
        const hasCustomRewards = !!(rewardConfig && Object.keys(rewardConfig.itemRewards || {}).length > 0);

        const ticketValueUSDCents = metadata.ticketValueUSDCents != null ? Number(metadata.ticketValueUSDCents) : undefined;
        const poolVaultId = event.poolVault?.vaultId ?? (metadata.vaultId && typeof metadata.vaultId === 'string' ? metadata.vaultId : undefined);
        const poolVaultBalanceRaw = event.poolVault?.balanceRaw != null ? String(event.poolVault.balanceRaw) : (metadata.poolVaultBalanceRaw != null ? String(metadata.poolVaultBalanceRaw) : undefined);
        const poolVaultCoinTypeId = event.poolVault?.coinTypeId ?? (metadata.poolVaultCoinTypeId && typeof metadata.poolVaultCoinTypeId === 'string' ? metadata.poolVaultCoinTypeId : undefined);
        const prizePoolUSDCents = await this.prizePoolUsdCents({
          startingAnteUSDCents,
          multiDomainVaultId: typeof event.multiDomainVaultId === 'string' ? event.multiDomainVaultId : undefined,
        });

        // Determine status
        const now = Date.now();
        let status: 'upcoming' | 'active' | 'ended';
        if (now < event.startTime) {
          status = 'upcoming';
        } else if (now <= event.endTime) {
          status = 'active';
        } else {
          status = 'ended';
        }

        PlatformLogger.info('🏆 [TOURNAMENT GET] Tournament retrieved via platform service', {
          tournamentId: event.eventId,
          objectId,
          name: event.name,
          category,
          participants: event.participantCount,
          prizePoolUSDCents,
          poolVaultBalanceRaw,
        });

        const tournament: Tournament = {
          tournamentId: event.eventId,
          name: event.name,
          category,
          startTime: event.startTime,
          endTime: event.endTime,
          entryFeeTickets,
          ticketValueUSDCents,
          prizePoolUSDCents,
          participants: event.participantCount,
          status,
          createdAt: event.createdAt,
          objectId: event.objectId,
          rewardConfig,
          startingAnteUSDCents,
          rewardToken,
          createdBy: event.createdBy,
          creationFeePaid: this.creationFeePaidFor(event.createdBy),
          creatorRewardUSDCents: 0,
          creatorRewardPaid: false,
          hasCustomRewards,
          poolVaultId,
          poolVaultBalanceRaw,
          poolVaultCoinTypeId,
        };

        return {
          success: true,
          tournament,
        };
      }

      // Platform-only: no chain fallback
      return {
        success: false,
        error: eventResult.error || 'Tournament not found',
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  private _enteredLoad = new Map<string, Promise<Tournament[]>>();

  /**
   * Load this wallet's entered tournaments from Station's player index and store that list.
   * Called when the wallet connects, and again after a successful enter.
   */
  async refreshPlayerEnteredTournaments(
    playerAddress: string,
    options?: CallPlatformBackendOptions
  ): Promise<Tournament[]> {
    const id = this.normalizePlayerAddress(playerAddress);
    const existing = this._enteredLoad.get(id);
    if (existing) return existing;
    const load = this.fetchPlayerEnteredFromStation(playerAddress, options).finally(() => {
      this._enteredLoad.delete(id);
    });
    this._enteredLoad.set(id, load);
    return load;
  }

  /** Stored list for this wallet. Empty when the wallet has not been loaded yet. */
  async readStoredPlayerEnteredTournaments(playerAddress: string): Promise<Tournament[] | null> {
    const saved = await readPlayerEnteredTournaments(playerAddress);
    if (!saved) return null;
    return saved.tournaments.map((row) => this.withEnteredClockStatus(row as Tournament));
  }

  private withEnteredClockStatus(tournament: Tournament): Tournament {
    const now = Date.now();
    const status: Tournament['status'] =
      now < tournament.startTime ? 'upcoming' : now <= tournament.endTime ? 'active' : 'ended';
    return status === tournament.status ? tournament : { ...tournament, status };
  }

  private async fetchPlayerEnteredFromStation(
    playerAddress: string,
    options?: CallPlatformBackendOptions
  ): Promise<Tournament[]> {
    const events: any[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const res = await platformEventsClient.getPlayerEnteredEvents(
        playerAddress,
        { cursor, limit: 200 },
        options
      );
      if (!res.success) {
        throw new Error(res.error || 'Failed to load entered tournaments');
      }
      if (Array.isArray(res.events)) events.push(...res.events);
      const next = typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!next || next === cursor) break;
      cursor = next;
    }
    const tournaments = await this.mapStationEventsToTournaments(events);
    await writePlayerEnteredTournaments(playerAddress, tournaments);
    PlatformLogger.info('🏆 [PLAYER ENTERED] Stored entered tournaments from player index', {
      playerAddress,
      count: tournaments.length,
    });
    return tournaments.map((row) => this.withEnteredClockStatus(row));
  }

  /**
   * Tournament ids this player has entered. Reads the stored list, or loads the player index once.
   */
  async getPlayerEnteredTournaments(
    playerAddress: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; tournamentIds?: number[]; objectIds?: string[]; error?: string }> {
    try {
      const stored = await this.readStoredPlayerEnteredTournaments(playerAddress);
      const tournaments = stored ?? (await this.refreshPlayerEnteredTournaments(playerAddress, options));
      return {
        success: true,
        tournamentIds: tournaments.map((t) => t.tournamentId),
        objectIds: tournaments.map((t) => t.objectId),
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : 'Unknown error';
      PlatformLogger.error('Error getting player entered tournaments', { playerAddress, error: errMsg });
      return { success: false, error: errMsg };
    }
  }

  /**
   * Get full tournament details by object IDs (platform only).
   * Used by My Tournaments so we do not query Sonar by game package.
   */
  async getTournamentsByObjectIds(objectIds: string[]): Promise<Tournament[]> {
    if (objectIds.length === 0) return [];
    const results = await Promise.allSettled(objectIds.map((id) => this.getTournament(id)));
    const tournaments: Tournament[] = [];
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.success && result.value.tournament) {
        tournaments.push(result.value.tournament);
      }
    }
    tournaments.sort((a, b) => b.endTime - a.endTime);
    return tournaments;
  }

  /**
   * Check if a player is a participant in a tournament
   * Uses this event's Station entries (GET api/station/:id/entries) — authoritative vs ticket burn alone.
   */
  async isPlayerParticipant(
    tournamentObjectId: string,
    playerAddress: string
  ): Promise<{ success: boolean; isParticipant: boolean; error?: string; enteredTournamentIds?: number[] }> {
    try {
      const tournament = await this.getTournament(tournamentObjectId);
      if (!tournament.success || !tournament.tournament) {
        return {
          success: false,
          isParticipant: false,
          error: 'Tournament not found',
        };
      }

      const tournamentId = tournament.tournament.tournamentId;
      const tournamentName = tournament.tournament.name;
      const playerLower = this.normalizePlayerAddress(playerAddress);

      const entryKey = `entries:${tournamentObjectId}`;
      const entriesResult = await this.getEventEntriesWithDedupe(entryKey, tournamentObjectId);

      if (!entriesResult.success) {
        PlatformLogger.warn('🏆 [PARTICIPANT CHECK] Failed to load entries for event', {
          tournamentObjectId,
          tournamentId,
          playerAddress,
          error: entriesResult.error,
        });
        return {
          success: false,
          isParticipant: false,
          error: entriesResult.error || 'Failed to load tournament entries',
        };
      }

      const rows = entriesResult.entries ?? [];
      const isParticipant = rows.some((entry) => this.addressFromStationEventEntry(entry) === playerLower);

      let enteredTournamentIds: number[] = [];
      if (isParticipant) {
        enteredTournamentIds = [tournamentId];
      } else {
        const entered = await this.getPlayerEnteredTournaments(playerAddress);
        enteredTournamentIds = entered.tournamentIds ?? [];
      }

      if (isParticipant) {
        PlatformLogger.info('✅ [PARTICIPANT CHECK] Player IS tournament participant (matched Station entry row)', {
          tournamentObjectId,
          tournamentId,
          tournamentName,
          playerAddress,
          entryRowCount: rows.length,
        });
      } else {
        PlatformLogger.warn('❌ [PARTICIPANT CHECK] Player is NOT tournament participant', {
          tournamentObjectId,
          tournamentId,
          tournamentName,
          playerAddress,
          entryRowCount: rows.length,
          enteredTournamentIds,
        });
      }

      return {
        success: true,
        isParticipant,
        enteredTournamentIds,
      };
    } catch (error) {
      PlatformLogger.error('Error checking player participation', {
        tournamentObjectId,
        playerAddress,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return {
        success: false,
        isParticipant: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Get active and upcoming tournaments
   * Returns tournaments that are either currently active or upcoming (not yet started)
   * Uses platform EventService to query active events
   * Uses caching to reduce RPC calls and handle rate limits gracefully
   */
  async getActiveTournaments(forceRefresh = false): Promise<Tournament[]> {
    // Check cache first
    if (!forceRefresh && this._activeTournamentsCache && this._activeTournamentsCacheTimestamp) {
      const cacheAge = Date.now() - this._activeTournamentsCacheTimestamp;
      if (cacheAge < this._activeTournamentsCacheTTL) {
        PlatformLogger.debug('Returning cached active tournaments', {
          count: this._activeTournamentsCache.length,
          cacheAge,
        });
        return this._activeTournamentsCache;
      }
    }

    try {
      const appId = getAppIdFromEnv() || this.config.server.appId || '';

      // Station has separate upcoming vs active tables. Query both explicitly and merge.
      const [upcomingRes, activeRes] = await Promise.all([
        this.getEventsWithDedupe('upcoming'),
        this.getEventsWithDedupe('active'),
      ]);

      if (!upcomingRes.success || !activeRes.success) {
        const err = upcomingRes.error || activeRes.error || 'Failed to get events';
        PlatformLogger.warn('Failed to get upcoming/active events from platform service', { error: err });
        throw new PlatformError(PlatformErrorCode.PLATFORM_ERROR, err);
      }
      const upcomingTournaments = await this.mapStationEventsToTournaments(upcomingRes.events ?? [], 'upcoming');
      const activeTournaments = await this.mapStationEventsToTournaments(activeRes.events ?? [], 'active');
      const tournaments = [...upcomingTournaments, ...activeTournaments];

      // Update cache
      this._activeTournamentsCache = tournaments;
      this._activeTournamentsCacheTimestamp = Date.now();

      PlatformLogger.info('🏆 [TOURNAMENT GET ACTIVE] Retrieved active tournaments via platform service', {
        count: tournaments.length,
        ...(appId ? { appId } : {}),
      });

      return tournaments;
    } catch (error) {
      PlatformLogger.error('Error getting active tournaments', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      // Full platform wiring: no fallback to legacy game contract tables.
      throw error;
    }
  }

  /**
   * Map Station API events (type 0 = tournament) to Tournament[].
   * Used by getActiveTournaments, getUpcomingTournaments, and getActiveTournamentsOnly.
   */
  private async mapStationEventsToTournaments(events: any[], assumedStatus?: 'upcoming' | 'active' | 'ended'): Promise<Tournament[]> {
    const tournamentEvents = (events || []).filter((e: any) => Number((e as any)?.type) === 0); // EVENT_TYPE_TOURNAMENT = 0
    return Promise.all(tournamentEvents.map(async (event: any) => {
      const metadata = event.metadata || {};
      const category = this.categoryFromMetadata(metadata);
      const entryFeeTickets = metadata.entryFeeTickets ?? metadata.config?.entryFeeTickets ?? 1;
      const startingAnteUSDCents = metadata.startingAnteUSDCents ?? 0;
      const rewardToken = metadata.rewardToken || 'MEWS';
      const rewardConfig = metadata.rewardConfig || metadata.config?.rewardConfig || null;
      const hasCustomRewards = !!(rewardConfig && Object.keys(rewardConfig.itemRewards || {}).length > 0);
      // Status is Clock-true from the Station open list (upcoming: now<start; active: start<=now<=end+grace).
      // Prefer the classification the caller passes (assumedStatus) over time-based self-filtering.
      const status: 'upcoming' | 'active' | 'ended' =
        assumedStatus ??
        (event?.statusLabel === 'upcoming' ? 'upcoming' : event?.statusLabel === 'active' ? 'active' : 'ended');
      const poolVaultId = event.poolVault?.vaultId ?? (metadata.vaultId && typeof metadata.vaultId === 'string' ? metadata.vaultId : undefined);
      const poolVaultBalanceRaw = event.poolVault?.balanceRaw != null ? String(event.poolVault.balanceRaw) : (metadata.poolVaultBalanceRaw != null ? String(metadata.poolVaultBalanceRaw) : undefined);
      const poolVaultCoinTypeId = event.poolVault?.coinTypeId ?? (metadata.poolVaultCoinTypeId && typeof metadata.poolVaultCoinTypeId === 'string' ? metadata.poolVaultCoinTypeId : undefined);
      const ticketValueUSDCents = metadata.ticketValueUSDCents != null ? Number(metadata.ticketValueUSDCents) : undefined;
      const prizePoolUSDCents = await this.prizePoolUsdCents({
        startingAnteUSDCents,
        multiDomainVaultId: typeof event.multiDomainVaultId === 'string' ? event.multiDomainVaultId : undefined,
      });
      const distributionStatus = event.rewardsDistributed === true ? DISTRIBUTION_COMPLETED : DISTRIBUTION_PENDING;
      return {
        tournamentId: event.eventId,
        name: event.name,
        category,
        startTime: event.startTime,
        endTime: event.endTime,
        entryFeeTickets,
        ticketValueUSDCents,
        prizePoolUSDCents,
        participants: event.participantCount,
        status,
        createdAt: event.createdAt,
        objectId: event.objectId,
        distributionStatus,
        rewardsDistributed: event.rewardsDistributed === true,
        rewardConfig,
        startingAnteUSDCents,
        rewardToken,
        createdBy: event.createdBy,
        creationFeePaid: this.creationFeePaidFor(event.createdBy),
        creatorRewardUSDCents: 0,
        creatorRewardPaid: false,
        hasCustomRewards,
        poolVaultId,
        poolVaultBalanceRaw,
        poolVaultCoinTypeId,
      };
    }));
  }

  /**
   * Get upcoming tournaments only (Station open list, now < start).
   */
  async getUpcomingTournaments(_forceRefresh = false): Promise<Tournament[]> {
    const res = await this.getEventsWithDedupe('upcoming');
    if (!res.success) {
      throw new PlatformError(PlatformErrorCode.PLATFORM_ERROR, res.error ?? 'Failed to get upcoming events');
    }
    const tournaments = await this.mapStationEventsToTournaments(res.events ?? [], 'upcoming');
    PlatformLogger.info('🏆 [TOURNAMENT GET UPCOMING] Retrieved upcoming tournaments via platform', { count: tournaments.length });
    return tournaments;
  }

  /**
   * Get active tournaments only (Station open list, start <= now <= end + grace).
   */
  async getActiveTournamentsOnly(_forceRefresh = false): Promise<Tournament[]> {
    const res = await this.getEventsWithDedupe('active');
    if (!res.success) {
      throw new PlatformError(PlatformErrorCode.PLATFORM_ERROR, res.error ?? 'Failed to get active events');
    }
    const tournaments = await this.mapStationEventsToTournaments(res.events ?? [], 'active');
    PlatformLogger.info('🏆 [TOURNAMENT GET ACTIVE ONLY] Retrieved active tournaments via platform', { count: tournaments.length });
    return tournaments;
  }

  /**
   * Clear the active tournaments cache (useful after creating a new tournament)
   */
  clearActiveTournamentsCache() {
    this._activeTournamentsCache = null;
    this._activeTournamentsCacheTimestamp = 0;
    PlatformLogger.debug('Cleared active tournaments cache');
  }

  private async getEventsWithDedupe(
    status: 'upcoming' | 'active',
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; events?: any[]; error?: string }> {
    const key = `events:${status}`;
    const inFlight = this._inFlightEventFetches.get(key);
    if (inFlight) return inFlight;
    const request = (status === 'upcoming'
      ? platformEventsClient.getUpcomingEvents(options)
      : platformEventsClient.getActiveEvents(options))
      .finally(() => {
        this._inFlightEventFetches.delete(key);
      });
    this._inFlightEventFetches.set(key, request);
    return request;
  }

  private async getEventEntriesWithDedupe(
    dedupeKey: string,
    eventObjectId: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; entries?: Array<{ participantAddress?: string; enteredAt?: number; entryData?: Record<string, unknown>; participant?: string }>; error?: string }> {
    const inFlight = this._inFlightEventFetches.get(dedupeKey);
    if (inFlight) {
      const reused = await inFlight;
      return reused as unknown as { success: boolean; entries?: Array<{ participantAddress?: string; enteredAt?: number; entryData?: Record<string, unknown>; participant?: string }>; error?: string };
    }
    const request = platformEventsClient.getEventEntries(eventObjectId, options)
      .finally(() => {
        this._inFlightEventFetches.delete(dedupeKey);
      });
    this._inFlightEventFetches.set(dedupeKey, request as unknown as Promise<{ success: boolean; events?: any[]; error?: string }>);
    return request;
  }

  /**
   * Get past tournaments (ended tournaments).
   * Reads the pending + done lists the app enabled at Station root create.
   */
  async getPastTournaments(limit: number = 50): Promise<Tournament[]> {
    const appId = getAppIdFromEnv() || this.config.server.appId || '';
    const byId = new Map<string, Tournament>();

    try {
      const pastResult = await platformEventsClient.getPastEvents(limit);
      if (pastResult.success && Array.isArray(pastResult.events)) {
        for (const tournament of await this.mapStationEventsToTournaments(pastResult.events, 'ended')) {
          if (tournament.objectId) byId.set(tournament.objectId, { ...tournament, status: 'ended' });
        }
      } else if (!pastResult.success) {
        PlatformLogger.warn('Station past table unavailable', { error: pastResult.error, appId });
      }
    } catch (error) {
      PlatformLogger.error('Error reading Station past table', {
        error: error instanceof Error ? error.message : 'Unknown error',
        appId,
      });
    }

    // Ended events stay on the open list until the lifecycle cycle advances them to pending.
    // Include those so a missing or failing past table does not hide them.
    try {
      const live = await this.getActiveTournaments(false);
      const now = Date.now();
      for (const tournament of live) {
        const end = Number(tournament.endTime);
        if (!tournament.objectId || !Number.isFinite(end) || end <= 0 || now <= end) continue;
        if (!byId.has(tournament.objectId)) {
          byId.set(tournament.objectId, { ...tournament, status: 'ended' });
        }
      }
    } catch (error) {
      if (byId.size === 0) throw error;
      PlatformLogger.warn('Live tournament list unavailable while building past tournaments', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }

    const pastList = Array.from(byId.values()).sort((a, b) => Number(b.endTime) - Number(a.endTime));
    const capped = pastList.slice(0, limit);
    PlatformLogger.info('🏆 [TOURNAMENT GET PAST] Retrieved past tournaments via platform', {
      count: capped.length,
      fromPastTable: byId.size,
      appId,
    });
    return capped;
  }

  /**
   * Raw reward-token amount to deposit for this entry, plus the vault coin type and admin cap.
   * Entry must include these on the same transaction as the ticket spend.
   */
  async entryPoolDepositParams(
    tournament: Tournament,
    tickets: Array<{ valuePaidUsdCents: number }>,
    entryFeeTickets: number
  ): Promise<
    | { success: true; poolDepositAmountRaw: string; poolDepositCoinTypeId: string; corridorAdminCapId: string }
    | { success: false; error: string }
  > {
    if (!tournament.poolVaultId?.startsWith('0x')) {
      return { success: false, error: 'Tournament has no pool vault. Entry was not submitted.' };
    }
    if (!tournament.poolVaultCoinTypeId?.includes('::')) {
      return { success: false, error: 'Tournament vault has no reward coin type. Entry was not submitted.' };
    }
    if (!tournament.rewardToken) {
      return { success: false, error: 'Tournament has no reward token. Entry was not submitted.' };
    }
    const corridorAdminCapId = getCorridorAdminCapabilityObjectIdFromEnv();
    if (!corridorAdminCapId?.startsWith('0x')) {
      return { success: false, error: 'Corridor admin capability is not configured. Entry was not submitted.' };
    }
    const fromTickets = tickets.reduce((sum, ticket) => sum + (Number(ticket.valuePaidUsdCents) || 0), 0);
    const feeCount = Math.max(1, Math.floor(entryFeeTickets));
    const fallbackCents = (tournament.ticketValueUSDCents ?? 100) * feeCount;
    const totalCents = fromTickets > 0 ? fromTickets : fallbackCents;
    if (!(totalCents > 0)) {
      return { success: false, error: 'Ticket value is zero, so the prize pool cannot be funded. Entry was not submitted.' };
    }
    const conversion = await priceConverter.convertUSDToToken(totalCents / 100, tournament.rewardToken);
    if (!conversion.success || !conversion.tokenAmount || !(BigInt(conversion.tokenAmount) > 0n)) {
      return {
        success: false,
        error: conversion.error || 'Could not convert the ticket value into the reward token. Entry was not submitted.',
      };
    }
    return {
      success: true,
      poolDepositAmountRaw: conversion.tokenAmount,
      poolDepositCoinTypeId: tournament.poolVaultCoinTypeId,
      corridorAdminCapId,
    };
  }

  /**
   * Enter tournament for a player (admin wallet pays gas)
   * This provides smooth UX where admin pays for gas fees
   * Uses platform tournament extension service
   */
  async enterTournamentForPlayer(
    playerAddress: string,
    tournamentObjectId: string,
    _ticketId?: number,
    appId?: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; transactionDigest?: string; error?: string }> {
    try {
      const tournamentResult = await this.getTournament(tournamentObjectId);
      const entryFeeTickets = Math.max(1, Math.floor(tournamentResult.tournament?.entryFeeTickets || 1));
      const { availableTickets, readPlayerTickets } = await import('@/lib/services/platform/reservoir/ticket-units');
      const ticketRead = await readPlayerTickets(playerAddress, options);
      if (!ticketRead.success) {
        return { success: false, error: ticketRead.error || 'Failed to read tickets' };
      }
      const ticketsToSpend = availableTickets(ticketRead.tickets).slice(0, entryFeeTickets);
      if (ticketsToSpend.length < entryFeeTickets) {
        return {
          success: false,
          error: `Need ${entryFeeTickets} ticket${entryFeeTickets === 1 ? '' : 's'}. This wallet has ${availableTickets(ticketRead.tickets).length}.`,
        };
      }
      PlatformLogger.info('🏆 [TOURNAMENT ENTRY] Starting tournament entry via platform backend API', {
        playerAddress,
        tournamentObjectId,
        entryFeeTickets,
        unitIds: ticketsToSpend.map((t) => t.unitId),
        appId: appId || this.config.server.appId,
      });

      if (!tournamentResult.success || !tournamentResult.tournament) {
        return { success: false, error: tournamentResult.error || 'Tournament not found' };
      }
      const poolDeposit = await this.entryPoolDepositParams(tournamentResult.tournament, ticketsToSpend, entryFeeTickets);
      if (!poolDeposit.success) {
        return { success: false, error: poolDeposit.error };
      }

      const result = await platformTournamentClient.enterTournament(
        {
          tournamentObjectId,
          playerAddress,
          unitIds: ticketsToSpend.map((t) => t.unitId),
          poolDepositAmountRaw: poolDeposit.poolDepositAmountRaw,
          poolDepositCoinTypeId: poolDeposit.poolDepositCoinTypeId,
          corridorAdminCapId: poolDeposit.corridorAdminCapId,
        },
        options
      );

      if (!result.success) {
        PlatformLogger.error('🏆 [TOURNAMENT ENTRY] Failed to enter tournament', {
          playerAddress,
          tournamentObjectId,
          entryFeeTickets,
          error: result.error,
        });
        return {
          success: false,
          error: result.error || 'Failed to enter tournament',
        };
      }

      PlatformLogger.info('🏆 [TOURNAMENT ENTRY] Tournament entry successful', {
        playerAddress,
        tournamentObjectId,
        entryFeeTickets,
        transactionDigest: result.digest,
      });

      return {
        success: true,
        transactionDigest: result.digest,
      };
    } catch (error) {
      PlatformLogger.error('🏆 [TOURNAMENT ENTRY] Exception during tournament entry', {
        playerAddress,
        tournamentObjectId,
        error: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack : undefined,
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Get tournament leaderboard
   * Uses platform EventService to read submissions from event
   */
  async getTournamentLeaderboard(
    tournamentObjectId: string,
    limit: number = 100,
    viewerAddress?: string
  ): Promise<{ success: boolean; leaderboard?: LeaderboardEntry[]; viewer?: LeaderboardEntry | null; error?: string }> {
    try {
      PlatformLogger.info('🏆 [LEADERBOARD SERVICE] Starting leaderboard fetch via platform service', {
        tournamentObjectId,
        limit,
      });

      // Get tournament to extract category
      const tournament = await this.getTournament(tournamentObjectId);
      if (!tournament.success || !tournament.tournament) {
        PlatformLogger.error('🏆 [LEADERBOARD SERVICE] Tournament not found', {
          tournamentObjectId,
          error: tournament.error,
        });
        return {
          success: false,
          error: 'Tournament not found',
        };
      }

      const tournamentCategory = tournament.tournament.category;
      const tournamentId = tournament.tournament.tournamentId;
      const tournamentName = tournament.tournament.name;

      PlatformLogger.info('🏆 [LEADERBOARD SERVICE] Tournament details', {
        tournamentObjectId,
        tournamentId,
        tournamentName,
        category: tournamentCategory,
      });

      // Try to get submissions from event service (new platform system)
      const submissionsResult = await platformEventsClient.getSubmissions(tournamentObjectId);
      
      if (submissionsResult.success && submissionsResult.submissions) {
        PlatformLogger.info('🏆 [LEADERBOARD SERVICE] Reading leaderboard from event submissions', {
          tournamentObjectId,
          tournamentId,
          submissionCount: submissionsResult.submissions.length,
        });

        // Parse submissions and build leaderboard
        const submissionMap = new Map<string, {
          value: number;
          playerName: string;
          submission: any;
          submittedAt: number;
        }>();

        for (const submission of submissionsResult.submissions) {
          try {
            const submissionData = submission.submissionData;
            if (!submissionData || typeof submissionData !== 'object') {
              continue;
            }

            const categoryValue = this.categoryValueFromSubmission(
              submissionData as Record<string, unknown>,
              tournamentCategory
            );

            const playerName = typeof submissionData.playerName === 'string' ? submissionData.playerName : '';
            const participantKey = this.normalizePlayerAddress(submission.participant);
            if (!participantKey) continue;
            const existing = submissionMap.get(participantKey);

            // Debug: log the first few submissions so we can confirm on-chain payload shape.
            if (submissionMap.size < 3) {
              PlatformLogger.info('🏆 [LEADERBOARD SERVICE] Submission sample', {
                tournamentObjectId,
                participant: submission.participant,
                tournamentCategory,
                categoryValue,
                raw: {
                  value: (submissionData as any).value,
                  score: (submissionData as any).score,
                  distance: (submissionData as any).distance,
                  coins: (submissionData as any).coins,
                  bossesDefeated: (submissionData as any).bossesDefeated,
                  enemiesDefeated: (submissionData as any).enemiesDefeated,
                  longestCoinStreak: (submissionData as any).longestCoinStreak,
                  keys: Object.keys(submissionData as Record<string, unknown>).slice(0, 30),
                },
              });
            }

            // Keep the best submission (highest value for this category)
            if (!existing || categoryValue > existing.value) {
              submissionMap.set(participantKey, {
                value: categoryValue,
                playerName,
                submission: submissionData,
                submittedAt: submission.submittedAt ?? 0,
              });
            } else if (
              categoryValue === existing.value &&
              this.tieBreakSubmissions(tournamentCategory, existing.submission || {}, submissionData) > 0
            ) {
              submissionMap.set(participantKey, {
                value: categoryValue,
                playerName: playerName || existing.playerName,
                submission: submissionData,
                submittedAt: submission.submittedAt ?? 0,
              });
            }
          } catch (parseError) {
            PlatformLogger.warn('Failed to parse submission data', {
              tournamentObjectId,
              participant: submission.participant,
              error: parseError instanceof Error ? parseError.message : 'Unknown error',
            });
          }
        }

        // Convert to leaderboard entries and sort (include submission for tie-breaking only)
        const withSubmission = Array.from(submissionMap.entries())
          .map(([address, data]) => ({
            rank: 0,
            playerAddress: address,
            playerName: data.playerName || undefined,
            value: data.value,
            displayValue: this.formatCategoryValue(tournamentCategory, data.value),
            submission: data.submission as Record<string, unknown>,
          }))
          .sort((a, b) => {
            if (b.value !== a.value) return b.value - a.value;
            return this.tieBreakSubmissions(tournamentCategory, a.submission || {}, b.submission || {});
          });
        const rankedEntries: LeaderboardEntry[] = withSubmission
          .map((entry, index) => ({
            rank: index + 1,
            playerAddress: entry.playerAddress,
            playerName: entry.playerName,
            value: entry.value,
            displayValue: entry.displayValue,
          }));
        const viewerKey = viewerAddress ? this.normalizePlayerAddress(viewerAddress) : '';
        const viewer = viewerKey
          ? rankedEntries.find((entry) => this.normalizePlayerAddress(entry.playerAddress) === viewerKey) ?? null
          : null;
        const leaderboardEntries = rankedEntries.slice(0, limit);

        PlatformLogger.info('🏆 [LEADERBOARD SERVICE] Leaderboard built from event submissions', {
          tournamentObjectId,
          tournamentId,
          entryCount: leaderboardEntries.length,
        });

        return {
          success: true,
          leaderboard: leaderboardEntries,
          viewer,
        };
      }

      // Platform-only: no chain fallback
      return {
        success: false,
        error: submissionsResult.error || 'Failed to get leaderboard from platform',
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Format category value for display
   */
  private formatCategoryValue(category: Tournament['category'], value: number): string {
    return value.toLocaleString();
  }

  /**
   * Tie-break submissions based on category
   */
  private tieBreakSubmissions(
    category: Tournament['category'],
    submissionA: Record<string, any>,
    submissionB: Record<string, any>
  ): number {
    const getStat = (submission: Record<string, any>, key: string): number => {
      return Number(submission[key]) || 0;
    };

    switch (category) {
      case 'longestStreak':
        // Primary: longestCoinStreak (already compared), Secondary: coins, Tertiary: score
        const coinsA = getStat(submissionA, 'coins');
        const coinsB = getStat(submissionB, 'coins');
        if (coinsB !== coinsA) return coinsB - coinsA;
        const scoreA = getStat(submissionA, 'score');
        const scoreB = getStat(submissionB, 'score');
        return scoreB - scoreA;

      case 'totalCoins':
        // Primary: coins (already compared), Secondary: score, Tertiary: distance
        const scoreA2 = getStat(submissionA, 'score');
        const scoreB2 = getStat(submissionB, 'score');
        if (scoreB2 !== scoreA2) return scoreB2 - scoreA2;
        const distA = getStat(submissionA, 'distance');
        const distB = getStat(submissionB, 'distance');
        return distB - distA;

      case 'highestScore':
        // Primary: score (already compared), Secondary: coins, Tertiary: distance
        const coinsA3 = getStat(submissionA, 'coins');
        const coinsB3 = getStat(submissionB, 'coins');
        if (coinsB3 !== coinsA3) return coinsB3 - coinsA3;
        const distA2 = getStat(submissionA, 'distance');
        const distB2 = getStat(submissionB, 'distance');
        return distB2 - distA2;

      case 'longestDistance':
        // Primary: distance (already compared), Secondary: score, Tertiary: enemiesDefeated
        const scoreA3 = getStat(submissionA, 'score');
        const scoreB3 = getStat(submissionB, 'score');
        if (scoreB3 !== scoreA3) return scoreB3 - scoreA3;
        const enemiesA = getStat(submissionA, 'enemiesDefeated');
        const enemiesB = getStat(submissionB, 'enemiesDefeated');
        return enemiesB - enemiesA;

      case 'mostBosses':
        // Primary: bossesDefeated (already compared), Secondary: score, Tertiary: enemiesDefeated
        const scoreA4 = getStat(submissionA, 'score');
        const scoreB4 = getStat(submissionB, 'score');
        if (scoreB4 !== scoreA4) return scoreB4 - scoreA4;
        const enemiesA2 = getStat(submissionA, 'enemiesDefeated');
        const enemiesB2 = getStat(submissionB, 'enemiesDefeated');
        return enemiesB2 - enemiesA2;

      case 'mostEnemies':
        // Primary: enemiesDefeated (already compared), Secondary: score, Tertiary: bossesDefeated
        const scoreA5 = getStat(submissionA, 'score');
        const scoreB5 = getStat(submissionB, 'score');
        if (scoreB5 !== scoreA5) return scoreB5 - scoreA5;
        const bossesA = getStat(submissionA, 'bossesDefeated');
        const bossesB = getStat(submissionB, 'bossesDefeated');
        return bossesB - bossesA;

      default:
        return 0;
    }
  }

  /**
   * Get tie-breaking strategy description for a category
   */
  private getTieBreakingStrategyDescription(category: Tournament['category']): string {
    switch (category) {
      case 'longestStreak':
        return 'Primary: longest_coin_streak, Secondary: total_coins, Tertiary: score';
      case 'totalCoins':
        return 'Primary: coins, Secondary: score, Tertiary: distance';
      case 'highestScore':
        return 'Primary: score, Secondary: coins, Tertiary: distance';
      case 'longestDistance':
        return 'Primary: distance, Secondary: score, Tertiary: enemies_defeated';
      case 'mostBosses':
        return 'Primary: bosses_defeated, Secondary: score, Tertiary: enemies_defeated';
      case 'mostEnemies':
        return 'Primary: enemies_defeated, Secondary: score, Tertiary: bosses_defeated';
      default:
        return 'Primary: category value, Secondary: timestamp (earliest wins)';
    }
  }

  /**
   * Create tournament via platform Channel: build (regatta-create-tournament-by-user) + sign with app cap + execute via channel.
   * Uses the application's CorridorCap and admin wallet; transaction is submitted through the channel (POST /api/channel/execute).
   * createdBy is set to playerAddress for attribution; the app pays gas and fees.
   *
   * @param config - name, category, startTime, endTime, entryFeeTickets, rewardConfig?, startingAnteUSDCents, startingAnteToken?
   * @param paymentConfig - playerAddress (used as createdBy), paymentToken (for creation fee / ante token)
   * @returns success, digest, appCreationFeeUsdCents; no transaction bytes (execution is server-side via channel)
   */
  async createTournamentViaPlatformChannel(
    config: {
      name: string;
      category: Tournament['category'];
      startTime: number;
      endTime: number;
      entryFeeTickets: number;
      rewardConfig?: RewardCostConfig | null;
      startingAnteUSDCents: number;
      startingAnteToken?: PaymentToken;
    },
    paymentConfig: {
      playerAddress: string;
      paymentToken: PaymentToken;
    }
  ): Promise<{
    success: boolean;
    digest?: string;
    tournamentObjectId?: string;
    appCreationFeeUsdCents?: number;
    error?: string;
  }> {
    const durationError = tournamentDurationError(config.startTime, config.endTime);
    if (durationError) return { success: false, error: durationError };
    const appCapId = getCorridorCapabilityObjectIdFromEnv();
    if (!appCapId?.startsWith('0x')) {
      return { success: false, error: 'Application CorridorCap not configured (CORRIDOR_CAPABILITY_OBJECT_ID_*).' };
    }
    const senderAddress = this.adminWallet.getAddress();
    try {
      // Product rule: players can pay app fees in any supported token, but tournament vault/reward
      // token is always MEWS in game-created flow.
      const anteToken: PaymentToken = 'MEWS';
      const anteUSD = config.startingAnteUSDCents / 100;
      let startingAnteAmountRaw = '0';
      if (anteUSD > 0) {
        const tokenConversion = await priceConverter.convertUSDToToken(anteUSD, anteToken);
        if (!tokenConversion.success || !tokenConversion.tokenAmount) {
          return {
            success: false,
            error: tokenConversion.error || 'Failed to convert ante USD to token amount',
          };
        }
        startingAnteAmountRaw = tokenConversion.tokenAmount;
      }

      let rewardConfigForPlatform: {
        rewardDepth: number;
        poolDepth: number;
        poolDistribution: number[];
        poolSource: number;
        itemRewards: Record<string | number, unknown>;
      };
      const hasCustomRewards = config.rewardConfig && Object.keys(config.rewardConfig.itemRewards || {}).length > 0;
      if (hasCustomRewards && config.rewardConfig) {
        const ir = config.rewardConfig.itemRewards;
        const itemRewards = ir instanceof Map ? Object.fromEntries(ir) : (ir ?? {});
        rewardConfigForPlatform = {
          rewardDepth: config.rewardConfig.rewardDepth,
          poolDepth: config.rewardConfig.poolDepth,
          poolDistribution: config.rewardConfig.poolDistribution ?? [50, 30, 20],
          poolSource: config.rewardConfig.poolSource ?? 0,
          itemRewards,
        };
      } else {
        const defaultRewardConfig = await this.getDefaultRewardConfig();
        rewardConfigForPlatform = {
          rewardDepth: defaultRewardConfig.rewardDepth,
          poolDepth: defaultRewardConfig.poolDepth,
          poolDistribution: defaultRewardConfig.poolDistribution,
          poolSource: defaultRewardConfig.poolSource,
          itemRewards: defaultRewardConfig.itemRewards ?? {},
        };
      }

      const rewardToken: PaymentToken = 'MEWS';
      const categoryNumber = this.categoryToU8(config.category);
      const opts = buildPlatformCallOptions();

      const gameConfigResult = await getGameConfigService().getConfig();
      const appCreationFeeUsdCents =
        gameConfigResult.success && gameConfigResult.config?.tournamentCreationFeeUsdCents != null
          ? gameConfigResult.config.tournamentCreationFeeUsdCents
          : PLAYER_CREATION_FEE_USD_CENTS;

      // Use CorridorCap path (by_cap) for tournament create: platform calls create_tournament_event_corridor_by_cap
      // and create_glacier_vault_by_cap. Do not send corridorAdminCapabilityObjectId here to avoid TypeMismatch
      // on arg 0 (admin-cap path still fails despite cap type matching package; by_cap works with same signer).
      const createOpParams = {
        gracePeriodMs: (await getTournamentSettings()).gracePeriodMs,
        senderAddress,
        corridorCapabilityObjectId: appCapId,
        name: config.name.trim(),
        category: categoryNumber,
        categoryLabel: config.category,
        startTime: config.startTime,
        endTime: config.endTime,
        entryFeeTickets: config.entryFeeTickets,
        ticketValueUSDCents: 100,
        startingAnteUSDCents: config.startingAnteUSDCents,
        startingAnteAmountRaw,
        rewardToken,
        rewardConfig: rewardConfigForPlatform,
        rankingConfig: this.rankingConfigForCreate(),
        rules: await this.payoutRulesForCreate(),
        submissionWritePolicy: 'replace',
        tieBreaks: this.tieBreaksForCategory(config.category),
        config: {
          category: categoryNumber,
          categoryLabel: config.category,
          entryFeeTickets: config.entryFeeTickets,
          ticketValueUSDCents: 100,
          submissionWritePolicy: 'replace',
        },
        createdBy: paymentConfig.playerAddress,
        competitionType: 'all-vs-all',
        participationMode: 'individual',
        appCreationFeeUSDCents: appCreationFeeUsdCents,
        appPaymentAddress: senderAddress,
        appCreationFeeToken: paymentConfig.paymentToken,
      };

      let buildRes = await buildBatchViaChannel(
        {
          operations: [{ operationId: 'regatta-create-tournament-by-user', params: createOpParams }],
        },
        opts
      );

      if (!buildRes.success) {
        const errMsg = buildRes.error ?? buildRes.errors?.[0] ?? '';
        if (typeof errMsg === 'string' && errMsg.includes('Fragmented wallet')) {
          const mergeBuild = await buildBatchViaChannel(
            {
              operations: [{ operationId: 'merge-sui-coins', params: { senderAddress } }],
            },
            opts
          );
          if (mergeBuild.success && mergeBuild.transactions?.[0]) {
            const mergeExec = await signAndExecuteSigned({
              keypair: this.adminWallet.getKeypair(),
              transactionBytesBase64: mergeBuild.transactions[0],
              options: opts,
            });
            if (mergeExec.success) {
              buildRes = await buildBatchViaChannel(
                {
                  operations: [{ operationId: 'regatta-create-tournament-by-user', params: createOpParams }],
                },
                opts
              );
            }
          }
        }
      }

      if (!buildRes.success) {
        return {
          success: false,
          error: buildRes.error ?? buildRes.errors?.[0] ?? 'Platform build failed',
        };
      }
      const transaction = buildRes.transactions?.[0];
      if (!transaction) {
        return {
          success: false,
          error: buildRes.errors?.[0] ?? 'No transaction returned from platform',
        };
      }

      const execRes = await signAndExecuteSigned({
        keypair: this.adminWallet.getKeypair(),
        transactionBytesBase64: transaction,
        options: opts,
      });

      if (!execRes.success) {
        return {
          success: false,
          error: execRes.error ?? 'Channel execute failed',
          appCreationFeeUsdCents,
        };
      }
      const playerEventId = createdStationEventObjectId(execRes.objectChanges);
      if (!playerEventId) {
        return {
          success: false,
          error: `Tournament transaction succeeded (${execRes.digest ?? 'no digest'}) but the event object id was not in the result.`,
          digest: execRes.digest,
          appCreationFeeUsdCents,
        };
      }
      const playerGraceMs = (await getTournamentSettings()).gracePeriodMs;
      const pool = await attachEventPoolVault({
        eventObjectId: playerEventId,
        senderAddress,
        keypair: this.adminWallet.getKeypair(),
        endTime: config.endTime,
        gracePeriodMs: playerGraceMs,
        label: `tournament-${config.name.trim().slice(0, 32)}`,
        startingAnteAmountRaw,
        vaultCoinTypeId: this.config.token?.mewsTokenTypeId?.trim(),
      });
      if (!pool.success) {
        return {
          success: false,
          tournamentObjectId: playerEventId,
          error: pool.error ?? 'Tournament was created but the prize vault could not be bound.',
          digest: execRes.digest,
          appCreationFeeUsdCents,
        };
      }
      const custody = await attachUniqueCustodyVault({
        eventObjectId: playerEventId,
        label: config.name.trim().slice(0, 64) || 'tournament-custody',
        senderAddress,
        keypair: this.adminWallet.getKeypair(),
      });
      if (!custody.success) {
        return {
          success: false,
          tournamentObjectId: playerEventId,
          error: custody.error ?? 'Tournament was created but the unique-item vault could not be bound.',
          digest: execRes.digest,
          appCreationFeeUsdCents,
        };
      }
      PlatformLogger.info('🏆 [TOURNAMENT CREATE] Tournament created via channel', {
        digest: execRes.digest,
        createdBy: paymentConfig.playerAddress,
        tournamentName: config.name,
      });
      return {
        success: true,
        digest: execRes.digest,
        tournamentObjectId: playerEventId,
        appCreationFeeUsdCents,
      };
    } catch (error) {
      PlatformLogger.error('🏆 [TOURNAMENT CREATE] Channel create error', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  /**
   * Get player's rank in tournament
   * First checks if player is a participant, then gets their leaderboard rank
   */
  async getPlayerRank(
    tournamentObjectId: string,
    playerAddress: string
  ): Promise<{ success: boolean; rank?: number | null; value?: number; totalParticipants?: number; error?: string }> {
    try {
      const { readTournamentRank, rememberTournamentBoard } = await import('@/lib/cache/tournament-board-store');
      const storedRank = readTournamentRank(tournamentObjectId, playerAddress);
      if (storedRank) {
        return { success: true, ...storedRank };
      }
      // First, verify player is a participant
      const participationCheck = await this.isPlayerParticipant(tournamentObjectId, playerAddress);
      
      if (!participationCheck.success) {
        return {
          success: false,
          error: participationCheck.error || 'Failed to check participation',
        };
      }

      if (!participationCheck.isParticipant) {
        // Player is not a participant - return null rank
        return {
          success: true,
          rank: null,
          value: 0,
          totalParticipants: 0,
        };
      }

      // Player is a participant - get their leaderboard rank
      const leaderboardResult = await this.getTournamentLeaderboard(tournamentObjectId, 1000);
      
      if (!leaderboardResult.success || !leaderboardResult.leaderboard) {
        // Player is a participant but hasn't submitted a score yet
        // Return success with null rank (they're entered but have no score)
        return {
          success: true,
          rank: null,
          value: 0,
          totalParticipants: leaderboardResult.leaderboard?.length || 0,
        };
      }

      const leaderboard = leaderboardResult.leaderboard;
      rememberTournamentBoard(
        tournamentObjectId,
        leaderboard.map((entry) => ({ playerAddress: entry.playerAddress, value: entry.value }))
      );
      const playerEntry = leaderboard.find(
        entry => this.normalizePlayerAddress(entry.playerAddress) === this.normalizePlayerAddress(playerAddress)
      );

      // Total participants from platform event (game gets data only from platform)
      const tournamentResult = await this.getTournament(tournamentObjectId);
      const totalParticipants =
        tournamentResult.success && tournamentResult.tournament?.participants != null
          ? tournamentResult.tournament.participants
          : leaderboard.length;

      return {
        success: true,
        rank: playerEntry?.rank ?? null, // null if they haven't submitted a score yet
        value: playerEntry?.value ?? 0,
        totalParticipants: totalParticipants > 0 ? totalParticipants : leaderboard.length,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }
}

// Singleton instance
let tournamentServiceInstance: TournamentService | null = null;

export function getTournamentService(): TournamentService {
  if (!tournamentServiceInstance) {
    tournamentServiceInstance = new TournamentService();
  }
  return tournamentServiceInstance;
}

