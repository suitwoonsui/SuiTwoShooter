// Unique-item custody for a tournament MultiDomainVault.
// Entry moves each ticket into the vault. The ticket keeps the dollars paid for it.
// During the grace window, while the coin vault still accepts deposits, a ranked payout
// converts those dollars to MEWS and deposits that quantity. The Station record is a
// second transaction. After grace, one transaction releases the tickets and pays the vault.
// A refund returns the tickets and does not buy MEWS.

import { createHash } from 'node:crypto';
import type { Keypair } from '@mysten/sui/cryptography';
import { priceConverter } from '@/lib/services/payments/converter/price-converter';
import { PaymentToken } from '@/lib/services/wallet/payments/payment-transaction-builder';
import {
  buildBatchViaChannel,
  buildPlatformCallOptions,
  getAppExecutorCapObjectIdFromEnv,
  getCorridorAdminCapabilityObjectIdFromEnv,
  platformEventsClient,
  platformSonarClient,
  platformTxClient,
  type CallPlatformBackendOptions,
} from '@/lib/services/platform/client/platform-client';
import { parseTicketMetadata, TICKET_UNIT_KEY } from '@/lib/services/platform/reservoir/ticket-units';
import { resolveAppHoldingsObjectId } from '@/lib/services/platform/reservoir/wallet-holdings';
import { SHOOTER_MIN_UNIQUE_PARTICIPANTS } from '@/lib/services/tournament/payout-rules';

/** Station/Glacier cap an action ref at 64 UTF-8 bytes; a 66-char object id alone blows that. Hash the long id so the ref stays unique per object but short. */
function shortRefId(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 16);
}

type CustodyItem = {
  unitKey: string;
  unitId: number;
  metadata: string;
  depositor: string;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function utf8(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((n) => typeof n === 'number')) {
    return new TextDecoder().decode(Uint8Array.from(value as number[]));
  }
  return '';
}

function createdObjectId(objectChanges: unknown, typeIncludes: string): string | undefined {
  if (!Array.isArray(objectChanges)) return undefined;
  for (const raw of objectChanges) {
    const row = asRecord(raw);
    if (!row || row.type !== 'created') continue;
    const typ = String(row.objectType ?? row.object_type ?? '');
    const id = String(row.objectId ?? row.object_id ?? '');
    if (id.startsWith('0x') && typ.includes(typeIncludes)) return id;
  }
  return undefined;
}

async function signAll(
  transactions: string[],
  keypair: Keypair,
  options: CallPlatformBackendOptions
): Promise<{ success: boolean; error?: string; digest?: string }> {
  let digest: string | undefined;
  for (const tx of transactions) {
    const signed = await keypair.signTransaction(Buffer.from(tx, 'base64'));
    const exec = await platformTxClient.executeSigned(
      { transactionBytesBase64: tx, signature: signed.signature },
      options
    );
    if (!exec.success) return { success: false, error: exec.error ?? 'Custody transaction failed' };
    digest = exec.digest ?? digest;
  }
  return { success: true, digest };
}

export async function readMultiDomainVaultId(eventObjectId: string): Promise<string | undefined> {
  const res = await platformEventsClient.getEvent(eventObjectId, buildPlatformCallOptions());
  const id = res.event?.multiDomainVaultId;
  return typeof id === 'string' && id.startsWith('0x') ? id : undefined;
}

