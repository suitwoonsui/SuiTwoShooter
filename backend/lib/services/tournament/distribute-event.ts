// ==========================================
// Distribute rewards for one ended tournament event.
// Used by the lifecycle cycle (cron) and by the manual admin route.
// Flow: settle unique custody -> platform builds distribution txs -> game signs with the
// corridor admin wallet and submits -> mark complete on chain -> report to the platform.
// Idempotent: a vault that was already released is treated as done and the mark step still runs.
// ==========================================

import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { getTournamentService } from '@/lib/services/tournament/core/tournament-service';
import { resolveDistributionHoldingsByRecipient } from '@/lib/services/tournament/distribution-holdings';
import { shooterDistributionCallRules } from '@/lib/services/tournament/payout-rules';
import { custodyForDistribution, settleUniqueCustody } from '@/lib/services/tournament/unique-custody';
import { getTournamentSettings } from '@/lib/services/tournament/tournament-settings';
import { getCorridorAdminWalletForCapOwner } from '@/lib/services/wallet/corridor-admin-wallet';
import {
  platformTxClient,
  platformEventsClient,
  platformSonarClient,
  buildPlatformCallOptions,
  getCorridorAdminCapabilityObjectIdFromEnv,
  getOldCorridorAdminCapabilityObjectIdFromEnv,
} from '@/lib/services/platform/client/platform-client';

export interface DistributeEventResult {
  success: boolean;
  eventObjectId: string;
  tournamentId?: number;
  digests: string[];
  message: string;
}

async function getAddressOwnerOfObject(objectId: string): Promise<string | null> {
  try {
    const res = (await platformSonarClient.getObject(objectId, { showOwner: true })) as {
      data?: { owner?: unknown };
    };
    const owner = res.data?.owner;
    if (owner && typeof owner === 'object' && 'AddressOwner' in owner) {
      const a = (owner as { AddressOwner?: string }).AddressOwner;
      return typeof a === 'string' && a.startsWith('0x') ? a : null;
    }
  } catch {
    // ignore: caller treats null as unknown / not usable
  }
  return null;
}

