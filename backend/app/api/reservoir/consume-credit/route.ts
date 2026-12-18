// ==========================================
// Game Pass Consume Credit API Route
// Uses Channel batch (reservoir-v2-consume-fungible). Body: playerAddress, amount? (default 1), balanceKey (required).
// For credit + items in one tx use POST /api/game-pass/start-game instead.
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { PlatformValidators } from '@/lib/services/platform/validators/platform-validators';
import {
  buildBatchViaChannel,
  platformTxClient,
  buildPlatformCallOptions,
  getAppExecutorCapObjectIdFromEnv,
  platformGamePassClient,
} from '@/lib/services/platform/client/platform-client';
import { applyKnownHoldingsChange } from '@/lib/cache/commit-player-copy';
import { getConfig } from '@/config/config';
import { resolveAppHoldingsObjectId } from '@/lib/services/platform/reservoir/wallet-holdings';
import { getReservoirExecutorWalletForCapOwner } from '@/lib/services/wallet/executor/reservoir-executor-wallet';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(
  async (request: NextRequest) => {
    const body = await getRequestBody<{
      playerAddress: string;
      amount?: number;
      balanceKey: string;
      ecosystemId?: string;
    }>(request);
    const { playerAddress, balanceKey } = body;
    const amount = typeof body.amount === 'number' && body.amount > 0 ? body.amount : 1;
    const appId = getConfig().server?.appId ?? '';

    if (!playerAddress) {
      throw new PlatformError(PlatformErrorCode.INVALID_ADDRESS, 'playerAddress is required');
    }
    if (!balanceKey || typeof balanceKey !== 'string' || balanceKey.trim() === '') {
      throw new PlatformError(PlatformErrorCode.INVALID_INPUT, 'balanceKey is required (app-defined balance type to consume)');
    }

    PlatformValidators.validateAddress(playerAddress);

    const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
    if (!appExecutorCapObjectId) {
      throw new PlatformError(
        PlatformErrorCode.CONFIG_INVALID,
        'APP_EXECUTOR_CAP_OBJECT_ID (or _TESTNET/_MAINNET) is required.'
      );
    }

    const executorWallet = await getReservoirExecutorWalletForCapOwner();
    const gameWalletAddress = executorWallet.getAddress();
    const platformOptions = buildPlatformCallOptions(request, body);
    await platformGamePassClient.getGamePassStatus(playerAddress.trim(), platformOptions);
    const unitKey = balanceKey.trim();
    const actionRef = `consume-credit:${unitKey}:${Date.now()}`;
    const holdingsObjectId = await resolveAppHoldingsObjectId(playerAddress.trim(), platformOptions);
    if (!holdingsObjectId) {
      throw new PlatformError(
        PlatformErrorCode.CONFIG_INVALID,
        'No app play wallet for this address.'
      );
    }

    const batchRes = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'reservoir-v2-consume-fungible',
            params: {
              playerAddress: playerAddress.trim(),
              unitKey,
              amount,
              actionRef,
              holdingsObjectId,
              gameWalletAddress,
              appExecutorCapObjectId,
            },
          },
        ],
      },
      platformOptions
    );

    if (!batchRes.success || !batchRes.transactions?.length) {
      const err = batchRes.errors?.[0] ?? batchRes.error ?? 'Batch build failed';
      PlatformLogger.error('Consume balance failed (channel batch)', { playerAddress, appId, error: err });
      throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, err);
    }

    const txBase64 = batchRes.transactions[0];
    const signed = await executorWallet.getKeypair().signTransaction(Buffer.from(txBase64!, 'base64'));
    const execRes = await platformTxClient.executeSigned(
      { transactionBytesBase64: txBase64!, signature: signed.signature },
      platformOptions
    );

    if (!execRes.success) {
      PlatformLogger.error('Consume balance execute failed', { playerAddress, error: execRes.error });
      throw new PlatformError(
        PlatformErrorCode.TRANSACTION_FAILED,
        execRes.error ?? 'Failed to execute consume transaction'
      );
    }

    const playerCopy = applyKnownHoldingsChange(playerAddress.trim(), { creditDelta: -amount });

    return {
      success: true,
      digest: execRes.digest,
      playerAddress: playerAddress.trim(),
      balanceKey: unitKey,
      amount,
      gamesRemaining: playerCopy.gamePass?.credits ?? playerCopy.gamePass?.gamesRemaining ?? 0,
      message: 'Balance consumed successfully.',
      playerCopy,
    };
  },
  { logRequest: true }
);
