// Player-signed inventory craft. Recipes live in Aquifer as reservoir_merge_recipe:<id>.
// The player signs. SUI fees are split from gas; other tokens split from a player coin.
import { getConfig } from '@/config/config';
import { getContractConfig, pickNetworked } from '@/config/contract-config';
import { getBadgeService } from '@/lib/services/badge/core/badge-service';
import { getDiscounts } from '@/lib/services/badge/utilities/badge-utilities';
import { getGameConfigService } from '@/lib/services/config/game-config/game-config-service';
import { priceConverter } from '@/lib/services/payments/converter/price-converter';
import {
  buildBatchViaChannel,
  platformSonarClient,
  type CallPlatformBackendOptions,
} from '@/lib/services/platform/client/platform-client';
import { resolvePlayerAccessPolicyForCraft } from '@/lib/services/inventory/player-access-policy';
import { resolveAppHoldingsObjectId } from '@/lib/services/platform/reservoir/wallet-holdings';
import { resolveProvisionItemType } from '@/lib/services/store/catalog/item-id';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';

const FEE_USD: Record<string, number> = {
  '1-2': 0.25,
  '2-3': 0.5,
  '1-3': 1.5,
};

export function inventoryCraftRecipeId(params: {
  itemType: number;
  sourceLevel: number;
  targetLevel: number;
  isHyperMerge: boolean;
}): string {
  const path = `${params.sourceLevel}->${params.targetLevel}`;
  return `inventory_merge:itemType=${params.itemType}:path=${path}${params.isHyperMerge ? ':hyper' : ''}`;
}

function contractObjectId(base: string): string {
  const config = getConfig();
  return pickNetworked(getContractConfig(config.sui.network), config.sui.network, base).trim();
}

function coinTypeFor(token: 'SUI' | 'MEWS' | 'USDC'): string {
  if (token === 'SUI') return '0x2::sui::SUI';
  const tokenCfg = getConfig().token;
  return token === 'USDC' ? tokenCfg.usdcTokenTypeId.trim() : tokenCfg.mewsTokenTypeId.trim();
}

async function storeDiscountPercent(playerAddress: string): Promise<number> {
  try {
    const badge = await getBadgeService().getBadge(playerAddress);
    if (!badge?.badgeId || typeof badge.tier !== 'number' || !Number.isFinite(badge.tier) || badge.tier < 0) {
      return 0;
    }
    const gameConfig = await getGameConfigService().getConfig();
    return getDiscounts(badge.tier, gameConfig.config?.badgeConfig).store || 0;
  } catch {
    return 0;
  }
}

async function findPaymentCoin(owner: string, coinType: string, minRaw: bigint): Promise<string | null> {
  const listed = (await platformSonarClient.getCoins({ owner, coinType, limit: 50 })) as {
    data?: Array<{ coinObjectId?: string; balance?: string }>;
  };
  const coins = listed?.data ?? [];
  const hit = coins.find((coin) => {
    const id = coin.coinObjectId?.trim() ?? '';
    if (!id.startsWith('0x')) return false;
    try {
      return BigInt(coin.balance ?? '0') >= minRaw;
    } catch {
      return false;
    }
  });
  return hit?.coinObjectId?.trim() ?? null;
}

