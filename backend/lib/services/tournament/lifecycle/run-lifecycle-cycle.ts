// ==========================================
// Lifecycle cycle (E28): the app owns this loop.
//
// One idempotent pass:
//   1. Fund: events inside the grace window get their ticket dollars converted to MEWS and
//      deposited while the coin vault still accepts deposits.
//   2. Advance: open-list events past end + grace get the public `advance_station_event`
//      (open -> pending). Clock-gated on chain, so a duplicate or early call just aborts.
//   3. Distribute: pending-list tournaments get rewards distributed when auto-distribute is on,
//      then are marked complete on chain (pending -> done). Ticket releases share that payout transaction.
//   4. Refresh the public tournament listing cache.
//
// Host-agnostic: any scheduler (Vercel Cron, another host's cron, a local interval) just calls
// `runLifecycleCycle()` through `/api/cron/lifecycle`. Truth is on chain; the only process-local
// state is a short in-memory lock and a failure backoff, both best-effort (a lost one only means a
// repeated, harmless attempt).
// ==========================================

import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { getCorridorAdminWalletForCapOwner } from '@/lib/services/wallet/corridor-admin-wallet';
import { distributeEventRewards } from '@/lib/services/tournament/distribute-event';
import { fundPrizePotFromCustody } from '@/lib/services/tournament/unique-custody';
import { getTournamentGracePeriodMs } from '@/lib/services/tournament/tournament-settings';
import {
  platformEventsClient,
  platformAppConfigClient,
  platformTxClient,
  buildBatchViaChannel,
  buildPlatformCallOptions,
} from '@/lib/services/platform/client/platform-client';

const EVENT_TYPE_TOURNAMENT = 0;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_DISTRIBUTIONS_PER_CYCLE = 3;
const MAX_ADVANCES_PER_CYCLE = 25;
/** A cycle that has been "running" longer than this is assumed dead (crashed/timed out lambda). */
const LOCK_STALE_MS = 5 * 60 * 1000;
/** After a failed attempt, skip the same event for this long in this process. */
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;

let lockedAt = 0;
const failureBackoff = new Map<string, number>();

export interface LifecycleCycleResult {
  skipped?: 'already_running';
  advanced: number;
  advancedIds: string[];
  advanceFailed: number;
  distributed: number;
  distributedIds: string[];
  distributionFailed: number;
  distributionSkipped: number;
  errors: string[];
  durationMs: number;
}

function inBackoff(key: string, now: number): boolean {
  const at = failureBackoff.get(key);
  if (at === undefined) return false;
  if (now - at >= FAILURE_BACKOFF_MS) {
    failureBackoff.delete(key);
    return false;
  }
  return true;
}

function eventIdOf(ev: any): string {
  const id = typeof ev?.objectId === 'string' ? ev.objectId.trim() : '';
  return id.startsWith('0x') ? id : '';
}

async function fundPotsDuringGrace(result: LifecycleCycleResult): Promise<void> {
  const listed = await platformEventsClient.getEvents({ status: 'all' });
  if (!listed.success) {
    result.errors.push(`list events for pot funding: ${listed.error ?? 'failed'}`);
    return;
  }
  const now = Date.now();
  const fallbackGrace = await getTournamentGracePeriodMs();
  const due = (listed.events ?? []).filter((ev) => {
    const end = Number(ev?.endTime ?? 0);
    const grace = Number(ev?.gracePeriodMs ?? fallbackGrace);
    return eventIdOf(ev) && end > 0 && now > end && now <= end + Math.max(0, grace);
  });
  if (due.length === 0) return;

  const wallet = await getCorridorAdminWalletForCapOwner();
  const senderAddress = wallet.getAddress();
  for (const ev of due) {
    const eventId = eventIdOf(ev);
    const key = `fund:${eventId}`;
    if (inBackoff(key, now)) continue;
    try {
      const funded = await fundPrizePotFromCustody({
        eventObjectId: eventId,
        senderAddress,
        keypair: wallet.getKeypair(),
      });
      if (!funded.success) throw new Error(funded.error ?? 'fund failed');
      if (funded.deposited) {
        PlatformLogger.info('⏱️ [LIFECYCLE] Funded prize pot from ticket dollars', { eventId });
      }
    } catch (e) {
      failureBackoff.set(key, now);
      const msg = e instanceof Error ? e.message : String(e);
      result.errors.push(`fund ${eventId}: ${msg}`);
      PlatformLogger.warn('⏱️ [LIFECYCLE] Prize pot funding failed', { eventId, error: msg });
    }
  }
}

async function advanceDueEvents(result: LifecycleCycleResult): Promise<void> {
  const due = await platformEventsClient.getEventsDueForAdvance();
  if (!due.success) {
    result.errors.push(`list due: ${due.error ?? 'failed'}`);
    return;
  }
  const events = (due.events ?? []).filter((e) => eventIdOf(e)).slice(0, MAX_ADVANCES_PER_CYCLE);
  if (events.length === 0) return;

  const wallet = await getCorridorAdminWalletForCapOwner();
  const senderAddress = wallet.getAddress();
  const now = Date.now();

  for (const ev of events) {
    const eventId = eventIdOf(ev);
    const key = `advance:${eventId}`;
    if (inBackoff(key, now)) continue;
    try {
      const build = await buildBatchViaChannel(
        { operations: [{ operationId: 'station-advance-event', params: { eventId, senderAddress } }] },
        buildPlatformCallOptions()
      );
      if (!build.success || !build.transactions?.length) {
        throw new Error(build.errors?.[0] ?? build.error ?? 'build failed');
      }
      const txBase64 = build.transactions[0];
      const signed = await wallet.getKeypair().signTransaction(Buffer.from(txBase64, 'base64'));
      const exec = await platformTxClient.executeSigned({
        transactionBytesBase64: txBase64,
        signature: signed.signature,
      });
      if (!exec.success) throw new Error(exec.error ?? 'execute failed');
      result.advanced++;
      result.advancedIds.push(eventId);
      PlatformLogger.info('⏱️ [LIFECYCLE] Advanced event to pending', { eventId, digest: exec.digest });
    } catch (e) {
      result.advanceFailed++;
      failureBackoff.set(key, now);
      const msg = e instanceof Error ? e.message : String(e);
      result.errors.push(`advance ${eventId}: ${msg}`);
      PlatformLogger.warn('⏱️ [LIFECYCLE] Advance failed', { eventId, error: msg });
    }
  }
}

