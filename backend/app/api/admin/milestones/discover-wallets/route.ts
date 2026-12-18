// ==========================================
// Admin API - Discover Wallets with Milestone Claims
// ==========================================
// Discover wallets that have Sustain milestone receipts. Anchor claims are not the claim record.

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { platformMilestonesClient, buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { listAppPlayerWallets } from '@/lib/services/platform/reservoir/list-app-player-wallets';
import { listLeaderboardPlayerAddresses } from '@/lib/cache/leaderboard-kv-store';
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const GET = withApiHandler(
  async (request: NextRequest) => {
    PlatformLogger.info('Received GET request to /api/admin/milestones/discover-wallets');

    const serverAdminAddress = getAdminWalletService().getAddress();
    if (!serverAdminAddress?.startsWith('0x')) {
      throw new PlatformError(PlatformErrorCode.UNAUTHORIZED, 'Admin wallet not initialized');
    }

    const headerAdmin = (request.headers.get('x-admin-wallet') || request.headers.get('X-Admin-Wallet') || '').trim();
    if (!headerAdmin || headerAdmin.toLowerCase() !== serverAdminAddress.toLowerCase()) {
      throw new PlatformError(PlatformErrorCode.UNAUTHORIZED, 'Unauthorized. X-Admin-Wallet must match the game admin.');
    }
    const platformOptions = buildPlatformCallOptions(request);
    const playerWallets = await listAppPlayerWallets(platformOptions);
    const runWallets = await listLeaderboardPlayerAddresses();
    const candidates = Array.from(
      new Set(
        [...playerWallets, ...runWallets]
          .map((x) => x.trim().toLowerCase())
          .filter((x) => x.startsWith('0x'))
      )
    );

    const wallets: string[] = [];
    let readFailures = 0;
    const chunkSize = 4;
    for (let i = 0; i < candidates.length; i += chunkSize) {
      const chunk = candidates.slice(i, i + chunkSize);
      const reads = await Promise.all(
        chunk.map(async (address) => ({
          address,
          claimed: await platformMilestonesClient.getClaimed(address, platformOptions),
        }))
      );
      for (const { address, claimed } of reads) {
        if (!claimed.success) {
          readFailures += 1;
          PlatformLogger.warn('Milestones discover-wallets: Sustain claim read failed', {
            address: address.slice(0, 10) + '...',
            error: claimed.error,
          });
          continue;
        }
        if ((claimed.claimedIds ?? []).length > 0) wallets.push(address);
      }
    }

    if (wallets.length === 0 && readFailures > 0 && readFailures === candidates.length) {
      return {
        success: false,
        wallets: [],
        count: 0,
        error: 'Failed to read Sustain milestone receipts.',
      };
    }

    return {
      success: true,
      wallets,
      count: wallets.length,
      message: `Discovered ${wallets.length} wallet(s) with Sustain milestone receipts.`,
    };
  }
);