export async function buildInventoryCraftTransaction(args: {
  playerAddress: string;
  itemId: string;
  sourceLevel: number;
  targetLevel: number;
  isHyperMerge: boolean;
  paymentToken: 'SUI' | 'MEWS' | 'USDC';
  recipeId?: string;
  playerPolicyDigest?: string;
  options?: CallPlatformBackendOptions;
}): Promise<{
  success: boolean;
  phase?: 'create-player-policy' | 'await-player-policy';
  message?: string;
  transaction?: string;
  recipeId?: string;
  feeUsd?: number;
  totalTokenAmount?: string;
  paymentToken?: string;
  badgeDiscount?: number;
  error?: string;
}> {
  const playerAddress = args.playerAddress.trim();
  const itemId = args.itemId.trim();
  const suppliedRecipeId = (args.recipeId ?? '').trim();
  const itemType = resolveProvisionItemType(itemId);
  if (!playerAddress.startsWith('0x')) return { success: false, error: 'playerAddress is required' };
  if (suppliedRecipeId && !/^[\w:.=>+-]+$/.test(suppliedRecipeId)) {
    return { success: false, error: 'Invalid recipe id.' };
  }
  if (!suppliedRecipeId && itemType === undefined) return { success: false, error: `Unknown item: ${itemId}` };

  const sourceLevel = args.sourceLevel;
  const targetLevel = args.targetLevel;
  const hyper = args.isHyperMerge;
  const pathOk =
    (sourceLevel === 1 && targetLevel === 2 && !hyper) ||
    (sourceLevel === 2 && targetLevel === 3 && !hyper) ||
    (sourceLevel === 1 && targetLevel === 3 && hyper);
  if (!pathOk) {
    return { success: false, error: 'Craft path must be L1→L2, L2→L3, or L1→L3 hyper craft.' };
  }

  const feeKey = hyper ? '1-3' : `${sourceLevel}-${targetLevel}`;
  const baseFeeUsd = FEE_USD[feeKey] ?? 0;
  if (baseFeeUsd <= 0) return { success: false, error: 'No craft fee for this path.' };
  const badgeDiscount = await storeDiscountPercent(playerAddress);
  const feeUsd = baseFeeUsd * (1 - badgeDiscount / 100);
  const priced = await priceConverter.convertUSDToToken(feeUsd, args.paymentToken);
  if (!priced.success || !priced.tokenAmount || BigInt(priced.tokenAmount) <= 0n) {
    return { success: false, error: priced.error ?? 'Failed to price the craft fee' };
  }

  const coinType = coinTypeFor(args.paymentToken);
  if (!coinType) return { success: false, error: `${args.paymentToken} coin type is not configured.` };
  const isSui = coinType === '0x2::sui::SUI' || coinType.endsWith('::sui::SUI');
  let coinObjectId: string | undefined;
  if (!isSui) {
    const found = await findPaymentCoin(playerAddress, coinType, BigInt(priced.tokenAmount));
    if (!found) {
      return { success: false, error: `No ${args.paymentToken} coin with enough balance for the craft fee.` };
    }
    coinObjectId = found;
  }

  const holdingsObjectId = await resolveAppHoldingsObjectId(playerAddress, args.options);
  if (!holdingsObjectId) {
    return { success: false, error: 'No app play wallet for this address.' };
  }
  const playerPolicy = await resolvePlayerAccessPolicyForCraft({
    playerAddress,
    playerPolicyDigest: args.playerPolicyDigest,
  });
  if (playerPolicy.status === 'error') return { success: false, error: playerPolicy.error };
  if (playerPolicy.status === 'pending') {
    return {
      success: true,
      phase: 'await-player-policy',
      message: 'Waiting for the player access policy to land on chain.',
    };
  }
  if (playerPolicy.status === 'create') {
    const created = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'estuary-create-player-access-policy',
            params: {
              playerAddress,
              senderAddress: playerAddress,
              ecosystemId: playerPolicy.ecosystemId,
            },
          },
        ],
      },
      args.options
    );
    if (!created.success || !created.transactions?.[0]) {
      return {
        success: false,
        error: created.errors?.[0] ?? created.error ?? 'Failed to build the player access policy transaction',
      };
    }
    return {
      success: true,
      phase: 'create-player-policy',
      transaction: created.transactions[0],
      message: 'Sign once to create this wallet’s access policy, then the merge continues.',
    };
  }
  const playerAccessPolicyObjectId = playerPolicy.playerAccessPolicyObjectId;
  const ecosystemAccessPolicyObjectId = contractObjectId('ECOSYSTEM_ACCESS_POLICY_OBJECT_ID');
  const recipeId =
    suppliedRecipeId ||
    inventoryCraftRecipeId({ itemType: itemType as number, sourceLevel, targetLevel, isHyperMerge: hyper });

  const batch = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'reservoir-craft',
          params: {
            holdingsObjectId,
            senderAddress: playerAddress,
            playerAddress,
            recipeId,
            multiplier: 1,
            actionRef: `craft:${Date.now()}`,
            playerAccessPolicyObjectId,
            ...(ecosystemAccessPolicyObjectId.startsWith('0x')
              ? { ecosystemAccessPolicyObjectId }
              : {}),
            payment: {
              adminAddress: getAdminWalletService().getAddress(),
              coinType,
              amount: priced.tokenAmount,
              ...(coinObjectId ? { coinObjectId } : {}),
            },
          },
        },
      ],
    },
    args.options
  );
  if (!batch.success || !batch.transactions?.[0]) {
    return { success: false, error: batch.errors?.[0] ?? batch.error ?? 'Failed to build craft transaction' };
  }
  return {
    success: true,
    transaction: batch.transactions[0],
    recipeId,
    feeUsd,
    totalTokenAmount: priced.tokenAmount,
    paymentToken: args.paymentToken,
    badgeDiscount,
  };
}
