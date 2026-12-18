// ==========================================
// Admin API - Clear (reset) player Wake stats
// ==========================================
// Greenfield Wake writes use add for total* and max for best*. Posting zeros does not reset those keys.

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(async (request: NextRequest) => {
  const h = (request.headers.get('x-admin-wallet') || request.headers.get('X-Admin-Wallet') || '').trim();
  const adminWallet = getAdminWalletService();
  const expected = adminWallet.getAddress().toLowerCase();
  if (!h || h.toLowerCase() !== expected) {
    throw new Error('Unauthorized. X-Admin-Wallet must match the game admin.');
  }

  const body = await getRequestBody<{ address: string }>(request);
  const address = typeof body?.address === 'string' ? body.address.trim() : '';
  if (!address || !address.startsWith('0x')) {
    throw new Error('address is required and must be a valid 0x address');
  }

  return {
    success: false,
    address,
    error:
      'Absolute Wake resets are not available. total* keys add and best* keys take a max, so posting zeros does not clear a player.',
  };
});
