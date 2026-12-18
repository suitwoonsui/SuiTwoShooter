// ==========================================
// Admin API: Clear platform distribution failure for a tournament
// Resets retryCount to 0 and sets state to SCHEDULED so the lifecycle cycle retries it.
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { getTournamentService } from '@/lib/services/tournament/core/tournament-service';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import {
  platformEventsClient,
  buildPlatformCallOptions,
} from '@/lib/services/platform/client/platform-client';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(
  async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;
    const tournamentId = parseInt(id, 10);
    if (isNaN(tournamentId)) {
      throw new Error('Invalid tournament ID');
    }

    const body = await getRequestBody<{ adminWalletAddress?: string }>(request).catch(
      (): { adminWalletAddress?: string } => ({})
    );
    const adminWalletService = getAdminWalletService();
    const expectedAdmin = adminWalletService.getAddress().toLowerCase();
    const providedAdmin = (body?.adminWalletAddress ?? '').toLowerCase();
    // Prefer connected wallet match; if omitted, allow server admin clear from admin UI.
    if (providedAdmin && providedAdmin !== expectedAdmin) {
      throw new Error('Unauthorized. adminWalletAddress must match the game admin.');
    }

    const tournamentService = getTournamentService();
    const [activeTournaments, pastTournaments] = await Promise.all([
      tournamentService.getActiveTournaments(true),
      tournamentService.getPastTournaments(1000),
    ]);
    const tournament = [...activeTournaments, ...pastTournaments].find((t: any) => t.tournamentId === tournamentId);
    if (!tournament) {
      throw new Error('Tournament not found');
    }

    const objectId = tournament.objectId ?? '';
    if (!objectId) {
      throw new Error('Tournament has no event object ID');
    }

    const retryResult = await platformEventsClient.retryDistribution(objectId, buildPlatformCallOptions());
    if (!retryResult.success) {
      throw new Error(retryResult.error ?? 'Clear failed');
    }

    const distribution = (retryResult.distribution ?? null) as {
      state?: string;
      retryCount?: number;
      lastError?: string;
      updatedAt?: number;
    } | null;

    return {
      success: true,
      tournamentId,
      eventObjectId: objectId,
      message: 'Distribution failure cleared; retry count reset to 0 and queued for the next lifecycle cycle.',
      distribution: distribution
        ? {
            state: distribution.state ?? 'SCHEDULED',
            retryCount: distribution.retryCount ?? 0,
            lastError: distribution.lastError,
            updatedAt: distribution.updatedAt,
          }
        : { state: 'SCHEDULED', retryCount: 0 },
    };
  }
);
