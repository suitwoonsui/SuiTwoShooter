// ==========================================
// Start Game — consume 1 credit + optional items in one atomic tx via Channel batch.
// POST /api/reservoir/start-game
// Body: playerAddress, items? [{ itemId, level, quantity }]. Uses reservoir-v2-consume-fungible-batch.
// The app wallet signs. The bag is player-owned, so this succeeds only when the platform
// lets AppExecutorCap spend that bag without a player signature.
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
import { getReservoirExecutorWalletForCapOwner } from '@/lib/services/wallet/executor/reservoir-executor-wallet';
import { CREDIT_UNIT_KEY, resolveAppHoldingsObjectId } from '@/lib/services/platform/reservoir/wallet-holdings';
import { holdingsUnitKey } from '@/lib/services/store/catalog/item-id';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(
  async (request: NextRequest) => {
    const body = await getRequestBody<{
      playerAddress: string;
      items?: Array<{ itemId: string; level: number; quantity: number }>;
      ecosystemId?: string;
    }>(request);
    const { playerAddress, items = [] } = body;

    if (!playerAddress?.trim()) {
      throw new PlatformError(PlatformErrorCode.INVALID_ADDRESS, 'playerAddress is required');
    }
    PlatformValidators.validateAddress(playerAddress.trim());

    const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
    if (!appExecutorCapObjectId) {
      throw new PlatformError(
        PlatformErrorCode.CONFIG_INVALID,
        'APP_EXECUTOR_CAP_OBJECT_ID (or _TESTNET/_MAINNET) is required for start-game.'
      );
    }

    const platformOptions = buildPlatformCallOptions(request, body);
    await platformGamePassClient.getGamePassStatus(playerAddress.trim(), platformOptions);
    const executorWallet = await getReservoirExecutorWalletForCapOwner();
    const gameWalletAddress = executorWallet.getAddress();

    const holdingsObjectId = await resolveAppHoldingsObjectId(playerAddress.trim(), platformOptions);
    if (!holdingsObjectId) {
      throw new PlatformError(
        PlatformErrorCode.CONFIG_INVALID,
        'No app play wallet for this address. Buy credits once so the wallet bag is created, then start again.'
      );
    }

    const nonce = `${Date.now()}`;
    const lines = [
      { unitKey: CREDIT_UNIT_KEY, amount: 1, actionRef: `start-game:credit:${nonce}` },
      ...items
        .filter((item) => item?.itemId && Number(item.quantity) > 0)
        .map((item, index) => {
          const unitKey = holdingsUnitKey(item.itemId, item.level);
          return {
            unitKey,
            amount: item.quantity,
            actionRef: `start-game:${unitKey}:${nonce}:${index}`,
          };
        }),
    ];

    const batchRes = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'reservoir-v2-consume-fungible-batch',
            params: {
              playerAddress: playerAddress.trim(),
              lines,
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
      PlatformLogger.error('Start game: channel batch failed', { playerAddress, error: err });
      throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, err);
    }

    const txBase64 = batchRes.transactions[0];
    const signed = await executorWallet.getKeypair().signTransaction(Buffer.from(txBase64!, 'base64'));
    const execRes = await platformTxClient.executeSigned(
      { transactionBytesBase64: txBase64!, signature: signed.signature },
      platformOptions
    );

    if (!execRes.success) {
      PlatformLogger.error('Start game: execute failed', { playerAddress, error: execRes.error });
      throw new PlatformError(
        PlatformErrorCode.TRANSACTION_FAILED,
        execRes.error ?? 'Failed to execute start-game transaction'
      );
    }

    PlatformLogger.info('Start game: credit and items consumed via reservoir v2 batch', {
      playerAddress,
      digest: execRes.digest,
      itemCount: lines.length - 1,
    });

    const playerCopy = applyKnownHoldingsChange(playerAddress.trim(), {
      creditDelta: -1,
      items: items.map((item) => ({ itemId: item.itemId, level: item.level, quantity: item.quantity })),
    });

    return {
      success: true,
      digest: execRes.digest,
      playerAddress: playerAddress.trim(),
      message: 'Credit and items consumed. Game started.',
      playerCopy,
    };
  },
  { logRequest: true }
);