/** Create the event's MultiDomainVault and bind it. No-op when one is already bound. */
export async function attachUniqueCustodyVault(params: {
  eventObjectId: string;
  label: string;
  senderAddress: string;
  keypair: Keypair;
}): Promise<{ success: boolean; vaultId?: string; error?: string }> {
  const existing = await readMultiDomainVaultId(params.eventObjectId);
  if (existing) return { success: true, vaultId: existing };
  const corridorAdminCapId = getCorridorAdminCapabilityObjectIdFromEnv();
  if (!corridorAdminCapId.startsWith('0x')) {
    return { success: false, error: 'Corridor admin capability is not configured.' };
  }
  const options = buildPlatformCallOptions();
  const created = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'glacier-create-multi-domain-vault',
          params: {
            label: params.label,
            eventObjectId: params.eventObjectId,
            corridorAdminCapId,
            senderAddress: params.senderAddress,
          },
        },
      ],
    },
    options
  );
  const createTx = created.transactions?.[0];
  if (!created.success || !createTx) {
    return { success: false, error: created.error ?? created.errors?.[0] ?? 'Could not build the custody vault.' };
  }
  const signed = await params.keypair.signTransaction(Buffer.from(createTx, 'base64'));
  const exec = await platformTxClient.executeSigned(
    { transactionBytesBase64: createTx, signature: signed.signature },
    options
  );
  if (!exec.success) return { success: false, error: exec.error ?? 'Custody vault create failed.' };
  const vaultId = createdObjectId(exec.objectChanges, 'MultiDomainVault');
  if (!vaultId) {
    return { success: false, error: 'Custody vault transaction succeeded but the vault id was not in the result.' };
  }
  const bound = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'events-bind-multi-domain-vault',
          params: {
            eventObjectId: params.eventObjectId,
            vaultId,
            corridorAdminCapId,
            senderAddress: params.senderAddress,
          },
        },
      ],
    },
    options
  );
  const bindTx = bound.transactions?.[0];
  if (!bound.success || !bindTx) {
    return { success: false, error: bound.error ?? bound.errors?.[0] ?? 'Could not bind the custody vault.' };
  }
  const bindExec = await signAll([bindTx], params.keypair, options);
  if (!bindExec.success) return { success: false, error: bindExec.error };
  return { success: true, vaultId };
}

function refundInsteadOfPayout(event: {
  participantCount?: number;
  submissionCount?: number;
  metadata?: unknown;
} | undefined): boolean {
  const rules = asRecord(asRecord(event?.metadata)?.rules);
  const storedMin = Number(rules?.minUniqueParticipants);
  const min =
    Number.isFinite(storedMin) && storedMin >= 0 ? Math.floor(storedMin) : SHOOTER_MIN_UNIQUE_PARTICIPANTS;
  const participantCount = Number(event?.participantCount ?? 0);
  const submissionCount = Number(event?.submissionCount ?? 0);
  return submissionCount <= 0 || participantCount < min;
}

function asRewardToken(value: unknown): PaymentToken | undefined {
  return value === 'SUI' || value === 'MEWS' || value === 'USDC' ? value : undefined;
}

/** Dollars already posted into the coin vault. A positive total means entry funded the pot at the old price. */
async function recordedPoolDepositRaw(eventObjectId: string): Promise<{ ok: true; total: bigint } | { ok: false; error: string }> {
  try {
    const obj = (await platformSonarClient.getObject(eventObjectId, { showContent: true })) as {
      data?: { content?: { fields?: Record<string, unknown>; json?: Record<string, unknown> } };
    };
    const content = obj.data?.content;
    const fields = content?.fields ?? content?.json ?? {};
    const depositTable = fields.participant_deposit_totals as
      | string
      | { id?: string; fields?: { id?: { id?: string } } }
      | undefined;
    const nested = typeof depositTable === 'object' ? depositTable?.fields?.id?.id : undefined;
    const tableId =
      typeof depositTable === 'string' && depositTable.startsWith('0x')
        ? depositTable
        : typeof depositTable === 'object' && typeof depositTable?.id === 'string' && depositTable.id.startsWith('0x')
          ? depositTable.id
          : typeof nested === 'string' && nested.startsWith('0x')
            ? nested
            : '';
    if (depositTable && !tableId) {
      return { ok: false, error: 'Recorded pool deposits could not be read, so the prize pot was not funded again.' };
    }
    if (!tableId) return { ok: true, total: 0n };
    const raw = (await platformSonarClient.getDynamicFields({ parentId: tableId, limit: 50 })) as {
      data?: Array<{ objectId?: string }>;
    };
    let total = 0n;
    for (const field of raw.data ?? []) {
      if (!field.objectId?.startsWith('0x')) continue;
      const row = (await platformSonarClient.getObject(field.objectId, { showContent: true })) as {
        data?: { content?: { fields?: Record<string, unknown> } };
      };
      const value = row.data?.content?.fields?.value;
      if (value == null) continue;
      total += BigInt(value as string | number | bigint);
    }
    return { ok: true, total };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Could not read recorded pool deposits.' };
  }
}

