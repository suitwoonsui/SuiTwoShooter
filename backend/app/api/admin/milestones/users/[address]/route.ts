// ==========================================
// Admin Milestone User Data API Route
// GET: Get user milestone data (stats, claimed, eligible) from the current platform path.
// ==========================================

import { NextRequest } from 'next/server';
import { getAchievementService } from '@/lib/services/achievements/core/achievement-service';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { withApiHandler, getAddressParam } from '@/lib/api/api-handler';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';

export const GET = withApiHandler(
  async (
    request: NextRequest,
    context: { params: Promise<{ address: string }> }
  ) => {
    const address = await getAddressParam(context.params);

    if (!address) {
      throw new PlatformError(
        PlatformErrorCode.INVALID_INPUT,
        'Player address is required'
      );
    }

    const adminAddress = getAdminWalletService().getAddress();
    if (!adminAddress) {
      throw new PlatformError(
        PlatformErrorCode.UNAUTHORIZED,
        'Admin wallet not initialized'
      );
    }

    const { searchParams } = new URL(request.url);
    const clearCache = searchParams.get('clearCache') === 'true';

    PlatformLogger.info('Fetching user milestone data', { address });

    const achievementService = getAchievementService();

    if (clearCache) {
      achievementService.clearMilestoneDefinitionsCache();
      PlatformLogger.info('Milestone definitions public cache cleared for user data fetch');
    }

    const platformOptions = buildPlatformCallOptions(request, undefined);
    const result = await achievementService.getUserMilestoneData(address, platformOptions);

    if (!result.success) {
      throw new PlatformError(
        PlatformErrorCode.INTERNAL_ERROR,
        result.error || 'Failed to get user milestone data'
      );
    }

    return {
      success: true,
      stats: result.stats,
      claimed: result.claimed,
      eligible: result.eligible,
    };
  }
);
