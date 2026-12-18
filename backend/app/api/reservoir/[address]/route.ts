// ==========================================
// Game Pass API Route - Proxy to Platform Backend
// ==========================================
// This route proxies game pass requests to the platform backend
// Frontend calls game backend, game backend calls platform backend

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getAddressParam } from '@/lib/api/api-handler';
import {
  platformGamePassClient,
  buildPlatformCallOptions,
  invalidatePlayerGamePassCacheForAddress,
} from '@/lib/services/platform/client/platform-client';

// Handle CORS preflight
export async function OPTIONS(
  request: NextRequest,
  context: { params: Promise<{ address: string }> }
) {
  return handleCorsPreflight(request);
}

/**
 * GET /api/reservoir/[address]
 * Proxy to platform backend for play credits + ticket counts (Reservoir).
 */
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000000000000000000000000000';

export const GET = withApiHandler(
  async (
    request: NextRequest,
    context: { params: Promise<{ address: string }> }
  ) => {
    const address = await getAddressParam(context.params);
    // Static sibling paths (e.g. /api/reservoir/wallet-holdings) must not land here as [address].
    if (!address?.startsWith('0x')) {
      throw new Error(
        'Invalid reservoir address. Use a Sui address (0x...), not a path segment like wallet-holdings.'
      );
    }
    // When no wallet is connected, frontend may call with zero address. Return empty status
    // without calling platform to avoid platform errors (e.g. ticket-units 500) and user-visible errors.
    if (address === ZERO_ADDRESS || address.toLowerCase() === ZERO_ADDRESS) {
      console.log('[TICKET-FLOW] game-pass route: zero address, returning empty without calling platform');
      return {
        success: true,
        credits: 0,
        tickets: 0,
        hasPass: false,
        gamesRemaining: 0,
        isActive: false,
        ticketCount: 0,
      };
    }
    const url = new URL(request.url);
    if (url.searchParams.has('_refresh')) {
      invalidatePlayerGamePassCacheForAddress(address);
    }
    console.log('[TICKET-FLOW] game-pass route: calling platform', { address: address.slice(0, 10) + '...' });
    const result = await platformGamePassClient.getGamePassStatus(address, buildPlatformCallOptions(request));
    
    if (!result.success) {
      throw new Error(result.error || 'Failed to get game pass status');
    }

    console.log('[TICKET-FLOW] game-pass route: platform result', {
      address: address.slice(0, 10) + '...',
      ticketCount: result.ticketCount ?? 0,
      gamesRemaining: result.gamesRemaining ?? 0,
      hasPass: result.hasPass ?? false,
    });
    
    const credits = result.credits ?? result.gamesRemaining ?? 0;
    const tickets = result.tickets ?? result.ticketCount ?? 0;
    return {
      success: true,
      credits,
      tickets,
      hasPass: credits > 0,
      gamesRemaining: credits,
      isActive: credits > 0,
      ticketCount: tickets,
    };
  }
);