/** Move each ticket into the vault. The dollars stay on the ticket until payout. */
export async function depositUniqueUnits(params: {
  vaultId: string;
  eventObjectId: string;
  playerAddress: string;
  holdingsObjectId: string;
  units: Array<{ unitId: number; metadata: string; valuePaidUsdCents: number }>;
  senderAddress: string;
  keypair: Keypair;
  actionPrefix: string;
}): Promise<{ success: boolean; error?: string }> {
  const corridorAdminCapId = getCorridorAdminCapabilityObjectIdFromEnv();
  const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
  if (!corridorAdminCapId.startsWith('0x') || !appExecutorCapObjectId.startsWith('0x')) {
    return { success: false, error: 'Corridor admin capability and app executor capability are required.' };
  }
  const options = buildPlatformCallOptions();
  for (const unit of params.units) {
    const built = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'glacier-compose-deposit-unique-multi-domain',
            params: {
              vaultId: params.vaultId,
              holdingsObjectId: params.holdingsObjectId,
              unitKey: TICKET_UNIT_KEY,
              unitId: unit.unitId,
              metadata: unit.metadata,
              playerAddress: params.playerAddress,
              corridorAdminCapId,
              senderAddress: params.senderAddress,
              appExecutorCapObjectId,
              actionRef: `${params.actionPrefix}:${unit.unitId}`,
            },
          },
        ],
      },
      options
    );
    const txs = built.transactions ?? [];
    if (!built.success || txs.length === 0) {
      return { success: false, error: built.error ?? built.errors?.[0] ?? 'Could not deposit a unique unit.' };
    }
    const exec = await signAll(txs, params.keypair, options);
    if (!exec.success) return exec;
  }
  return { success: true };
}

/**
 * Buy MEWS for the dollars on the tickets still in custody and add that quantity to the coin vault.
 * A refund does nothing here. A vault that already has a recorded deposit keeps that earlier amount.
 */
export async function fundPrizePotFromCustody(params: {
  eventObjectId: string;
  senderAddress: string;
  keypair: Keypair;
}): Promise<{ success: boolean; deposited?: boolean; error?: string }> {
  const eventRes = await platformEventsClient.getEvent(params.eventObjectId, buildPlatformCallOptions());
  const event = eventRes.event;
  if (!event) return { success: false, error: eventRes.error ?? 'Event not found' };
  const vaultId = typeof event.multiDomainVaultId === 'string' ? event.multiDomainVaultId : '';
  if (!vaultId.startsWith('0x')) return { success: true };
  if (refundInsteadOfPayout(event)) return { success: true };

  const recorded = await recordedPoolDepositRaw(params.eventObjectId);
  if (!recorded.ok) return { success: false, error: recorded.error };
  if (recorded.total > 0n) return { success: true };

  const items = await listCustody(vaultId);
  const cents = items.reduce((sum, item) => sum + parseTicketMetadata(item.metadata).valuePaidUsdCents, 0);
  if (!(cents > 0)) return { success: true };

  const endTime = Number(event.endTime ?? 0);
  const graceMs = Number(event.gracePeriodMs ?? 0);
  if (endTime > 0 && Date.now() > endTime + Math.max(0, graceMs)) {
    return {
      success: false,
      error: 'The vault deposit window has closed, so the ticket dollars cannot be added.',
    };
  }

  const meta = asRecord(event.metadata);
  const rewardToken = asRewardToken(event.rewardToken ?? meta?.rewardToken ?? meta?.reward_token);
  const poolCoinTypeId =
    (typeof event.poolVault?.coinTypeId === 'string' && event.poolVault.coinTypeId.includes('::')
      ? event.poolVault.coinTypeId
      : undefined) ??
    (typeof meta?.vaultCoinTypeId === 'string' && meta.vaultCoinTypeId.includes('::') ? meta.vaultCoinTypeId : undefined);
  if (!rewardToken || !poolCoinTypeId) {
    return { success: false, error: 'Tournament has no reward coin, so the ticket dollars cannot be converted.' };
  }
  const conversion = await priceConverter.convertUSDToToken(cents / 100, rewardToken);
  if (!conversion.success || !conversion.tokenAmount || !(BigInt(conversion.tokenAmount) > 0n)) {
    return { success: false, error: conversion.error ?? 'Could not convert ticket dollars into the reward token.' };
  }
  const corridorAdminCapId = getCorridorAdminCapabilityObjectIdFromEnv();
  if (!corridorAdminCapId.startsWith('0x')) {
    return { success: false, error: 'Corridor admin capability is required to fund the prize pot.' };
  }
  const options = buildPlatformCallOptions();
  const added = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'events-add-to-pool',
          params: {
            eventId: params.eventObjectId,
            amountRaw: conversion.tokenAmount,
            coinTypeId: poolCoinTypeId,
            participantAddress: params.senderAddress,
            corridorAdminCapId,
            senderAddress: params.senderAddress,
          },
        },
      ],
    },
    options
  );
  const txs = added.transactions ?? [];
  if (!added.success || txs.length === 0) {
    return { success: false, error: added.error ?? added.errors?.[0] ?? 'Could not add the prize pot.' };
  }
  const exec = await signAll(txs, params.keypair, options);
  return exec.success ? { success: true, deposited: true } : exec;
}

