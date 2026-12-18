// Wallet-owned PlayerHoldingsV2 (app binding). Directory/DOF reservoir reads and v1 balance ops are retired.
// `credits` is this game's fungible unit key. `tickets` is the unique-unit collection key; each ticket is its own unit.

export const CREDIT_UNIT_KEY = 'credits';
export const TICKET_UNIT_KEY = 'tickets';
import {
  buildBatchViaChannel,
  callPlatformBackend,
  getAppExecutorCapObjectIdFromEnv,
  platformTxClient,
  type CallPlatformBackendOptions,
} from '@/lib/services/platform/client/platform-client';
import { getReservoirExecutorWalletForCapOwner } from '@/lib/services/wallet/executor/reservoir-executor-wallet';

export type AppHoldingsBag = {
  holdingsObjectId: string;
  scope?: string;
  revoked?: boolean;
  allowAppExecutorSpend?: boolean;
  custody?: 'player' | 'shared';
};

export type AppHoldingsRead = {
  success: boolean;
  holdingsObjectId: string | null;
  inventory: Record<string, unknown>;
  credits: number;
  tickets: number;
  error?: string;
};

function unitAmount(inventory: Record<string, unknown>, key: string): number {
  if (!inventory) return 0;
  const wanted = key.trim().toLowerCase();
  const raw =
    inventory[key] ??
    inventory[Object.keys(inventory).find((k) => k.trim().toLowerCase() === wanted) ?? ''];
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export type AppHoldingsList = {
  success: boolean;
  walletHoldings: AppHoldingsBag[];
  count?: number;
  matchCount?: number;
  truncated?: boolean;
  nextScanCursor?: string | null;
  error?: string;
};

/** App-scope bags. Omit playerAddress so the platform scans the corridor cap's ecosystem and app. */
export async function listAppWalletHoldings(
  options?: CallPlatformBackendOptions & { offset?: number; limit?: number; scanCursor?: string; scope?: string }
): Promise<AppHoldingsList> {
  const q = new URLSearchParams();
  q.set('scope', options?.scope?.trim() || 'app');
  if (options?.offset != null && Number.isFinite(options.offset)) q.set('offset', String(Math.max(0, options.offset)));
  if (options?.limit != null && Number.isFinite(options.limit)) q.set('limit', String(Math.max(1, options.limit)));
  if (options?.scanCursor?.trim()) q.set('scanCursor', options.scanCursor.trim());
  const { offset: _o, limit: _l, scanCursor: _c, scope: _s, ...rest } = options ?? {};
  const listed = await callPlatformBackend<{
    success?: boolean;
    walletHoldings?: Array<AppHoldingsBag & { player?: string; address?: string }>;
    count?: number;
    matchCount?: number;
    truncated?: boolean;
    nextScanCursor?: string | null;
    error?: string;
  }>(`api/reservoir/wallet-holdings?${q.toString()}`, { method: 'GET', ...rest });
  if (!listed?.success) {
    return { success: false, walletHoldings: [], error: listed?.error ?? 'Failed to list wallet holdings' };
  }
  return {
    success: true,
    walletHoldings: listed.walletHoldings ?? [],
    count: listed.count,
    matchCount: listed.matchCount,
    truncated: listed.truncated,
    nextScanCursor: listed.nextScanCursor,
  };
}

export async function resolveAppHoldingsBag(
  playerAddress: string,
  options?: CallPlatformBackendOptions
): Promise<AppHoldingsBag | null> {
  const q = new URLSearchParams({ playerAddress: playerAddress.trim() });
  const listed = await callPlatformBackend<{
    success?: boolean;
    walletHoldings?: AppHoldingsBag[];
    error?: string;
  }>(`api/reservoir/wallet-holdings?${q.toString()}`, { method: 'GET', ...options });
  if (!listed?.success) return null;
  const bags = (listed.walletHoldings ?? []).filter(
    (b) => b.scope === 'app' && !b.revoked && typeof b.holdingsObjectId === 'string' && b.holdingsObjectId.startsWith('0x')
  );
  return bags.find((b) => b.allowAppExecutorSpend) ?? bags[0] ?? null;
}

type HoldingsMemory = {
  bagInflight: Map<string, Promise<AppHoldingsBag | null>>;
  readInflight: Map<string, Promise<AppHoldingsRead>>;
  stored: Map<string, AppHoldingsRead>;
};

const HOLDINGS_SLOT = '__shooterAppHoldingsRead';

function holdingsMemory(): HoldingsMemory {
  const slot = globalThis as typeof globalThis & { [HOLDINGS_SLOT]?: HoldingsMemory };
  if (!slot[HOLDINGS_SLOT]) {
    slot[HOLDINGS_SLOT] = {
      bagInflight: new Map(),
      readInflight: new Map(),
      stored: new Map(),
    };
  }
  return slot[HOLDINGS_SLOT];
}

export function readStoredAppHoldings(playerAddress: string): AppHoldingsRead | null {
  return holdingsMemory().stored.get(playerAddress.trim().toLowerCase()) ?? null;
}

/** Replace the stored holdings read with values this backend already knows. */
export function storeAppHoldingsRead(playerAddress: string, value: AppHoldingsRead): void {
  holdingsMemory().stored.set(playerAddress.trim().toLowerCase(), value);
}

/** Drop the stored holdings read after a write that changed this wallet. */
export function invalidateAppHoldingsRead(playerAddress: string): void {
  const key = playerAddress.trim().toLowerCase();
  const memory = holdingsMemory();
  memory.stored.delete(key);
  memory.readInflight.delete(key);
  memory.bagInflight.delete(key);
}

export async function resolveAppHoldingsObjectId(
  playerAddress: string,
  options?: CallPlatformBackendOptions
): Promise<string | null> {
  const address = playerAddress.trim().toLowerCase();
  const memory = holdingsMemory();
  const stored = memory.stored.get(address);
  if (stored?.holdingsObjectId) return stored.holdingsObjectId;
  const existing = memory.bagInflight.get(address);
  if (existing) {
    const bag = await existing;
    return bag?.holdingsObjectId ?? null;
  }
  const load = resolveAppHoldingsBag(playerAddress, options).finally(() => {
    if (memory.bagInflight.get(address) === load) memory.bagInflight.delete(address);
  });
  memory.bagInflight.set(address, load);
  const bag = await load;
  return bag?.holdingsObjectId ?? null;
}

export async function readAppHoldings(
  playerAddress: string,
  options?: CallPlatformBackendOptions
): Promise<AppHoldingsRead> {
  const address = playerAddress.trim();
  const key = address.toLowerCase();
  const memory = holdingsMemory();
  const stored = memory.stored.get(key);
  if (stored) return stored;
  const existing = memory.readInflight.get(key);
  if (existing) return existing;
  const load = readAppHoldingsUncached(address, options)
    .then((result) => {
      if (result.success) memory.stored.set(key, result);
      return result;
    })
    .finally(() => {
      if (memory.readInflight.get(key) === load) memory.readInflight.delete(key);
    });
  memory.readInflight.set(key, load);
  return load;
}

async function readAppHoldingsUncached(
  address: string,
  options?: CallPlatformBackendOptions
): Promise<AppHoldingsRead> {
  const holdingsObjectId = await resolveAppHoldingsObjectId(address, options);
  if (!holdingsObjectId) {
    return { success: true, holdingsObjectId: null, inventory: {}, credits: 0, tickets: 0 };
  }
  const q = new URLSearchParams({
    storage: 'v2',
    scope: 'app',
    holdingsObjectId,
  });
  const res = await callPlatformBackend<{
    success?: boolean;
    inventory?: Record<string, number>;
    error?: string;
  }>(`api/reservoir/holdings/${encodeURIComponent(address)}?${q.toString()}`, { method: 'GET', ...options });
  if (!res?.success) {
    return {
      success: false,
      holdingsObjectId,
      inventory: {},
      credits: 0,
      tickets: 0,
      error: res?.error ?? 'Failed to read wallet holdings',
    };
  }
  const inventory = res.inventory ?? {};
  return {
    success: true,
    holdingsObjectId,
    inventory,
    credits: unitAmount(inventory, CREDIT_UNIT_KEY),
    tickets: unitAmount(inventory, TICKET_UNIT_KEY),
  };
}

/** Player-signed create of an app-bound bag the app executor may spend. */
export async function buildCreateAppHoldingsTransaction(
  playerAddress: string,
  options?: CallPlatformBackendOptions
): Promise<{ success: boolean; transaction?: string; error?: string }> {
  const player = playerAddress.trim();
  if (!player.startsWith('0x')) return { success: false, error: 'playerAddress is required' };
  const batch = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'reservoir-v2-create-wallet-holdings',
          params: {
            playerAddress: player,
            // Legacy alias: create Move entry sets holdings.player = sender.
            gameWalletAddress: player,
            binding: 'app',
            allowAppExecutorSpend: true,
            custody: 'shared',
          },
        },
      ],
    },
    options
  );
  if (!batch.success || !batch.transactions?.[0]) {
    return { success: false, error: batch.errors?.[0] ?? batch.error ?? 'Failed to build holdings bag' };
  }
  return { success: true, transaction: batch.transactions[0] };
}

