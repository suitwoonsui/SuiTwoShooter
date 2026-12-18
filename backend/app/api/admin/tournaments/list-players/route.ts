// ==========================================
// Admin API - List Players with Tournament Tickets (proxies to platform API)
// ==========================================

import { NextRequest } from 'next/server';
import { withApiHandler } from '@/lib/api/api-handler';
import { platformGamePassClient } from '@/lib/services/platform/client/platform-client';

export const GET = withApiHandler(
  async (request: NextRequest) => {
    const result = await platformGamePassClient.listPlayers();

    if (!result.success) {
      return {
        success: true,
        players: [],
        totalPlayers: 0,
        truncated: false,
        error: result.error || 'Failed to list players from platform',
      };
    }

    const players = (result.players || []).map((p) => ({
      address: p.address,
      isActive: p.isActive ?? false,
      holdingsObjectIds: p.holdingsObjectIds ?? [],
      ticketCount: p.ticketCount,
      gamesRemaining: p.gamesRemaining,
    }));

    return {
      success: true,
      players,
      totalPlayers: players.length,
      truncated: result.truncated ?? false,
      nextScanCursor: result.nextScanCursor ?? null,
      source: result.source ?? 'wallet-holdings',
    };
  }
);
