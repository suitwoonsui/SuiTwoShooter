// Admin API - consume one unique tournament ticket by unit id.

import { NextRequest } from 'next/server';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { platformGamePassClient, buildPlatformCallOptions } from '@/lib/services/platform/client/platform-client';

export const POST = withApiHandler(
  async (request: NextRequest) => {
    const body = await getRequestBody<{
      playerAddress: string;
      unitId?: number;
      ticketId?: number;
      ecosystemId?: string;
    }>(request);

    const { playerAddress } = body;
    const unitId = Math.floor(Number(body.unitId ?? body.ticketId));

    if (!playerAddress || typeof playerAddress !== 'string') {
      throw new Error('Player address is required');
    }

    if (!Number.isFinite(unitId) || unitId <= 0) {
      throw new Error('unitId (or ticketId) must be the unique ticket to remove');
    }

    const result = await platformGamePassClient.adminRemoveTicket(
      playerAddress,
      unitId,
      buildPlatformCallOptions(request, body)
    );

    if (!result.success) {
      throw new Error(result.error || 'Failed to remove ticket');
    }

    return {
      success: true,
      digest: result.digest,
      playerAddress,
      unitId,
      ticketId: unitId,
    };
  }
);
