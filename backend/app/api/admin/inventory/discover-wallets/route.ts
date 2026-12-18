// ==========================================
// Inventory discover-wallets proxy: forwards to platform backend
// Same pattern as game-pass: game backend verifies admin wallet, then calls platform.
// Uses platform config (PREMIUM_STORE_OBJECT_ID_* in Aqueduct Platform/backend/.env).
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { callPlatformBackend, buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';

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
  const offset = searchParams.get('offset');
  const limit = searchParams.get('limit');
  const path =
    `api/admin/inventory/discover-wallets` +
    (offset != null || limit != null
      ? `?${new URLSearchParams({
          ...(offset != null ? { offset } : {}),
          ...(limit != null ? { limit } : {}),
        }).toString()}`
      : '');
  return callPlatformBackend<{ success: boolean; wallets?: string[]; count?: number }>(path, {
    method: 'GET',
    ...buildPlatformCallOptions(request),
  });
});
