// ==========================================
// Admin default reward config — initialize
// Writes the built-in defaults to Helm. Tournament create copies them onto each event.
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { verifyApiKey } from '@/lib/auth';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { getTournamentService } from '@/lib/services/tournament/core/tournament-service';
import {
  codeDefaultRewardConfig,
  writeDefaultRewardConfig,
} from '@/lib/services/tournament/rewards-config/default-reward-config-store';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(async (request: NextRequest) => {
  const hasApiKey = verifyApiKey(request);
  const body = await getRequestBody<{ adminWalletAddress?: string }>(request).catch(
    () => ({} as { adminWalletAddress?: string })
  );

  if (!hasApiKey) {
    const expected = getAdminWalletService().getAddress().toLowerCase();
    const provided = body.adminWalletAddress?.toLowerCase();
    if (!provided || provided !== expected) {
      throw new PlatformError(PlatformErrorCode.UNAUTHORIZED, 'Unauthorized. Admin wallet or API key required.');
    }
  }

  const written = await writeDefaultRewardConfig(codeDefaultRewardConfig());
  if (!written.success) {
    throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, written.error || 'Failed to initialize default reward config');
  }
  getTournamentService().invalidateDefaultRewardConfigCache();
  return {
    success: true,
    config: written.config,
    source: 'helm',
    digest: written.digest,
    message: 'Built-in default rewards saved. New tournaments copy this onto the event.',
  };
});
