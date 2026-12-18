// Station stores the vault on the event (`pool_vault_id`). The Glacier all-vaults
// list does not read that pointer, so the admin Event column has to join it here.
// The join uses the registry `events` table, which keeps every event, including
// ones that have left the upcoming, active, and past listing tables.

import { getConfig } from '@/config/config';
import { getContractConfig, pickNetworked } from '@/config/contract-config';
import { callPlatformSonarBatch } from '@/lib/services/platform/client/platform-client';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';

export interface VaultEventLink {
  eventObjectId: string;
  eventName: string;
  eventStatus?: 'upcoming' | 'active' | 'ended' | 'cancelled';
}

function stationEventRegistryId(): string {
  const network = getConfig().sui.network;
  const id = pickNetworked(getContractConfig(network), network, 'STATION_EVENT_REGISTRY_ID').trim();
  return id.startsWith('0x') ? id : '';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function moveFields(raw: unknown): Record<string, unknown> | null {
  const root = asRecord(raw);
  if (!root) return null;
  const data = asRecord(root.data);
  const content = asRecord(data?.content) ?? asRecord(root.content) ?? asRecord(asRecord(data?.data)?.content);
  return asRecord(content?.fields);
}

function objectIdFromValue(value: unknown): string | null {
  if (typeof value === 'string' && value.startsWith('0x')) return value;
  if (Array.isArray(value) && value.length > 0) return objectIdFromValue(value[0]);
  const rec = asRecord(value);
  if (!rec) return null;
  if (typeof rec.id === 'string' && rec.id.startsWith('0x')) return rec.id;
  if (Array.isArray(rec.vec) && rec.vec.length > 0) return objectIdFromValue(rec.vec[0]);
  if (rec.fields) return objectIdFromValue(rec.fields);
  return null;
}

function tableObjectId(field: unknown): string | null {
  if (typeof field === 'string' && field.startsWith('0x')) return field;
  const rec = asRecord(field);
  if (!rec) return null;
  return objectIdFromValue(rec.id) ?? objectIdFromValue(rec.fields);
}

function decodeName(bytes: unknown): string {
  if (typeof bytes === 'string') return bytes;
  if (!Array.isArray(bytes)) return '';
  try {
    return Buffer.from(bytes as number[]).toString('utf8');
  } catch {
    return '';
  }
}

function eventStatusLabel(status: unknown): VaultEventLink['eventStatus'] | undefined {
  const n = typeof status === 'number' ? status : Number(status);
  if (n === 0) return 'upcoming';
  if (n === 1) return 'active';
  if (n === 2) return 'ended';
  if (n === 3) return 'cancelled';
  return undefined;
}

function dynamicFieldRows(raw: unknown): Array<{ objectId?: string }> {
  if (Array.isArray(raw)) return raw as Array<{ objectId?: string }>;
  const rec = asRecord(raw);
  if (!rec) return [];
  if (Array.isArray(rec.data)) return rec.data as Array<{ objectId?: string }>;
  const nested = asRecord(rec.data);
  if (nested && Array.isArray(nested.data)) return nested.data as Array<{ objectId?: string }>;
  return [];
}

async function sonarData(method: string, params: Record<string, unknown>, autoPaginate = false): Promise<unknown> {
  const res = await callPlatformSonarBatch([
    {
      id: '0',
      method,
      params,
      ...(autoPaginate ? { autoPaginate: true, maxRows: 200 } : {}),
    },
  ]);
  if (!res.success) throw new Error(res.error || `${method} failed`);
  const item = res.results[0];
  if (!item?.success) throw new Error(item?.error || `${method} failed`);
  return item.data;
}

async function sonarObjects(ids: string[]): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let i = 0; i < ids.length; i += 32) {
    const slice = ids.slice(i, i + 32);
    const res = await callPlatformSonarBatch(
      slice.map((id, index) => ({
        id: String(index),
        method: 'getObject',
        params: { id, options: { showContent: true } },
      }))
    );
    if (!res.success) throw new Error(res.error || 'getObject batch failed');
    const byId = new Map(res.results.map((item) => [item.id, item]));
    for (let index = 0; index < slice.length; index++) {
      const item = byId.get(String(index));
      out.push(item && item.success ? item.data : null);
    }
  }
  return out;
}

/** vault id (lowercase) -> the Station event that stores that vault. */
export async function loadVaultEventLinks(): Promise<Map<string, VaultEventLink>> {
  const links = new Map<string, VaultEventLink>();
  const registryId = stationEventRegistryId();
  if (!registryId) return links;

  const registry = await sonarData('getObject', { id: registryId, options: { showContent: true } });
  const eventsTableId = tableObjectId(moveFields(registry)?.events);
  if (!eventsTableId) return links;

  const fieldsPage = await sonarData('getDynamicFields', { parentId: eventsTableId, limit: 200 }, true);
  const rowIds = dynamicFieldRows(fieldsPage)
    .map((row) => row.objectId)
    .filter((id): id is string => typeof id === 'string' && id.startsWith('0x'));
  if (rowIds.length === 0) return links;

  const rows = await sonarObjects(rowIds);
  const eventIds = rows
    .map((row) => objectIdFromValue(moveFields(row)?.value))
    .filter((id): id is string => typeof id === 'string' && id.startsWith('0x'));
  if (eventIds.length === 0) return links;

  const events = await sonarObjects(eventIds);
  for (let i = 0; i < events.length; i++) {
    const fields = moveFields(events[i]);
    const eventObjectId = eventIds[i];
    if (!fields || !eventObjectId) continue;
    const vaultId = objectIdFromValue(fields.pool_vault_id);
    if (!vaultId) continue;
    const eventName = decodeName(fields.name).trim();
    links.set(vaultId.toLowerCase(), {
      eventObjectId,
      eventName: eventName || eventObjectId,
      eventStatus: eventStatusLabel(fields.status),
    });
  }
  return links;
}

export async function attachVaultEventLinks<T extends { vaultId?: string; eventObjectId?: string; eventName?: string }>(
  vaults: T[]
): Promise<Array<T & { eventStatus?: VaultEventLink['eventStatus'] }>> {
  if (vaults.length === 0) return vaults;
  try {
    const links = await loadVaultEventLinks();
    if (links.size === 0) return vaults;
    return vaults.map((vault) => {
      const id = typeof vault.vaultId === 'string' ? vault.vaultId.toLowerCase() : '';
      const link = id ? links.get(id) : undefined;
      if (!link) return vault;
      return {
        ...vault,
        eventObjectId: link.eventObjectId,
        eventName: link.eventName,
        eventStatus: link.eventStatus,
      };
    });
  } catch (error) {
    PlatformLogger.warn('[VAULTS] Event link join failed; returning vaults without event names', {
      error: error instanceof Error ? error.message : String(error),
    });
    return vaults;
  }
}
