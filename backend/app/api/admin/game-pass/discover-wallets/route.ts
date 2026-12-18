// Admin wallet discovery. App-scope PlayerHoldingsV2 owners from the platform list.
// Requires X-Admin-Wallet.

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { platformGamePassClient, buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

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
    throw new Error(result.error ?? 'Failed to discover wallets');
  }

  const wallets = (result.players ?? []).map((p) => p.address).filter(Boolean);
  return {
    success: true,
    wallets,
    count: wallets.length,
    totalCount: result.totalCount ?? wallets.length,
    truncated: result.truncated ?? false,
    nextScanCursor: result.nextScanCursor ?? null,
    source: result.source ?? 'wallet-holdings',
  };
});
