// Admin read of this player's unique tournament tickets and fungible credits.

import { NextRequest } from 'next/server';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';
import { readAppHoldings } from '@/lib/services/platform/reservoir/wallet-holdings';
import { availableTickets, readPlayerTickets } from '@/lib/services/platform/reservoir/ticket-units';
import { handleCorsPreflight } from '@/lib/cors';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(
  async (request: NextRequest) => {
    const body = await getRequestBody<{
      playerAddress?: string;
      ecosystemId?: string;
    }>(request);

    const playerAddress = body.playerAddress?.trim() ?? '';
    if (!playerAddress.startsWith('0x')) {
      throw new Error('playerAddress is required');
    }

    const options = buildPlatformCallOptions(request, body);
    const [holdings, ticketRead] = await Promise.all([
      readAppHoldings(playerAddress, options),
      readPlayerTickets(playerAddress, options),
    ]);
    if (!holdings.success) {
      throw new Error(holdings.error ?? 'Failed to read wallet holdings');
    }
    if (!ticketRead.success) {
      throw new Error(ticketRead.error ?? 'Failed to read tickets');
    }

    const tickets = availableTickets(ticketRead.tickets).map((ticket) => ({
      ticketId: ticket.unitId,
      unitId: ticket.unitId,
      valuePaidUsdCents: ticket.valuePaidUsdCents,
      purchasedAt: ticket.purchasedAt,
      metadata: ticket.metadata,
      data: ticket.data,
    }));

    return {
      success: true,
      playerAddress,
      credits: holdings.credits,
      tickets,
      totalTickets: tickets.length,
      holdingsObjectId: ticketRead.holdingsObjectId ?? holdings.holdingsObjectId,
    };
  }
);
