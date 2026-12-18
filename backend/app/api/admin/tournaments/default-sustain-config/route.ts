// ==========================================
// Admin default reward config
// ==========================================
// Stored in Helm as default_reward_config. Tournament create copies it onto each event as rewardConfig.

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { verifyApiKey } from '@/lib/auth';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { getTournamentService } from '@/lib/services/tournament/core/tournament-service';
import {
  codeDefaultRewardConfig,
  normalizeDefaultRewardConfig,
  readDefaultRewardConfig,
  writeDefaultRewardConfig,
} from '@/lib/services/tournament/rewards-config/default-reward-config-store';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

function assertAdmin(request: NextRequest, adminWalletAddress?: string) {
  if (verifyApiKey(request)) return;
  const expected = getAdminWalletService().getAddress().toLowerCase();
  const provided = adminWalletAddress?.toLowerCase();
  if (!provided || provided !== expected) {
    throw new PlatformError(PlatformErrorCode.UNAUTHORIZED, 'Unauthorized. Admin wallet or API key required.');
  }
}

export const GET = withApiHandler(async () => {
  const stored = await readDefaultRewardConfig();
  if (stored.source === 'helm' && stored.config) {
    PlatformLogger.info('⚙️ [DEFAULT REWARDS] Loaded default reward config from Helm');
    return { success: true, config: stored.config, source: 'helm' };
  }
  return {
    success: true,
    config: codeDefaultRewardConfig(),
    source: 'code',
    message: 'No saved default yet. Showing built-in defaults. Save to use them for new tournaments.',
  };
});

export const POST = withApiHandler(async (request: NextRequest) => {
  const body = await getRequestBody<{
    adminWalletAddress?: string;
    config?: Parameters<typeof normalizeDefaultRewardConfig>[0];
  }>(request).catch(() => ({} as { adminWalletAddress?: string; config?: Parameters<typeof normalizeDefaultRewardConfig>[0] }));

  assertAdmin(request, body.adminWalletAddress);
  if (!body.config || typeof body.config !== 'object') {
    throw new PlatformError(PlatformErrorCode.INVALID_INPUT, 'config is required.');
  }

  const written = await writeDefaultRewardConfig(normalizeDefaultRewardConfig(body.config));
  if (!written.success) {
    throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, written.error || 'Failed to save default reward config');
  }
  getTournamentService().invalidateDefaultRewardConfigCache();
  PlatformLogger.info('⚙️ [DEFAULT REWARDS] Saved default reward config to Helm', { digest: written.digest });
  return {
    success: true,
    config: written.config,
    source: 'helm',
    digest: written.digest,
    message: 'Default rewards saved. New tournaments copy this onto the event.',
  };
});
