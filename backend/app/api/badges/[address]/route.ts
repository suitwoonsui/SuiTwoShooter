// ==========================================
// Badge Query API Route
// ==========================================

import { NextRequest } from 'next/server';
import { getDiscounts } from '@/lib/services/badge/utilities/badge-utilities';
import { getGameConfigService } from '@/lib/services/config/game-config/game-config-service';
import { handleCorsPreflight } from '@/lib/cors';
import { PlatformValidators } from '@/lib/services/platform/validators/platform-validators';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { withApiHandler, getAddressParam } from '@/lib/api/api-handler';
import {
  getHasSoulboundBadge,
  buildPlatformCallOptions,
  badgeConfigToBadgeTierConfig,
  platformGameScoreClient,
} from '@/lib/services/platform/client/platform-client';
import { getBadgeService } from '@/lib/services/badge/core/badge-service';
import { isZeroSuiAddress } from '@/lib/utils/sui-address';

/**
 * GET /api/badges/[address]
 * Query player's badge information
 * 
 * Query params:
 *   ?includePendingUpgrade=1 — when player has a badge, also run upgrade eligibility (same logic as GET .../check-upgrade) in this request to avoid a second round trip.
 * 
 * Returns:
 * {
 *   success: boolean,
 *   hasBadge: boolean,
 *   badge?: {
 *     badgeId: string,
 *     tier: number,
 *     gamesPlayed: number,
 *     mintDate: number,
 *     lastUpdated: number,
 *     discounts: {
 *       store: number,
 *       gameplay: number
 *     }
 *   }
 * }
 */

// Handle CORS preflight
export async function OPTIONS(
  request: NextRequest,
  context: { params: Promise<{ address: string }> }
) {
  return handleCorsPreflight(request);
}

