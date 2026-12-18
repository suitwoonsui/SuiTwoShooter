// Admin player list. Wallet bags from the platform corridor-scoped list.
// Requires X-Admin-Wallet.

import { NextRequest } from 'next/server';
import { withApiHandler } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { platformGamePassClient, buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';

export const GET = withApiHandler(async (request: NextRequest) => {
  const h = request.headers.get('x-admin-wallet') || request.headers.get('X-Admin-Wallet') || '';
  const expected = getAdminWalletService().getAddress().toLowerCase();
  if (!h || h.toLowerCase() !== expected) {
    throw new Error('Unauthorized. X-Admin-Wallet must match the game admin.');
  }

  const { searchParams } = new URL(request.url);
  const offset = Math.max(0, parseInt(searchParams.get('offset') ?? '0', 10) || 0);
  const limit = Math.min(500, Math.max(1, parseInt(searchParams.get('limit') ?? '80', 10) || 80));
  const scanCursor = searchParams.get('scanCursor')?.trim() || undefined;
  const result = await platformGamePassClient.listPlayers({
    ...buildPlatformCallOptions(request),
    offset,
    limit,
    scanCursor,
  });

  if (!result.success) {
    return {
      success: true,
      players: [],
      totalCount: 0,
      truncated: false,
      error: result.error,
    };
  }

  return {
    success: true,
    players: (result.players ?? []).map((p) => ({
      address: p.address,
      isActive: p.isActive ?? false,
      holdingsObjectIds: p.holdingsObjectIds ?? [],
    })),
    totalCount: result.totalCount ?? result.players?.length ?? 0,
    truncated: result.truncated ?? false,
    nextScanCursor: result.nextScanCursor ?? null,
    source: result.source ?? 'wallet-holdings',
    message: result.message,
  };
});
