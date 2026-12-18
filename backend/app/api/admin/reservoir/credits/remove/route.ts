// ==========================================
// Game-pass proxy: Remove credits (game admin only)
// Build via Channel when corridor cap set; else platform returns unsigned tx; game signs and submits.
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { platformGamePassClient, buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';
import { executeAppFungibleChange } from '@/lib/services/platform/reservoir/wallet-holdings';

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
  const result = await executeAppFungibleChange({
    playerAddress: body.playerAddress,
    unitKey: 'credits',
    amount: body.amount,
    direction: 'consume',
    actionRef: `admin-remove-credits:${Date.now()}`,
    options: platformOptions,
  });
  if (!result.success) throw new Error(result.error || 'Transaction failed');
  let gamesRemaining = 0;
  try {
    const status = await platformGamePassClient.getGamePassStatus(body.playerAddress, platformOptions);
    if (status.success && typeof status.gamesRemaining === 'number') gamesRemaining = status.gamesRemaining;
  } catch {
    /* non-fatal */
  }
  return { success: true, digest: result.digest, gamesRemaining };
});
