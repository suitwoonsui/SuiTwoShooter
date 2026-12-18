// ==========================================
// Game-pass proxy: Set credits (game admin only)
// Build via Channel when corridor cap set; else platform returns unsigned tx; game signs and submits.
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { platformGamePassClient, buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';
import { executeAppFungibleChange, readAppHoldings } from '@/lib/services/platform/reservoir/wallet-holdings';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(async (request: NextRequest) => {
  const body = await getRequestBody<{ playerAddress: string; amount: number; adminWalletAddress?: string; ecosystemId?: string }>(request);
  const adminWallet = getAdminWalletService();
  const expected = adminWallet.getAddress().toLowerCase();
  const provided = (body.adminWalletAddress && body.adminWalletAddress.toLowerCase()) || expected;
  if (provided !== expected) {
    throw new Error('Unauthorized. adminWalletAddress must match the game admin.');
  }
  const platformOptions = buildPlatformCallOptions(request, body, { adminWalletAddress: adminWallet.getAddress() });
  const current = await readAppHoldings(body.playerAddress, platformOptions);
  if (!current.success) throw new Error(current.error || 'Failed to read credits');
  const target = Math.floor(Number(body.amount));
  const delta = target - current.credits;
  let digest: string | undefined;
  if (delta !== 0) {
    const result = await executeAppFungibleChange({
      playerAddress: body.playerAddress,
      unitKey: 'credits',
      amount: Math.abs(delta),
      direction: delta > 0 ? 'fund' : 'consume',
      actionRef: `admin-set-credits:${Date.now()}`,
      options: platformOptions,
    });
    if (!result.success) throw new Error(result.error || 'Transaction failed');
    digest = result.digest;
  }
  let gamesRemaining = body.amount;
  try {
    const status = await platformGamePassClient.getGamePassStatus(body.playerAddress, platformOptions);
    if (status.success && typeof status.gamesRemaining === 'number') gamesRemaining = status.gamesRemaining;
  } catch {
    /* non-fatal */
  }
  return { success: true, digest, gamesRemaining };
});
