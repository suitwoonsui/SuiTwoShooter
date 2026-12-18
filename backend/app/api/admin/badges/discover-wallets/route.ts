// ==========================================
// Admin API - Discover Wallets with Badges or Insignia
// ==========================================
// The platform checks one address at a time. This lists app bag owners plus
// the game admin, and keeps an address that holds a soulbound badge or an
// Insignia status. Those two records can exist apart from each other.

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import {
  buildPlatformCallOptions,
  callPlatformBackend,
  getHasSoulboundBadge,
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
  PlatformLogger.info('Received GET request to /api/admin/badges/discover-wallets');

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
  const admin = expected;
  const candidates = players.includes(admin) ? players : [...players, admin];
  const wallets: string[] = [];
  let firstError = '';

  const chunkSize = 8;
  for (let i = 0; i < candidates.length; i += chunkSize) {
    const chunk = candidates.slice(i, i + chunkSize);
    const checks = await Promise.all(
      chunk.map(async (address) => {
        const [badge, insignia] = await Promise.all([
          getHasSoulboundBadge(address, options),
          callPlatformBackend<{ success?: boolean; status?: InsigniaStatus; error?: string }>(
            `api/insignia/${encodeURIComponent(address)}?storage=v2&scope=app`,
            { method: 'GET', ...options }
          ),
        ]);
        return { address, badge, insignia };
      })
    );
    for (const { address, badge, insignia } of checks) {
      if (!badge.success && !insignia?.success) {
        if (!firstError) firstError = badge.error || insignia?.error || 'Badge and Insignia checks failed';
        continue;
      }
      if (badge.hasBadge || hasInsigniaRecord(insignia?.status)) wallets.push(address);
    }
  }

  if (wallets.length === 0 && firstError && candidates.length > 0) {
    return {
      success: false,
      wallets: [],
      count: 0,
      error: firstError,
    };
  }

  return {
    success: true,
    wallets,
    count: wallets.length,
    message: `Discovered ${wallets.length} wallet(s) with a badge or Insignia status.`,
  };
});
