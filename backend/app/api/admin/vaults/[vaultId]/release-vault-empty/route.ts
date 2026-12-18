// ==========================================
// Game Admin API - Vault close (empty vault)
// Builds Channel glacier-release-event-pool-empty for a tournament pool, or glacier-release-vault-empty for a vault with no event.
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getRequestBody } from '@/lib/api/api-handler';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import {
  callPlatformBackend,
  buildPlatformCallOptions,
  buildBatchViaChannel,
  platformTxClient,
  getCorridorAdminCapabilityObjectIdFromEnv,
} from '@/lib/services/platform/client/platform-client';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

type ReleaseEmptyBody = {
  adminWalletAddress?: string;
  buildOnly?: boolean;
  senderAddress?: string;
  coinTypeId?: string;
  /** Station event that owns this pool. Present for tournament vaults. */
  eventObjectId?: string;
  signedTransactionBlock?: string;
  signature?: string;
};

function currentCorridorAdminCapId(): { capId: string; error?: string } {
  const currentCap = getCorridorAdminCapabilityObjectIdFromEnv();
  if (!currentCap || !currentCap.startsWith('0x')) {
    return {
      capId: '',
      error:
        'CORRIDOR_ADMIN_CAP_OBJECT_ID (or _TESTNET / _MAINNET) is not set. Set it in config/contracts.<network>.json.',
    };
  }
  return { capId: currentCap };
}

/**
 * POST /api/admin/vaults/[vaultId]/release-vault-empty
 * Build only: returns transactionBytesBase64. Otherwise signs with game admin wallet and executes.
 */
export const POST = withApiHandler(
  async (request: NextRequest, { params }: { params: Promise<{ vaultId: string }> }) => {
    const { vaultId } = await params;
    if (!vaultId?.startsWith('0x')) return { success: false, error: 'Invalid vault ID' };

    const body = await getRequestBody<ReleaseEmptyBody>(request).catch((): ReleaseEmptyBody => ({}));
    const { capId, error: capError } = currentCorridorAdminCapId();
    if (capError) {
      PlatformLogger.warn('[VAULTS] release-vault-empty cap resolution failed', { error: capError });
      return { success: false, error: capError };
    }

    const adminWalletService = getAdminWalletService();
    const expectedAdmin = adminWalletService.getAddress().toLowerCase();
    const providedAdmin = (body.adminWalletAddress ?? body.senderAddress ?? '').toLowerCase();
    if (!providedAdmin || providedAdmin !== expectedAdmin) {
      return { success: false, error: 'Unauthorized. adminWalletAddress must match the game admin wallet.' };
    }

    const baseOptions = buildPlatformCallOptions(request, body, { corridorAdminCapabilityObjectId: capId });
    const eventObjectId = body.eventObjectId?.trim() ?? '';

    if (body.signedTransactionBlock?.trim() && body.signature?.trim()) {
      return await platformTxClient.executeSigned(
        {
          transactionBytesBase64: body.signedTransactionBlock.trim(),
          signature: body.signature.trim(),
        },
        baseOptions
      );
    }

    const senderAddress = (body.senderAddress ?? body.adminWalletAddress ?? adminWalletService.getAddress()).trim();
    let coinTypeId = (body.coinTypeId ?? '').trim();
    if (!senderAddress.startsWith('0x')) return { success: false, error: 'senderAddress (or adminWalletAddress) is required and must be a valid 0x address.' };

    // Server-side gate: avoid building/signing tx before unlock time.
    const gating = await callPlatformBackend<{ success: boolean; unlockAtMs?: number; released?: boolean; coinTypeId?: string; error?: string }>(
      `api/glacier/${encodeURIComponent(vaultId)}`,
      { method: 'GET', ...baseOptions }
    );
    if (!gating.success) return { success: false, error: gating.error ?? 'Failed to load vault details for gating.' };
    if (gating.released) return { success: false, error: 'Vault already released.' };
    if (typeof gating.unlockAtMs === 'number' && Date.now() < gating.unlockAtMs) {
      return { success: false, error: `Vault is locked until ${new Date(gating.unlockAtMs).toLocaleString()}.` };
    }

    // Prefer the vault's own coinTypeId (even when empty) to match the Move generic type.
    if (!coinTypeId) {
      if (typeof gating.coinTypeId === 'string' && gating.coinTypeId.trim()) coinTypeId = gating.coinTypeId.trim();
    }
    if (!coinTypeId) coinTypeId = '0x2::sui::SUI';

    PlatformLogger.info('[VAULTS] release-vault-empty coin type resolved', {
      vaultId: vaultId.slice(0, 18) + '…',
      coinTypeIdSuffix: coinTypeId.slice(-24),
    });

    const eventPool = eventObjectId.startsWith('0x');
    const buildResult = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: eventPool ? 'glacier-release-event-pool-empty' : 'glacier-release-vault-empty',
            params: {
              vaultId,
              coinTypeId,
              corridorAdminCapId: capId,
              senderAddress,
              ...(eventPool ? { eventObjectId } : {}),
            },
          },
        ],
      },
      baseOptions
    );
    if (!buildResult.success || !buildResult.transactions?.[0]) {
      return {
        success: false,
        error: buildResult.error ?? buildResult.errors?.join('; ') ?? 'Failed to build close-empty-vault transaction',
      };
    }

    const txBase64 = buildResult.transactions[0];
    if (body.buildOnly) {
      return {
        success: true,
        transactionBytesBase64: txBase64,
        message: 'Sign this transaction with the admin wallet and submit via POST with signedTransactionBlock and signature to execute.',
      };
    }

    const txBytes = Buffer.from(txBase64, 'base64');
    const signed = await adminWalletService.getKeypair().signTransaction(txBytes);
    return await platformTxClient.executeSigned(
      { transactionBytesBase64: txBase64, signature: signed.signature },
      baseOptions
    );
  }
);