async function distributePendingEvents(result: LifecycleCycleResult): Promise<void> {
  let autoDistribute: boolean | undefined;
  let maxRetries = DEFAULT_MAX_RETRIES;
  let perCycle = DEFAULT_DISTRIBUTIONS_PER_CYCLE;
  try {
    const cfg = await platformAppConfigClient.getEventDistributionConfig();
    if (cfg.success && cfg.eventDistributionConfig) {
      autoDistribute = cfg.eventDistributionConfig.auto_distribute;
      const mr = cfg.eventDistributionConfig.max_retries;
      if (typeof mr === 'number' && mr >= 0) maxRetries = mr;
      const mc = cfg.eventDistributionConfig.max_concurrent_distributions;
      if (typeof mc === 'number' && mc > 0) perCycle = Math.min(mc, 10);
    }
  } catch {
    // Helm unavailable: fall back to defaults; auto-distribute stays off.
  }

  const pending = await platformEventsClient.getPendingEvents();
  if (!pending.success) {
    // The pending list is an app layout choice; if it is disabled there is nothing to distribute here.
    result.errors.push(`list pending: ${pending.error ?? 'failed'}`);
    return;
  }

  const now = Date.now();
  let attempted = 0;
  for (const ev of pending.events ?? []) {
    if (attempted >= perCycle) break;
    const eventId = eventIdOf(ev);
    if (!eventId) continue;
    if (Number(ev?.type) !== EVENT_TYPE_TOURNAMENT) continue;
    if (ev?.rewardsDistributed === true) continue;

    const key = `distribute:${eventId}`;
    if (inBackoff(key, now)) {
      result.distributionSkipped++;
      continue;
    }

    // Per-event override beats the app-wide setting.
    let effectiveAuto = autoDistribute;
    try {
      const ov = await platformEventsClient.getDistributionOverrides(eventId);
      if (ov.success && typeof ov.override_auto_distribute === 'boolean') effectiveAuto = ov.override_auto_distribute;
    } catch {
      /* use app-wide */
    }
    if (effectiveAuto !== true) {
      result.distributionSkipped++;
      continue;
    }

    try {
      const status = await platformEventsClient.getDistributionStatus(eventId);
      const d = status.distribution;
      if (d?.state === 'COMPLETED') {
        result.distributionSkipped++;
        continue;
      }
      if (d?.state === 'FAILED' && (d.retryCount ?? 0) >= maxRetries) {
        result.distributionSkipped++;
        continue;
      }
    } catch {
      /* no status yet: proceed */
    }

    attempted++;
    try {
      await distributeEventRewards(eventId);
      result.distributed++;
      result.distributedIds.push(eventId);
    } catch (e) {
      result.distributionFailed++;
      failureBackoff.set(key, now);
      const msg = e instanceof Error ? e.message : String(e);
      result.errors.push(`distribute ${eventId}: ${msg}`);
    }
  }
}

async function refreshListing(advancedIds: string[], distributedIds: string[]): Promise<void> {
  try {
    const { markStoredTournamentDistributed, markStoredTournamentEnded } = await import(
      '@/lib/cache/public-nonuser-data-cache'
    );
    for (const id of advancedIds) markStoredTournamentEnded(id);
    for (const id of distributedIds) markStoredTournamentDistributed(id);
  } catch {
    // best effort
  }
}

/**
 * Run one lifecycle pass. Safe to call concurrently and repeatedly; never throws.
 */
export async function runLifecycleCycle(): Promise<LifecycleCycleResult> {
  const started = Date.now();
  const result: LifecycleCycleResult = {
    advanced: 0,
    advancedIds: [],
    advanceFailed: 0,
    distributed: 0,
    distributedIds: [],
    distributionFailed: 0,
    distributionSkipped: 0,
    errors: [],
    durationMs: 0,
  };

  if (lockedAt && started - lockedAt < LOCK_STALE_MS) {
    result.skipped = 'already_running';
    return result;
  }
  lockedAt = started;

  try {
    try {
      await fundPotsDuringGrace(result);
    } catch (e) {
      result.errors.push(`fund phase: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      await advanceDueEvents(result);
    } catch (e) {
      result.errors.push(`advance phase: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      await distributePendingEvents(result);
    } catch (e) {
      result.errors.push(`distribute phase: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (result.advanced > 0 || result.distributed > 0) {
      await refreshListing(result.advancedIds, result.distributedIds);
    }
  } finally {
    lockedAt = 0;
    result.durationMs = Date.now() - started;
  }

  if (result.advanced || result.distributed || result.errors.length) {
    PlatformLogger.info('⏱️ [LIFECYCLE] Cycle complete', { ...result, errors: result.errors.slice(0, 5) });
  }
  return result;
}