export async function executeAppFungibleChange(args: {
  playerAddress: string;
  unitKey: string;
  amount: number;
  direction: 'fund' | 'consume';
  actionRef: string;
  options?: CallPlatformBackendOptions;
}): Promise<{ success: boolean; digest?: string; error?: string; holdingsObjectId?: string }> {
  const playerAddress = args.playerAddress.trim();
  const amount = Math.floor(Number(args.amount));
  if (!playerAddress.startsWith('0x')) return { success: false, error: 'playerAddress is required' };
  if (!Number.isFinite(amount) || amount <= 0) return { success: false, error: 'amount must be a positive integer' };
  const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
  if (!appExecutorCapObjectId.startsWith('0x')) {
    return { success: false, error: 'APP_EXECUTOR_CAP_OBJECT_ID is required for Reservoir v2 writes' };
  }
  const holdingsObjectId = await resolveAppHoldingsObjectId(playerAddress, args.options);
  if (!holdingsObjectId) {
    return {
      success: false,
      error:
        'This wallet has no app PlayerHoldingsV2 bag. The player must create one (store checkout does this) before credits or tickets can change.',
    };
  }
  const executor = await getReservoirExecutorWalletForCapOwner();
  const gameWalletAddress = executor.getAddress();
  const operationId = args.direction === 'fund' ? 'reservoir-v2-fund-fungible' : 'reservoir-v2-consume-fungible';
  const batch = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId,
          params: {
            playerAddress,
            unitKey: args.unitKey,
            amount,
            actionRef: args.actionRef,
            holdingsObjectId,
            appExecutorCapObjectId,
            gameWalletAddress,
          },
        },
      ],
    },
    args.options
  );
  if (!batch.success || !batch.transactions?.[0]) {
    return { success: false, error: batch.errors?.[0] ?? batch.error ?? 'Channel build failed', holdingsObjectId };
  }
  const tx = batch.transactions[0];
  const signed = await executor.getKeypair().signTransaction(Buffer.from(tx, 'base64'));
  const exec = await platformTxClient.executeSigned(
    { transactionBytesBase64: tx, signature: signed.signature },
    args.options
  );
  if (!exec.success) return { success: false, error: exec.error ?? 'Transaction failed', holdingsObjectId };
  return { success: true, digest: exec.digest, holdingsObjectId };
}

