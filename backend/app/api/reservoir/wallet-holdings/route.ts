// ==========================================
// GET /api/reservoir/wallet-holdings
// Proxy to platform wallet-owned PlayerHoldingsV2 list (by playerAddress).
// Must be a static route so it does not fall through to /api/reservoir/[address].
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import {
  buildPlatformCallOptions,
  callPlatformBackend,
} from '@/lib/services/platform/client/platform-client';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000000000000000000000000000';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const GET = withApiHandler(async (request: NextRequest) => {
  const url = new URL(request.url);
  const playerAddress = (
    url.searchParams.get('playerAddress') ??
    url.searchParams.get('address') ??
    ''
  ).trim();

  // Warmup / no-wallet: return empty without calling platform.
  if (
    !playerAddress ||
    playerAddress === ZERO_ADDRESS ||
    playerAddress.toLowerCase() === ZERO_ADDRESS
  ) {
    return {
      success: true,
      playerAddress: playerAddress || ZERO_ADDRESS,
      count: 0,
      walletHoldings: [],
    };
  }

  if (!playerAddress.startsWith('0x')) {
    throw new Error('playerAddress (0x...) is required');
  }

  const q = new URLSearchParams({ playerAddress });
  const limit = url.searchParams.get('limit');
  if (limit) q.set('limit', limit);

  const result = await callPlatformBackend<{
    success?: boolean;
    playerAddress?: string;
    count?: number;
    walletHoldings?: unknown[];
    error?: string;
  }>(`api/reservoir/wallet-holdings?${q.toString()}`, {
    method: 'GET',
    ...buildPlatformCallOptions(request),
  });

  if (!result?.success) {
    throw new Error(result?.error || 'Failed to list wallet holdings');
  }

  return {
    success: true,
    playerAddress: result.playerAddress ?? playerAddress,
    count: result.count ?? (result.walletHoldings?.length ?? 0),
    walletHoldings: result.walletHoldings ?? [],
  };
});
