// ==========================================
// Inventory admin proxy: Add items (game admin only)
// Same pattern as game-pass admin: verifies game admin, then calls platform with API key.
// Multi-ecosystem: X-Ecosystem-Id, ?ecosystemId=, body.ecosystemId (default suitwo).
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';
import { executeAppFungibleChange } from '@/lib/services/platform/reservoir/wallet-holdings';
import { holdingsUnitKey } from '@/lib/services/store/catalog/item-id';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

/**
 * POST /api/admin/inventory/add-items
 * Proxy to platform backend. Verifies admin wallet, passes ecosystemId for multi-ecosystem support.
 */
export const POST = withApiHandler(async (request: NextRequest) => {
  const body = await getRequestBody<{
    playerAddress: string;
    items: Array<{ itemId: string; level: number; quantity: number }>;
    adminWalletAddress?: string;
    ecosystemId?: string;
  }>(request);

  const adminWallet = getAdminWalletService();
  const expected = adminWallet.getAddress().toLowerCase();
  const provided = body.adminWalletAddress?.toLowerCase();
  if (!provided || provided !== expected) {
    throw new Error('Unauthorized. adminWalletAddress must match the game admin.');
  }

  const platformOptions = buildPlatformCallOptions(request, body, { adminWalletAddress: adminWallet.getAddress() });
  let digest: string | undefined;
  for (const [index, item] of body.items.entries()) {
    const itemId = typeof item.itemId === 'string' ? item.itemId.trim() : '';
    if (!itemId || !Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new Error('Each item needs an itemId and a positive quantity.');
    }
    const result = await executeAppFungibleChange({
      playerAddress: body.playerAddress,
      unitKey: holdingsUnitKey(itemId, item.level),
      amount: item.quantity,
      direction: 'fund',
      actionRef: `admin-add-item:${itemId}:l${item.level}:${Date.now()}:${index}`,
      options: platformOptions,
    });
    if (!result.success) throw new Error(result.error || 'Failed to add items');
    digest = result.digest;
  }

  return {
    success: true,
    digest,
    playerAddress: body.playerAddress,
    items: body.items,
  };
});
