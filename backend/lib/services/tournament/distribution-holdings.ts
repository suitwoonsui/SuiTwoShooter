// Credit and item payouts are deposited into each player's app holdings bag.
// Shared bags are not address-owned, so the platform owner scan misses them.
// Resolve the same bags inventory uses and pass them into distribute-build.

import {
  platformEventsClient,
  type CallPlatformBackendOptions,
} from '@/lib/services/platform/client/platform-client';
import { resolveAppHoldingsObjectId } from '@/lib/services/platform/reservoir/wallet-holdings';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';

function addAddress(addresses: Set<string>, value: unknown) {
  if (typeof value !== 'string') return;
  const addr = value.trim();
  if (addr.startsWith('0x')) addresses.add(addr);
}

/** Bags for everyone who entered, submitted, or created the event. */
export async function resolveDistributionHoldingsByRecipient(
  eventObjectId: string,
  options?: CallPlatformBackendOptions
): Promise<Record<string, string>> {
  const addresses = new Set<string>();
  const [entriesRes, submissionsRes, eventRes] = await Promise.all([
    platformEventsClient.getEventEntries(eventObjectId, options).catch(() => null),
    platformEventsClient.getSubmissions(eventObjectId, options).catch(() => null),
    platformEventsClient.getEvent(eventObjectId, options).catch(() => null),
  ]);

  for (const entry of entriesRes?.entries ?? []) {
    addAddress(addresses, entry.participantAddress);
    addAddress(addresses, entry.participant);
  }
  for (const row of submissionsRes?.submissions ?? []) {
    addAddress(addresses, row.participant);
  }
  const event = eventRes?.event as { createdBy?: unknown; metadata?: { createdBy?: unknown } } | undefined;
  addAddress(addresses, event?.createdBy);
  addAddress(addresses, event?.metadata?.createdBy);

  const map: Record<string, string> = {};
  await Promise.all(
    [...addresses].map(async (addr) => {
      const holdingsObjectId = await resolveAppHoldingsObjectId(addr, options);
      if (!holdingsObjectId?.startsWith('0x')) return;
      map[addr] = holdingsObjectId;
      const lower = addr.toLowerCase();
      if (!map[lower]) map[lower] = holdingsObjectId;
    })
  );

  PlatformLogger.info('🎁 [DISTRIBUTE] Resolved holdings bags for payout', {
    eventObjectId,
    participantCount: addresses.size,
    bagCount: new Set(Object.values(map)).size,
  });
  return map;
}