/** Dollars stored on the tickets sitting in custody. The coin vault quote is not part of this sum. */
export async function custodyTicketValueUsdCents(vaultId: string): Promise<number> {
  if (!vaultId.startsWith('0x')) return 0;
  const items = await listCustody(vaultId);
  return items.reduce((sum, item) => {
    if (item.unitKey !== TICKET_UNIT_KEY) return sum;
    return sum + parseTicketMetadata(item.metadata).valuePaidUsdCents;
  }, 0);
}

async function listCustody(vaultId: string): Promise<CustodyItem[]> {
  const items: CustodyItem[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const raw = (await platformSonarClient.getDynamicFields({ parentId: vaultId, limit: 50, cursor })) as {
      data?: Array<{ objectId?: string; name?: { type?: string; value?: Record<string, unknown> } }>;
      nextCursor?: string | null;
      hasNextPage?: boolean;
    };
    for (const field of raw.data ?? []) {
      const name = field.name;
      const type = name?.type ?? '';
      if (!type.includes('UniqueItemCustodyKey') || !field.objectId) continue;
      const obj = (await platformSonarClient.getObject(field.objectId, { showContent: true })) as {
        data?: { content?: { fields?: Record<string, unknown> } };
      };
      const fields = obj.data?.content?.fields ?? {};
      const nameRecord = asRecord(asRecord(fields.name)?.fields) ?? asRecord(fields.name) ?? name?.value ?? {};
      const unitKey = utf8(nameRecord.unit_key ?? nameRecord.unitKey);
      const unitId = Math.floor(Number(nameRecord.unit_id ?? nameRecord.unitId));
      if (!unitKey || !Number.isFinite(unitId) || unitId < 1) continue;
      const wrapped = asRecord(fields.value);
      const record = asRecord(wrapped?.fields) ?? wrapped ?? fields;
      const depositor = typeof record.depositor === 'string' ? record.depositor : '';
      const metadata = utf8(record.metadata);
      if (!depositor.startsWith('0x')) continue;
      items.push({ unitKey, unitId, metadata, depositor });
    }
    if (!raw.hasNextPage || !raw.nextCursor) break;
    cursor = raw.nextCursor;
  }
  return items;
}

export type CustodyRelease = {
  vaultId: string;
  unitKey: string;
  unitId: number;
  recipient: string;
};

