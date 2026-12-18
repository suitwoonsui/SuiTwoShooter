// Game admin: consume one unique tournament ticket by unit id.

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import { platformGamePassClient, buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(async (request: NextRequest) => {
  const body = await getRequestBody<{
    playerAddress: string;
    unitId?: number;
    ticketId?: number;
    adminWalletAddress?: string;
    ecosystemId?: string;
  }>(request);
  const unitId = Math.floor(Number(body.unitId ?? body.ticketId));
  if (!Number.isFinite(unitId) || unitId <= 0) {
    throw new Error('unitId (or ticketId) must be the unique ticket to remove');
  }
  const adminWallet = getAdminWalletService();
  const expected = adminWallet.getAddress().toLowerCase();
  const provided = body.adminWalletAddress?.toLowerCase();
  if (!provided || provided !== expected) {
    throw new Error('Unauthorized. adminWalletAddress must match the game admin.');
  }
  const platformOptions = buildPlatformCallOptions(request, body, { adminWalletAddress: adminWallet.getAddress() });
  const built = await platformGamePassClient.adminRemoveTicket(body.playerAddress, unitId, platformOptions);
  if (!built.success) throw new Error(built.error || 'Transaction failed');
  return { success: true, digest: built.digest, playerAddress: body.playerAddress, unitId, ticketId: unitId };
});
