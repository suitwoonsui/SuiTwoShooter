// ==========================================
// Store purchase execute — player signature + AppExecutorCap owner co-sign.
// ==========================================

import { NextRequest } from 'next/server';
import { SuiClient } from '@mysten/sui/client';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { getConfig } from '@/config/config';
import { getReservoirExecutorWalletForCapOwner } from '@/lib/services/wallet/executor/reservoir-executor-wallet';
import { coSignAndExecute } from '@/lib/services/wallet/executor/dual-sign-and-execute';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(async (request: NextRequest) => {
  const body = await getRequestBody<{
    transaction: string;
    playerSignature: string;
    playerAddress?: string;
  }>(request);

  const transaction = typeof body.transaction === 'string' ? body.transaction.trim() : '';
  const playerSignature = typeof body.playerSignature === 'string' ? body.playerSignature.trim() : '';
  if (!transaction || !playerSignature) {
    throw new PlatformError(PlatformErrorCode.INVALID_INPUT, 'transaction and playerSignature are required');
  }

  const executorWallet = await getReservoirExecutorWalletForCapOwner();
  const executorAddress = executorWallet.getAddress();
  const playerAddress = typeof body.playerAddress === 'string' ? body.playerAddress.trim() : '';

  if (playerAddress.startsWith('0x') && playerAddress.toLowerCase() === executorAddress.toLowerCase()) {
    throw new PlatformError(
      PlatformErrorCode.INVALID_INPUT,
      'playerAddress matches executor; sign and execute in the wallet directly.'
    );
  }

  const config = getConfig();
  const rpcUrl = config.sui?.rpcUrl || process.env.SUI_TESTNET_RPC_URL || 'https://fullnode.testnet.sui.io:443';
  const client = new SuiClient({ url: rpcUrl });

  PlatformLogger.info('Store purchase co-sign execute', {
    executorAddressPrefix: executorAddress.slice(0, 12),
    playerAddressPrefix: playerAddress ? playerAddress.slice(0, 12) : null,
  });

  const result = await coSignAndExecute({
    client,
    transactionBytesBase64: transaction,
    playerSignature,
    additionalSigners: [executorWallet.getKeypair()],
  });

  if (!result.success) {
    throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, result.error);
  }

  return {
    success: true,
    digest: result.digest,
  };
});