async function executorHoldingsContext(
  playerAddress: string,
  options?: CallPlatformBackendOptions
): Promise<
  | { ok: true; playerAddress: string; holdingsObjectId: string; appExecutorCapObjectId: string; gameWalletAddress: string; executor: Awaited<ReturnType<typeof getReservoirExecutorWalletForCapOwner>> }
  | { ok: false; error: string }
> {
  const player = playerAddress.trim();
  if (!player.startsWith('0x')) return { ok: false, error: 'playerAddress is required' };
  const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
  if (!appExecutorCapObjectId.startsWith('0x')) {
    return { ok: false, error: 'APP_EXECUTOR_CAP_OBJECT_ID is required for Reservoir v2 writes' };
  }
  const holdingsObjectId = await resolveAppHoldingsObjectId(player, options);
  if (!holdingsObjectId) {
    return {
      ok: false,
      error: 'This wallet has no app PlayerHoldingsV2 bag. The player must create one before tickets can change.',
    };
  }
  const executor = await getReservoirExecutorWalletForCapOwner();
  return {
    ok: true,
    playerAddress: player,
    holdingsObjectId,
    appExecutorCapObjectId,
    gameWalletAddress: executor.getAddress(),
    executor,
  };
}

/** Mint `quantity` unique units. The same metadata is stored on each new unit. */
export async function mintAppUniqueUnits(args: {
  playerAddress: string;
  unitKey: string;
  quantity: number;
  metadata: string;
  options?: CallPlatformBackendOptions;
}): Promise<{ success: boolean; digest?: string; error?: string; holdingsObjectId?: string }> {
  const ctx = await executorHoldingsContext(args.playerAddress, args.options);
  if (!ctx.ok) return { success: false, error: ctx.error };
  const quantity = Math.floor(args.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) return { success: false, error: 'quantity must be a positive integer' };
  const batch = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'reservoir-v2-mint-unique',
          params: {
            playerAddress: ctx.playerAddress,
            holdingsObjectId: ctx.holdingsObjectId,
            appExecutorCapObjectId: ctx.appExecutorCapObjectId,
            gameWalletAddress: ctx.gameWalletAddress,
            unitKey: args.unitKey,
            quantity,
            metadata: args.metadata,
            binding: 'app',
          },
        },
      ],
    },
    args.options
  );
  if (!batch.success || !batch.transactions?.[0]) {
    return { success: false, error: batch.errors?.[0] ?? batch.error ?? 'Channel build failed', holdingsObjectId: ctx.holdingsObjectId };
  }
  const tx = batch.transactions[0];
  const signed = await ctx.executor.getKeypair().signTransaction(Buffer.from(tx, 'base64'));
  const exec = await platformTxClient.executeSigned(
    { transactionBytesBase64: tx, signature: signed.signature },
    args.options
  );
  if (!exec.success) return { success: false, error: exec.error ?? 'Transaction failed', holdingsObjectId: ctx.holdingsObjectId };
  return { success: true, digest: exec.digest, holdingsObjectId: ctx.holdingsObjectId };
}