/** Tickets still in custody. A refund returns them. A payout releases them in the payout transaction. */
export async function custodyForDistribution(eventObjectId: string): Promise<
  { success: true; refund: boolean; releases: CustodyRelease[] } | { success: false; error: string }
> {
  const eventRes = await platformEventsClient.getEvent(eventObjectId, buildPlatformCallOptions());
  const event = eventRes.event;
  if (!event) return { success: false, error: eventRes.error ?? 'Event not found' };
  const vaultId = typeof event.multiDomainVaultId === 'string' ? event.multiDomainVaultId : '';
  if (!vaultId.startsWith('0x')) return { success: true, refund: refundInsteadOfPayout(event), releases: [] };
  const items = await listCustody(vaultId);
  return {
    success: true,
    refund: refundInsteadOfPayout(event),
    releases: items.map((item) => ({
      vaultId,
      unitKey: item.unitKey,
      unitId: item.unitId,
      recipient: item.depositor,
    })),
  };
}

/**
 * Before coin distribution: return held units when the tournament refunds.
 * A ranked payout releases those units inside the payout transaction.
 */
export async function settleUniqueCustody(params: {
  eventObjectId: string;
  senderAddress: string;
  keypair: Keypair;
}): Promise<{ success: boolean; error?: string }> {
  const eventRes = await platformEventsClient.getEvent(params.eventObjectId, buildPlatformCallOptions());
  const event = eventRes.event;
  const vaultId = typeof event?.multiDomainVaultId === 'string' ? event.multiDomainVaultId : '';
  if (!vaultId.startsWith('0x')) return { success: true };
  const items = await listCustody(vaultId);
  if (items.length === 0) return { success: true };

  const refund = refundInsteadOfPayout(event);
  const corridorAdminCapId = getCorridorAdminCapabilityObjectIdFromEnv();
  const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
  if (!corridorAdminCapId.startsWith('0x') || !appExecutorCapObjectId.startsWith('0x')) {
    return { success: false, error: 'Corridor admin capability and app executor capability are required.' };
  }
  const options = buildPlatformCallOptions();

  for (const item of items) {
    if (refund) {
      const holdingsObjectId = await resolveAppHoldingsObjectId(item.depositor, options);
      if (!holdingsObjectId) {
        return { success: false, error: 'A depositor has no wallet bag, so the unique unit cannot be returned.' };
      }
      const built = await buildBatchViaChannel(
        {
          operations: [
            {
              operationId: 'glacier-compose-release-unique-multi-domain',
              params: {
                vaultId,
                holdingsObjectId,
                unitKey: item.unitKey,
                unitId: item.unitId,
                metadata: item.metadata,
                playerAddress: item.depositor,
                payeeMode: 1,
                eventObjectId: params.eventObjectId,
                corridorAdminCapId,
                senderAddress: params.senderAddress,
                appExecutorCapObjectId,
                actionRef: `unique-return:${shortRefId(vaultId)}:${item.unitId}`,
              },
            },
          ],
        },
        options
      );
      const txs = built.transactions ?? [];
      if (!built.success || txs.length === 0) {
        return { success: false, error: built.error ?? built.errors?.[0] ?? 'Could not return a unique unit.' };
      }
      const exec = await signAll(txs, params.keypair, options);
      if (!exec.success) return exec;
    } else {
      const built = await buildBatchViaChannel(
        {
          operations: [
            {
              operationId: 'glacier-release-unique-multi-domain',
              params: {
                vaultId,
                unitKey: item.unitKey,
                unitId: item.unitId,
                recipient: item.depositor,
                payeeMode: 0,
                eventObjectId: params.eventObjectId,
                corridorAdminCapId,
                senderAddress: params.senderAddress,
              },
            },
          ],
        },
        options
      );
      const tx = built.transactions?.[0];
      if (!built.success || !tx) {
        return { success: false, error: built.error ?? built.errors?.[0] ?? 'Could not release a unique unit.' };
      }
      const exec = await signAll([tx], params.keypair, options);
      if (!exec.success) return exec;
    }
  }
  return { success: true };
}
