// ==========================================
// Inventory Consume API Route
// Consumes items from player reservoir holdings. The app wallet signs.
// Build via Channel batch (reservoir-v2-consume-fungible-batch), sign and submit via Channel.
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
} from '@/lib/services/platform/client/platform-client';
import { getConfig } from '@/config/config';
import { getReservoirExecutorWalletForCapOwner } from '@/lib/services/wallet/executor/reservoir-executor-wallet';
import { readAppHoldings, resolveAppHoldingsObjectId } from '@/lib/services/platform/reservoir/wallet-holdings';
import { applyKnownHoldingsChange } from '@/lib/cache/commit-player-copy';
import { holdingsUnitKey } from '@/lib/services/store/catalog/item-id';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(
  async (request: NextRequest) => {
    PlatformLogger.info('Received POST request to /api/inventory/consume');

    const body = await getRequestBody<{
      playerAddress: string;
      items: Array<{ itemId: string; level: number; quantity: number }>;
      ecosystemId?: string;
    }>(request);
    PlatformLogger.debug('Request body', { body });

    const { playerAddress, items } = body;

    if (!playerAddress) {
      throw new PlatformError(
        PlatformErrorCode.INVALID_ADDRESS,
        'playerAddress is required'
      );
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new PlatformError(
        PlatformErrorCode.INVALID_ADDRESS,
        'items array is required and must not be empty'
      );
    }

    PlatformValidators.validateAddress(playerAddress);

    const config = getConfig();
    const appId = config.server.appId;

    for (const item of items) {
      if (!item.itemId || typeof item.itemId !== 'string') {
        throw new PlatformError(PlatformErrorCode.INVALID_ADDRESS, 'Each item must have a valid itemId');
      }
      if (typeof item.level !== 'number' || item.level < 1 || item.level > 3) {
        throw new PlatformError(PlatformErrorCode.INVALID_ADDRESS, 'Each item must have level 1-3');
      }
      if (typeof item.quantity !== 'number' || item.quantity < 1) {
        throw new PlatformError(PlatformErrorCode.INVALID_ADDRESS, 'Each item must have quantity >= 1');
      }
    }

    const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
    if (!appExecutorCapObjectId) {
      throw new PlatformError(
        PlatformErrorCode.CONFIG_INVALID,
        'APP_EXECUTOR_CAP_OBJECT_ID (or _TESTNET/_MAINNET) is required for inventory consume.'
      );
    }

    const executorWallet = await getReservoirExecutorWalletForCapOwner();
    const gameWalletAddress = executorWallet.getAddress();
    const platformOptions = buildPlatformCallOptions(request, body);
    await readAppHoldings(playerAddress, platformOptions);

    const holdingsObjectId = await resolveAppHoldingsObjectId(playerAddress, platformOptions);
    if (!holdingsObjectId) {
      throw new PlatformError(PlatformErrorCode.CONFIG_INVALID, 'No app play wallet for this address.');
    }

    const nonce = `${Date.now()}`;
    const lines = items.map((item, index) => {
      const unitKey = holdingsUnitKey(item.itemId, item.level);
      return {
        unitKey,
        amount: item.quantity,
        actionRef: `inventory-consume:${unitKey}:${nonce}:${index}`,
      };
    });

    PlatformLogger.info('Consuming items via Channel batch (reservoir-v2-consume-fungible-batch)', {
      playerAddress,
      itemCount: lines.length,
    });

    const batchRes = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'reservoir-v2-consume-fungible-batch',
            params: {
              playerAddress,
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
      const err = batchRes.errors?.join('; ') || batchRes.error || 'Failed to build consume transaction';
      throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, err);
    }

    const txBase64 = batchRes.transactions[0];
    const signed = await executorWallet.getKeypair().signTransaction(Buffer.from(txBase64, 'base64'));
    const execRes = await platformTxClient.executeSigned(
      { transactionBytesBase64: txBase64, signature: signed.signature },
      platformOptions
    );

    if (!execRes.success) {
      throw new PlatformError(
        PlatformErrorCode.TRANSACTION_FAILED,
        execRes.error || 'Failed to consume items'
      );
    }

    PlatformLogger.info('Items consumed successfully', {
      playerAddress,
      appId,
      digest: execRes.digest,
      itemCount: items.length,
    });

    const playerCopy = applyKnownHoldingsChange(playerAddress, {
      items: items.map((item) => ({ itemId: item.itemId, level: item.level, quantity: item.quantity })),
    });

    return {
      success: true,
      digest: execRes.digest,
      playerAddress,
      items,
      appId,
      gasPaidBy: 'admin_wallet',
      message: 'Items consumed successfully. Admin wallet paid gas fees.',
      playerCopy,
    };
  },
  { logRequest: true }
);
