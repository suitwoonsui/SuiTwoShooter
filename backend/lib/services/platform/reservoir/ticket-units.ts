// Tournament tickets are unique Reservoir units on unit key `tickets`.
// Each unit carries its own metadata. The game owns the fields inside that blob.

import { callPlatformBackend, type CallPlatformBackendOptions } from '@/lib/services/platform/client/platform-client';
import { resolveAppHoldingsObjectId, TICKET_UNIT_KEY } from '@/lib/services/platform/reservoir/wallet-holdings';

export { TICKET_UNIT_KEY };

export type TicketUnit = {
  unitId: number;
  consumed: boolean;
  metadata: string;
  valuePaidUsdCents: number;
  /** Unix milliseconds. */
  purchasedAt: number;
  data: Record<string, unknown>;
};

export function encodeTicketMetadata(fields: Record<string, unknown>): string {
  const valuePaidUsdCents = Math.max(0, Math.floor(Number(fields.valuePaidUsdCents ?? fields.valueUsdCents ?? 0)));
  const purchasedRaw = Number(fields.purchasedAt ?? Math.floor(Date.now() / 1000));
  const purchasedAt = Number.isFinite(purchasedRaw) && purchasedRaw > 1e12
    ? Math.floor(purchasedRaw / 1000)
    : Math.max(0, Math.floor(purchasedRaw));
  return JSON.stringify({
    ...fields,
    valuePaidUsdCents,
    valueUsdCents: valuePaidUsdCents,
    purchasedAt,
  });
}

export function parseTicketMetadata(metadata: string): {
  valuePaidUsdCents: number;
  purchasedAt: number;
  data: Record<string, unknown>;
} {
  const trimmed = metadata.trim();
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed) as Record<string, unknown>;
      const cents = Number(data.valuePaidUsdCents ?? data.valueUsdCents ?? 0);
      let purchasedAt = Number(data.purchasedAt ?? 0);
      if (Number.isFinite(purchasedAt) && purchasedAt > 0 && purchasedAt < 1e12) purchasedAt *= 1000;
      return {
        valuePaidUsdCents: Number.isFinite(cents) ? Math.max(0, Math.floor(cents)) : 0,
        purchasedAt: Number.isFinite(purchasedAt) ? purchasedAt : 0,
        data,
      };
    } catch {
      /* keep the raw blob */
    }
  }
  return { valuePaidUsdCents: 0, purchasedAt: 0, data: trimmed ? { metadata: trimmed } : {} };
}

export async function readPlayerTickets(
  playerAddress: string,
  options?: CallPlatformBackendOptions
): Promise<{ success: boolean; tickets: TicketUnit[]; holdingsObjectId: string | null; error?: string }> {
  const address = playerAddress.trim();
  const holdingsObjectId = await resolveAppHoldingsObjectId(address, options);
  if (!holdingsObjectId) return { success: true, tickets: [], holdingsObjectId: null };
  const q = new URLSearchParams({
    storage: 'v2',
    scope: 'app',
    holdingsObjectId,
    includeUnique: '1',
  });
  const res = await callPlatformBackend<{
    success?: boolean;
    uniqueInventory?: Record<string, Array<{ unitId: number; metadata?: string; consumed?: boolean }>>;
    error?: string;
  }>(`api/reservoir/holdings/${encodeURIComponent(address)}?${q.toString()}`, { method: 'GET', ...options });
  if (!res?.success) {
    return { success: false, tickets: [], holdingsObjectId, error: res?.error ?? 'Failed to read unique tickets' };
  }
  const rows = res.uniqueInventory?.[TICKET_UNIT_KEY] ?? res.uniqueInventory?.tickets ?? [];
  const tickets = rows
    .map((row) => {
      const parsed = parseTicketMetadata(typeof row.metadata === 'string' ? row.metadata : '');
      return {
        unitId: Math.floor(Number(row.unitId)),
        consumed: Boolean(row.consumed),
        metadata: typeof row.metadata === 'string' ? row.metadata : '',
        valuePaidUsdCents: parsed.valuePaidUsdCents,
        purchasedAt: parsed.purchasedAt,
        data: parsed.data,
      };
    })
    .filter((row) => Number.isFinite(row.unitId) && row.unitId > 0);
  return { success: true, tickets, holdingsObjectId };
}

export function availableTickets(tickets: TicketUnit[]): TicketUnit[] {
  return tickets
    .filter((t) => !t.consumed)
    .sort((a, b) => b.valuePaidUsdCents - a.valuePaidUsdCents || a.unitId - b.unitId);
}
