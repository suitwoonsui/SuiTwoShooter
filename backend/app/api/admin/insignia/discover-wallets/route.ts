// ==========================================
// Admin API - Discover Wallets with Insignia entries
// ==========================================
// Insignia status is per address. List app bag owners, then keep addresses
// whose AppInsigniaStatusRoot record exists. A missing status root is a platform config error.

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import {
  buildPlatformCallOptions,
  callPlatformBackend,
} from '@/lib/services/platform/client/platform-client';
import { listAppPlayerWallets } from '@/lib/services/platform/reservoir/list-app-player-wallets';

type InsigniaStatus = {
  active?: boolean;
  tierKey?: string;
  version?: number;
  updatedAtMs?: number;
};

function hasInsigniaRecord(status: InsigniaStatus | undefined): boolean {
  if (!status) return false;
  if (status.active) return true;
  if ((status.version ?? 0) > 0) return true;
  if ((status.updatedAtMs ?? 0) > 0) return true;
  return Boolean(status.tierKey && status.tierKey.trim());
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const GET = withApiHandler(async (request: NextRequest) => {
  const headerAdmin = (request.headers.get('x-admin-wallet') || request.headers.get('X-Admin-Wallet') || '').trim();
  const expected = getAdminWalletService().getAddress().toLowerCase();
  if (!headerAdmin || headerAdmin.toLowerCase() !== expected) {
    throw new Error('Unauthorized. X-Admin-Wallet must match the game admin.');
  }

  const options = buildPlatformCallOptions(request);
  const config = await callPlatformBackend<{
    success?: boolean;
    v2Ready?: boolean;
    message?: string;
    error?: string;
  }>('api/insignia/v2/config-status', { method: 'GET', ...options });

  if (!config?.success || !config.v2Ready) {
    throw new PlatformError(
      PlatformErrorCode.CONFIG_MISSING,
      config?.message || config?.error || 'Insignia v2 is not configured on the platform.'
    );
  }

  const players = await listAppPlayerWallets(options);
  const wallets: string[] = [];
  const chunkSize = 8;
  for (let i = 0; i < players.length; i += chunkSize) {
    const chunk = players.slice(i, i + chunkSize);
    const reads = await Promise.all(
      chunk.map(async (address) => {
        const res = await callPlatformBackend<{
          success?: boolean;
          status?: InsigniaStatus;
        }>(`api/insignia/${encodeURIComponent(address)}?storage=v2&scope=app`, {
          method: 'GET',
          ...options,
        });
        return { address, res };
      })
    );
    for (const { address, res } of reads) {
      if (res?.success && hasInsigniaRecord(res.status)) wallets.push(address);
    }
  }

  return {
    success: true,
    wallets,
    count: wallets.length,
    message: `Discovered ${wallets.length} wallet(s) with Insignia status.`,
  };
});