function parseMoveAbortFromMessage(
  msg: string
): { module?: string; functionName?: string; instruction?: number; abortCode?: number; address?: string } | null {
  try {
    const address = msg.match(/module:\s*ModuleId\s*\{\s*address:\s*([0-9a-fA-F]+)\s*,/i)?.[1];
    const moduleName =
      msg.match(/name:\s*Identifier\(\"([^\"]+)\"\)/i)?.[1] ??
      msg.match(/::([a-zA-Z0-9_]+)::[a-zA-Z0-9_]+['\"]?\s*(?:\(instruction|\))/i)?.[1] ??
      msg.match(/::([a-zA-Z0-9_]+)::assert_vault_not_closed/i)?.[1];
    const functionName =
      msg.match(/function_name:\s*Some\(\"([^\"]+)\"\)/i)?.[1] ??
      msg.match(/::([a-zA-Z0-9_]+)\s*['\"]?\s*\(instruction/i)?.[1] ??
      (msg.includes('assert_vault_not_closed') ? 'assert_vault_not_closed' : undefined) ??
      (msg.includes('release_glacier_vault_empty') ? 'release_glacier_vault_empty' : undefined);
    const instructionRaw = msg.match(/instruction:\s*(\d+)/i)?.[1];
    const abortCodeRaw =
      msg.match(/abort code:\s*(\d+)/i)?.[1] ??
      msg.match(/\}\s*,\s*(\d+)\)\s*in command/i)?.[1] ??
      msg.match(/\}\s*,\s*(\d+)\)\s*$/i)?.[1];
    const instruction = instructionRaw ? Number(instructionRaw) : undefined;
    const abortCode = abortCodeRaw ? Number(abortCodeRaw) : undefined;
    if (!address && !moduleName && !functionName && instruction === undefined && abortCode === undefined) return null;
    return { address, module: moduleName, functionName, instruction, abortCode };
  } catch {
    return null;
  }
}

/**
 * Distribute rewards for one event and mark it complete. Throws on failure after reporting
 * `distribution-failed` to the platform (which increments the retry counter).
 */
export async function distributeEventRewards(eventObjectId: string): Promise<DistributeEventResult> {
  const corridorWallet = await getCorridorAdminWalletForCapOwner();
  const senderAddress = corridorWallet.getAddress();
  if (!senderAddress?.startsWith('0x')) {
    throw new Error('Game admin wallet address is required to build distribution txs.');
  }

  const corridorAdminCapId = getCorridorAdminCapabilityObjectIdFromEnv();
  const oldCorridorAdminCapId = getOldCorridorAdminCapabilityObjectIdFromEnv();

  const fail = async (error: unknown): Promise<never> => {
    const errMsg = error instanceof Error ? error.message : String(error);
    await platformEventsClient.reportDistributionFailed(eventObjectId, { error: errMsg }).catch(() => {});
    throw error instanceof Error ? error : new Error(errMsg);
  };

  try {
    const custody = await custodyForDistribution(eventObjectId);
    if (!custody.success) {
      throw new Error(custody.error);
    }
    if (custody.refund) {
      const settled = await settleUniqueCustody({
        eventObjectId,
        senderAddress,
        keypair: corridorWallet.getKeypair(),
      });
      if (!settled.success) {
        throw new Error(settled.error ?? 'Failed to return unique items before the refund.');
      }
    }

    const holdingsObjectIdByRecipient = await resolveDistributionHoldingsByRecipient(
      eventObjectId,
      buildPlatformCallOptions()
    );
    const payoutRules = shooterDistributionCallRules({
      creationFeeRefundPercent: (await getTournamentSettings()).creationFeeRefundPercent,
    });
    const tryBuild = (capId: string) =>
      platformEventsClient.buildDistribution(eventObjectId, {
        ...buildPlatformCallOptions(),
        adminWalletAddress: senderAddress,
        corridorAdminCapId: capId,
        holdingsObjectIdByRecipient,
        ...payoutRules,
        ...(custody.refund ? {} : { uniqueReleases: custody.releases }),
      });

    const oldCapOkForSigner =
      oldCorridorAdminCapId?.startsWith('0x') && oldCorridorAdminCapId !== corridorAdminCapId
        ? (await getAddressOwnerOfObject(oldCorridorAdminCapId))?.toLowerCase() === senderAddress.toLowerCase()
        : false;
    if (!corridorAdminCapId?.startsWith('0x') && !oldCapOkForSigner) {
      throw new Error(
        'Game corridor admin cap is required to build distribution txs. Set CORRIDOR_ADMIN_CAP_OBJECT_ID_* in game backend config/contracts.<network>.json.'
      );
    }
    const capsToTry = [
      corridorAdminCapId?.startsWith('0x') ? corridorAdminCapId : null,
      oldCapOkForSigner ? oldCorridorAdminCapId : null,
    ].filter((x): x is string => Boolean(x));

    let transactions: Array<{ bytesBase64: string }> = [];
    let capUsedForBuild: 'current' | 'old' = 'current';
    let allowMarkWithoutPayoutTxs = false;
    let lastBuildError: string | undefined;
    for (const capId of capsToTry) {
      // The platform client throws on non-2xx; fold that into a result so abort codes can be inspected.
      const buildRes = await tryBuild(capId).catch((e: unknown) => ({
        success: false as const,
        error: e instanceof Error ? e.message : String(e),
        transactions: undefined,
        allowMarkWithoutPayoutTxs: false,
        vaultSettled: undefined,
      }));
      if (buildRes.success) {
        transactions = (Array.isArray(buildRes.transactions) ? buildRes.transactions : [])
          .filter(Boolean)
          .map((bytesBase64) => ({ bytesBase64 }));
        allowMarkWithoutPayoutTxs = Boolean(buildRes.allowMarkWithoutPayoutTxs);
        capUsedForBuild = capId === oldCorridorAdminCapId ? 'old' : 'current';
        lastBuildError = undefined;
        PlatformLogger.info('🎁 [DISTRIBUTE] Built via platform distribute-build', {
          eventObjectId,
          txCount: transactions.length,
          vaultSettled: buildRes.vaultSettled,
          allowMarkWithoutPayoutTxs,
        });
        break;
      }
      lastBuildError = buildRes.error ?? 'Failed to build distribution transactions via platform';
    }
    // Build aborts with glacier vault-closed (32, legacy 7): a prior run already released the vault, so only the mark step is left.
    let releasedAtBuild = false;
    if (lastBuildError) {
      const parsedBuild = parseMoveAbortFromMessage(lastBuildError);
      releasedAtBuild =
        parsedBuild?.module === 'glacier' && (parsedBuild.abortCode === 7 || parsedBuild.abortCode === 32);
      if (!releasedAtBuild) throw new Error(lastBuildError);
      PlatformLogger.warn('🎁 [DISTRIBUTE] Vault already closed at build; marking distributed', { eventObjectId });
      allowMarkWithoutPayoutTxs = true;
    }
    if (transactions.length === 0 && !allowMarkWithoutPayoutTxs) {
      throw new Error(
        'Distribute-build returned no transactions and did not allow mark-without-payouts (pool vault may still be funded)'
      );
    }

    const runSubmit = async (txs: Array<{ bytesBase64: string }>) => {
      const digests: string[] = [];
      const errors: string[] = [];
      for (let i = 0; i < txs.length; i++) {
        const { bytesBase64 } = txs[i];
        try {
          const signed = await corridorWallet.getKeypair().signTransaction(Buffer.from(bytesBase64, 'base64'));
          const signature =
            typeof signed === 'object' && signed !== null && 'signature' in signed
              ? (signed as { signature: string }).signature
              : String(signed);
          const result = await platformTxClient.executeSigned({ transactionBytesBase64: bytesBase64, signature });
          if (result.success && result.digest) {
            digests.push(result.digest);
          } else {
            const msg = result.error ?? 'Transaction did not succeed';
            PlatformLogger.error('🎁 [DISTRIBUTE] Tx failed (executeSigned)', {
              eventObjectId,
              txIndex: i + 1,
              error: msg,
              moveAbort: parseMoveAbortFromMessage(msg),
            });
            errors.push(`Tx ${i + 1}: ${msg}`);
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          PlatformLogger.error('🎁 [DISTRIBUTE] Tx failed (exception)', {
            eventObjectId,
            txIndex: i + 1,
            error: msg,
            moveAbort: parseMoveAbortFromMessage(msg),
          });
          errors.push(`Tx ${i + 1}: ${msg}`);
        }
      }
      return { digests, errors };
    };

    let digests: string[] = [];
    let errors: string[] = [];
    if (transactions.length > 0) {
      const res = await runSubmit(transactions);
      digests = res.digests;
      errors = res.errors;
    }

    // A CorridorAdminCap type mismatch means the cap was rotated: retry once with the previous cap.
    const typeMismatch = errors.some((e) => e.includes('TypeMismatch') || e.includes('kind: TypeMismatch'));
    if (typeMismatch && capUsedForBuild === 'current' && oldCapOkForSigner && oldCorridorAdminCapId) {
      PlatformLogger.warn('🎁 [DISTRIBUTE] TypeMismatch during submit; retrying with OLD corridor admin cap', {
        eventObjectId,
      });
      const rebuild = await tryBuild(oldCorridorAdminCapId);
      if (rebuild.success && rebuild.transactions?.length) {
        const retry = await runSubmit(rebuild.transactions.map((bytesBase64) => ({ bytesBase64 })));
        digests = retry.digests;
        errors = retry.errors;
      }
    }

    // 7 = already released (legacy); 32 = E_VAULT_CLOSED. A prior run released the vault: still mark complete.
    const alreadyReleased =
      errors.length > 0 &&
      errors.every((e) => {
        const parsed = parseMoveAbortFromMessage(e);
        const closedAbort = parsed?.module === 'glacier' && (parsed?.abortCode === 7 || parsed?.abortCode === 32);
        const emptyReleaseFn = parsed?.functionName?.includes('release_glacier_vault_empty') ?? false;
        return Boolean(closedAbort && (e.includes('assert_vault_not_closed') || emptyReleaseFn));
      });

    if (errors.length > 0 && !alreadyReleased) {
      throw new Error(`Sign/submit failed: ${errors.join('; ')}`);
    }
    if (alreadyReleased) {
      PlatformLogger.warn('🎁 [DISTRIBUTE] Glacier vault already released; marking distributed', { eventObjectId });
    }

    const markRes = await platformEventsClient.markRewardsDistributed(eventObjectId, { ...buildPlatformCallOptions() });
    if (!markRes.success) throw new Error(markRes.error ?? 'Failed to mark rewards distributed');
    if (markRes.digest) digests.push(markRes.digest);

    await platformEventsClient.reportDistributionComplete(eventObjectId, { digests }).catch(() => {});

    const tournamentResult = await getTournamentService().getTournament(eventObjectId);
    const tournamentId =
      tournamentResult.success && tournamentResult.tournament ? tournamentResult.tournament.tournamentId : undefined;

    return {
      success: true,
      eventObjectId,
      tournamentId,
      digests,
      message: `Signed and submitted ${digests.length} transaction(s) including on-chain mark.`,
    };
  } catch (e) {
    return fail(e);
  }
}
