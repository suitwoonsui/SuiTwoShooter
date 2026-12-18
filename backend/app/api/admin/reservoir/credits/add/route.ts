// ==========================================
// Game-pass proxy: Add credits (game admin only)
// Build via Channel (dry-run gas), game signs and submits.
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
  const provided = body.adminWalletAddress?.toLowerCase();
  if (!provided || provided !== expected) {
    throw new Error('Unauthorized. adminWalletAddress must match the game admin.');
  }
  const platformOptions = buildPlatformCallOptions(request, body, { adminWalletAddress: adminWallet.getAddress() });
  try {
    const result = await executeAppFungibleChange({
      playerAddress: body.playerAddress,
      unitKey: 'credits',
      amount: body.amount,
      direction: 'fund',
      actionRef: `admin-add-credits:${Date.now()}`,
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
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('not signed by the correct sender') || msg.includes('owned by account address')) {
      throw new Error(
        'Add credits failed: the AppCapability is owned by the game wallet. Set GAME_WALLET_PRIVATE_KEY in the game backend to the wallet that owns the AppCapability (0xccf281e7...).'
      );
    }
    throw err;
  }
});
