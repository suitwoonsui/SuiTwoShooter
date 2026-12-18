// ==========================================
// Wallet coin balance via platform Sonar (gRPC getBalance).
// Browser must not call graphql.sui.io or public JSON-RPC for coin balances.
// GET /api/wallet/token-balance?address=0x…&token=sui|mews|usdc
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { getConfig } from '@/config/config';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { platformSonarClient } from '@/lib/services/platform/client/platform-client';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

const SUI_COIN_TYPE = '0x2::sui::SUI';

function coinTypeFor(token: 'sui' | 'mews' | 'usdc'): string {
  if (token === 'sui') return SUI_COIN_TYPE;
  const cfg = getConfig().token;
  return token === 'usdc' ? cfg.usdcTokenTypeId.trim() : cfg.mewsTokenTypeId.trim();
}

function decimalsFor(token: 'sui' | 'mews' | 'usdc'): { decimals: number; digits: number } {
  if (token === 'sui') return { decimals: 9, digits: 4 };
  if (token === 'usdc') return { decimals: 6, digits: 2 };
  const mewsDecimals = getConfig().sui.network === 'testnet' ? 9 : 6;
  return { decimals: mewsDecimals, digits: 6 };
}

function formatRawCoin(rawBalance: string, decimals: number, maximumFractionDigits: number) {
  const raw = BigInt(rawBalance || 0);
  const amount = Number(raw) / 10 ** decimals;
  const safe = Number.isFinite(amount) ? amount : 0;
  return {
    amount: safe,
    formatted: safe.toLocaleString('en-US', {
      notation: 'standard',
      maximumFractionDigits,
      useGrouping: true,
    }),
  };
}

export const GET = withApiHandler(async (request: NextRequest) => {
  const url = new URL(request.url);
  const address = (url.searchParams.get('address') || '').trim();
  const token = (url.searchParams.get('token') || '').trim().toLowerCase();
  if (!address.startsWith('0x')) {
    throw new PlatformError(PlatformErrorCode.INVALID_ADDRESS, 'address is required');
  }
  if (token !== 'sui' && token !== 'mews' && token !== 'usdc') {
    throw new PlatformError(PlatformErrorCode.INVALID_INPUT, 'token must be sui, mews, or usdc');
  }

  const coinType = coinTypeFor(token);
  if (!coinType.includes('::')) {
    throw new PlatformError(PlatformErrorCode.CONFIG_MISSING, `${token.toUpperCase()} token type is not configured`);
  }

  const balance = (await platformSonarClient.getBalance({ owner: address, coinType })) as {
    totalBalance?: string;
    coinType?: string;
  };
  const rawBalance = String(balance.totalBalance ?? '0');
  const { decimals, digits } = decimalsFor(token);
  const formatted = formatRawCoin(rawBalance, decimals, digits);
  return {
    success: true,
    token,
    address,
    coinType: balance.coinType || coinType,
    balance: formatted.amount,
    formattedBalance: formatted.formatted,
    rawBalance,
    ...(token === 'sui' ? { balanceInSUI: formatted.amount } : {}),
  };
});
