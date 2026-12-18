import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { PlatformValidators } from '@/lib/services/platform/validators/platform-validators';
import {
  callPlatformBackend,
  platformInsigniaClient,
  signAndExecuteSigned,
  getCorridorAdminCapabilityObjectIdFromEnv,
  type CallPlatformBackendOptions,
} from '@/lib/services/platform/client/platform-client';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';

function toB64Utf8(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

/**
 * Best-effort drift repair: Insignia status tier matches the badge tier, and signalNftObjectId
 * points at that player's soulbound badge when the object id is known.
 * Reads GET /api/insignia/{address}; writes insignia-v2-set-status. Shipyard still mints the NFT.
 *
 * Non-throwing by default so a badge mint still succeeds if Insignia is unavailable.
 */
export async function ensureInsigniaTierMatchesBadge(
  playerAddress: string,
  badgeTier: number,
  options?: CallPlatformBackendOptions & { throwOnError?: boolean; badgeObjectId?: string }
): Promise<{ success: boolean; repaired?: boolean; insigniaTier?: number | null; error?: string }> {
  const throwOnError = options?.throwOnError === true;
  try {
    const addr = (playerAddress || '').trim();
    PlatformValidators.validateAddress(addr);
    const tier = Number(badgeTier);
    if (!Number.isFinite(tier) || tier < 0) {
      return { success: false, error: 'badgeTier must be a non-negative number' };
    }

    const badgeObjectId = options?.badgeObjectId?.trim() ?? '';
    const { throwOnError: _throwOnError, badgeObjectId: _badgeObjectId, ...platformOptions } = options ?? {};
    const read = await callPlatformBackend<{
      success?: boolean;
      status?: { rankValue?: number; signalNftObjectId?: string | null };
    }>(`api/insignia/${encodeURIComponent(addr)}?storage=v2&scope=app`, { method: 'GET', ...platformOptions });
    const status = read?.success ? read.status : undefined;
    const insigniaTier = typeof status?.rankValue === 'number' && Number.isFinite(status.rankValue) ? status.rankValue : null;
    const currentSignal = typeof status?.signalNftObjectId === 'string' ? status.signalNftObjectId.trim().toLowerCase() : '';
    const nextSignal = badgeObjectId.startsWith('0x') ? badgeObjectId.toLowerCase() : '';
    const signalMatches = !nextSignal || currentSignal === nextSignal;

    if (insigniaTier === tier && signalMatches) {
      PlatformLogger.info('Insignia tier repair: no-op (already matches)', {
        playerAddress: addr,
        tier,
      });
      return { success: true, repaired: false, insigniaTier };
    }

    // Write/repair using the game admin wallet, via platform Channel execute.
    const adminWallet = getAdminWalletService();
    const senderAddress = adminWallet.getAddress();

    // Platform Insignia writes require CorridorAdminCap (corridor-scoped identity + write capability).
    // Ensure we always include the configured admin cap from the game backend environment/config.
    const corridorAdminCapabilityObjectId =
      (options?.corridorAdminCapabilityObjectId ?? getCorridorAdminCapabilityObjectIdFromEnv())?.trim() || undefined;

    const writeOptions: CallPlatformBackendOptions = {
      ...platformOptions,
      ...(corridorAdminCapabilityObjectId ? { corridorAdminCapabilityObjectId } : {}),
    };

    PlatformLogger.info('Insignia tier repair: attempting write', {
      playerAddress: addr,
      badgeTier: tier,
      previousInsigniaTier: insigniaTier,
      senderAddress,
      corridorAdminCapabilityObjectId: corridorAdminCapabilityObjectId ? `${corridorAdminCapabilityObjectId.slice(0, 8)}...` : null,
    });

    const built = await platformInsigniaClient.buildSetPlayerEntry(
      addr,
      {
        key: 'tier',
        valueBase64: toB64Utf8(String(tier)),
        senderAddress,
        ...(nextSignal ? { signalNftObjectId: badgeObjectId } : {}),
      },
      writeOptions
    );
    if (!built.success || !built.transaction) {
      const error = built.error ?? 'Failed to build Insignia setPlayerEntry transaction';
      if (throwOnError) throw new Error(error);
      PlatformLogger.warn('Insignia tier repair: build failed', { playerAddress: addr, tier, error });
      return { success: false, error, repaired: false, insigniaTier };
    }

    PlatformLogger.info('Insignia tier repair: built transaction', { playerAddress: addr, tier });

    const exec = await signAndExecuteSigned({
      keypair: adminWallet.getKeypair(),
      transactionBytesBase64: built.transaction,
      options: writeOptions,
    });
    if (!exec.success) {
      const error = exec.error ?? 'Failed to execute Insignia setPlayerEntry transaction';
      if (throwOnError) throw new Error(error);
      PlatformLogger.warn('Insignia tier repair: execute failed', { playerAddress: addr, tier, error });
      return { success: false, error, repaired: false, insigniaTier };
    }

    PlatformLogger.info('Insignia tier repaired from badge tier', {
      playerAddress: addr,
      badgeTier: tier,
      previousInsigniaTier: insigniaTier,
      digest: exec.digest,
    });
    return { success: true, repaired: true, insigniaTier: tier };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (throwOnError) throw err;
    PlatformLogger.warn('Insignia tier repair failed (non-fatal)', { playerAddress, badgeTier, error: msg });
    return { success: false, error: msg };
  }
}

