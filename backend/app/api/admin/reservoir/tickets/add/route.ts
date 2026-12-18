// Game admin: mint unique tournament tickets. Each unit stores its own metadata.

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
    quantity: number;
    valuePerTicketUsdCents?: number;
    adminWalletAddress?: string;
    ecosystemId?: string;
  }>(request);
  const adminWallet = getAdminWalletService();
  const expected = adminWallet.getAddress().toLowerCase();
  const provided = body.adminWalletAddress?.toLowerCase();
  if (!provided || provided !== expected) {
    throw new Error('Unauthorized. adminWalletAddress must match the game admin.');
  }
  const platformOptions = buildPlatformCallOptions(request, body, { adminWalletAddress: adminWallet.getAddress() });
  const execResult = await platformGamePassClient.adminAddTickets(
    body.playerAddress,
    body.quantity,
    body.valuePerTicketUsdCents,
    platformOptions
  );
  if (!execResult.success) throw new Error(execResult.error || 'Transaction failed');
  let ticketCountAfter: number | undefined;
  try {
    const status = await platformGamePassClient.getGamePassStatus(body.playerAddress, platformOptions);
    if (status.success && status.ticketCount != null) ticketCountAfter = status.ticketCount;
  } catch {
    /* non-fatal */
  }
  return {
    success: true,
    digest: execResult.digest,
    playerAddress: body.playerAddress,
    quantity: body.quantity,
    valuePerTicketUsdCents: body.valuePerTicketUsdCents ?? 0,
    ticketCountAfter,
  };
});