export async function consumeAppUniqueUnit(args: {
  playerAddress: string;
  unitKey: string;
  unitId: number;
  actionRef: string;
  options?: CallPlatformBackendOptions;
}): Promise<{ success: boolean; digest?: string; error?: string; holdingsObjectId?: string }> {
  const ctx = await executorHoldingsContext(args.playerAddress, args.options);
  if (!ctx.ok) return { success: false, error: ctx.error };
  const unitId = Math.floor(args.unitId);
  if (!Number.isFinite(unitId) || unitId <= 0) return { success: false, error: 'unitId must be a positive integer' };
  const batch = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'reservoir-v2-consume-unique',
          params: {
            playerAddress: ctx.playerAddress,
            holdingsObjectId: ctx.holdingsObjectId,
            appExecutorCapObjectId: ctx.appExecutorCapObjectId,
            gameWalletAddress: ctx.gameWalletAddress,
            unitKey: args.unitKey,
            unitId,
            actionRef: args.actionRef,
            scope: 'app',
          },
        },
      ],
    },
    args.options
  );
  if (!batch.success || !batch.transactions?.[0]) {
    return { success: false, error: batch.errors?.[0] ?? batch.error ?? 'Channel build failed', holdingsObjectId: ctx.holdingsObjectId };
  }
  const tx = batch.transactions[0];
  const signed = await ctx.executor.getKeypair().signTransaction(Buffer.from(tx, 'base64'));
  const exec = await platformTxClient.executeSigned(
    { transactionBytesBase64: tx, signature: signed.signature },
    args.options
  );
  if (!exec.success) return { success: false, error: exec.error ?? 'Transaction failed', holdingsObjectId: ctx.holdingsObjectId };
  return { success: true, digest: exec.digest, holdingsObjectId: ctx.holdingsObjectId };
}
