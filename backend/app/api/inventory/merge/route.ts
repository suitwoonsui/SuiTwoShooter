// ==========================================
// Inventory craft (player-signed reservoir-craft).
// Browser still calls POST /api/inventory/merge and signs the returned transaction.
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { PlatformValidators } from '@/lib/services/platform/validators/platform-validators';
import { buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';
import { buildInventoryCraftTransaction } from '@/lib/services/inventory/craft-transaction';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(async (request: NextRequest) => {
  const body = await getRequestBody<{
    playerAddress: string;
    itemType: string;
    sourceLevel: number;
    targetLevel: number;
    paymentToken: string;
    isHyperMerge?: boolean;
    recipeId?: string;
    ecosystemId?: string;
    playerPolicyDigest?: string;
  }>(request);

  const playerAddress = body.playerAddress?.trim() ?? '';
  const itemType = body.itemType?.trim() ?? '';
  const sourceLevel = Number(body.sourceLevel);
  const targetLevel = Number(body.targetLevel);
  const paymentToken = (body.paymentToken ?? '').trim().toUpperCase();
  if (!playerAddress.startsWith('0x')) {
    throw new PlatformError(PlatformErrorCode.INVALID_ADDRESS, 'playerAddress is required');
  }
  PlatformValidators.validateAddress(playerAddress);
  if (!itemType) throw new PlatformError(PlatformErrorCode.INVALID_INPUT, 'itemType is required');
  if (paymentToken !== 'SUI' && paymentToken !== 'MEWS' && paymentToken !== 'USDC') {
    throw new PlatformError(PlatformErrorCode.INVALID_INPUT, 'paymentToken must be SUI, MEWS, or USDC');
  }

  const built = await buildInventoryCraftTransaction({
    playerAddress,
    itemId: itemType,
    sourceLevel,
    targetLevel,
    isHyperMerge: body.isHyperMerge === true,
    recipeId: body.recipeId,
    paymentToken,
    playerPolicyDigest: body.playerPolicyDigest,
    options: buildPlatformCallOptions(request, body),
  });
  if (built.phase === 'create-player-policy' || built.phase === 'await-player-policy') {
    return built;
  }
  if (!built.success || !built.transaction) {
    throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, built.error ?? 'Failed to build craft transaction');
  }
  return {
    success: true,
    transaction: built.transaction,
    recipeId: built.recipeId,
    feeUsd: built.feeUsd,
    feeInToken: built.totalTokenAmount,
    paymentToken: built.paymentToken,
    badgeDiscount: built.badgeDiscount,
  };
});