export const GET = withApiHandler(
  async (
    request: NextRequest,
    context: { params: Promise<{ address: string }> }
  ) => {
    // Extract and validate address parameter
    const playerAddress = await getAddressParam(context.params);
    
    PlatformLogger.debug('Badge query request', { playerAddress });

    // Validate address format using PlatformValidators
    if (!playerAddress) {
      throw new PlatformError(
        PlatformErrorCode.INVALID_ADDRESS,
        'Address parameter is required'
      );
    }
    PlatformValidators.validateAddress(playerAddress);

    if (isZeroSuiAddress(playerAddress)) {
      return { success: true, hasBadge: false };
    }

    // Shipyard: only Corridor + API key; platform derives ecosystem/app from the cap
    const platformOptions = buildPlatformCallOptions(request, undefined);
    let platformResult: Awaited<ReturnType<typeof getHasSoulboundBadge>>;
    try {
      platformResult = await getHasSoulboundBadge(playerAddress, platformOptions);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('BADGE_COLLECTION_NAME') || msg.includes('required') || msg.includes('env')) {
        PlatformLogger.warn('Badge config missing (e.g. BADGE_COLLECTION_NAME); returning hasBadge: false', { playerAddress });
        return { success: true, hasBadge: false };
      }
      throw err;
    }
    if (!platformResult.success) {
      const errMsg = platformResult.error ?? '';
      if (errMsg.includes('BADGE_COLLECTION_NAME') || errMsg.includes('required') || errMsg.includes('env') || errMsg.includes('500')) {
        PlatformLogger.warn('Badge config/platform error; returning hasBadge: false', { playerAddress, error: errMsg });
        return { success: true, hasBadge: false };
      }
      throw new PlatformError(
        PlatformErrorCode.UNKNOWN_ERROR,
        errMsg || 'Failed to check badge from platform'
      );
    }
    let hasBadge = platformResult.hasBadge ?? false;
    PlatformLogger.debug('hasBadge from platform', { hasBadge, playerAddress, badgeId: platformResult.badgeId });

    if (!hasBadge) {
      return { success: true, hasBadge: false };
    }

    const includePu =
      request.nextUrl.searchParams.get('includePendingUpgrade') === '1' ||
      request.nextUrl.searchParams.get('includePendingUpgrade') === 'true';

    const badgeService = getBadgeService();
    const platformBadgeId = (platformResult.badgeId || '').trim();
    // Parallel: game config, Sonar tier (reuse Shipyard badgeId), and Hydroscope totalGames for gamesPlayed + upgrade hint.
    // getBadge() does not populate gamesPlayed on-chain (Shipyard row uses 0); Hydroscope is the source of truth (same as GET /stats).
    const statsOptions = { ...platformOptions };
    const [gameConfigRes, chainBadge, hydroscopeStats] = await Promise.all([
      getGameConfigService().getConfig(),
      badgeService.getBadge(
        playerAddress,
        platformBadgeId
          ? {
              shipyardResult: {
                success: platformResult.success,
                hasBadge: platformResult.hasBadge === true,
                badgeId: platformBadgeId,
              },
            }
          : undefined
      ),
      platformGameScoreClient.getPlayerStats(playerAddress, statsOptions).catch((err) => {
        PlatformLogger.warn('Hydroscope stats fetch failed for badge response', {
          playerAddress,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }),
    ]);
    const badgeConfig = gameConfigRes.config?.badgeConfig;

    const hydroTotalGames =
      hydroscopeStats && hydroscopeStats.success === true && typeof hydroscopeStats.totalGames === 'number'
        ? hydroscopeStats.totalGames
        : undefined;
    const gamesPlayedForBody = hydroTotalGames ?? chainBadge?.gamesPlayed ?? 0;

    const badgeId = (platformResult.badgeId || chainBadge?.badgeId || '').trim();
    // If the chain badge row isn't available yet (indexing delay, misconfigured registry, etc),
    // we still treat the Shipyard soulbound badge as authoritative for "hasBadge".
    // Tier falls back to 0 (Standard) and timestamps default to 0.
    const resolvedTier =
      chainBadge && Number.isFinite(chainBadge.tier) ? chainBadge.tier : 0;
    let tier = resolvedTier;
    let discounts = getDiscounts(tier, badgeConfig);

    if (!includePu) {
      return {
        success: true as const,
        hasBadge: true as const,
        badge: {
          badgeId,
          tier,
          gamesPlayed: gamesPlayedForBody,
          mintDate: chainBadge?.mintDate ?? 0,
          lastUpdated: chainBadge?.lastUpdated ?? 0,
          ...(chainBadge?.name ? { name: chainBadge.name } : {}),
          discounts,
        },
      };
    }

    if (!chainBadge?.badgeId) {
      PlatformLogger.warn('Shipyard badge exists but chain badge row not resolved; returning tier=0 fallback', {
        playerAddress,
        badgeId,
        gamesPlayedForBody,
      });
    }

    const upgrade = await badgeService.checkBadgeUpgrade(playerAddress, {
      preloadedBadgeRow: { badgeId, tier },
      preloadedBadgeTierConfig: badgeConfigToBadgeTierConfig(badgeConfig),
      ...(hydroTotalGames !== undefined ? { totalGames: hydroTotalGames } : {}),
    });
    const tierForBody = upgrade.currentTier ?? tier;
    discounts = getDiscounts(tierForBody, badgeConfig);
    const base = {
      success: true as const,
      hasBadge: true as const,
      badge: {
        badgeId,
        tier: tierForBody,
        gamesPlayed: gamesPlayedForBody,
        mintDate: chainBadge?.mintDate ?? 0,
        lastUpdated: chainBadge?.lastUpdated ?? 0,
        ...(chainBadge?.name ? { name: chainBadge.name } : {}),
        discounts,
      },
    };

    return {
      ...base,
      pendingUpgrade: {
        success: upgrade.success,
        hasPendingUpgrade: upgrade.hasPendingUpgrade,
        newTier: upgrade.newTier,
        badgeId: upgrade.badgeId,
        ...(upgrade.error ? { error: upgrade.error } : {}),
      },
    };
  },
  {
    logRequest: true,
  }
);
