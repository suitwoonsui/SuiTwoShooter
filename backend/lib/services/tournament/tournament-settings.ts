// ==========================================
// Tournament settings (game-admin configurable)
// Phase 2: Grace period source of truth is Helm event_distribution_config; fallback to data/tournament-settings.json.
//
// In-process cache: first successful read is cached until `invalidateTournamentSettingsCache()` or `setTournamentSettings()`.
// If Helm or tournament-settings.json changes **outside** this app, call `invalidateTournamentSettingsCache()` or restart
// workers (admin settings PUT ends with invalidate after `setTournamentSettings`). Rare change — see docs/CACHING_PLAN.md Phase 1.
// ==========================================

import { readFile, writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { platformAppConfigClient } from '@/lib/services/platform/client/platform-client';

const DEFAULT_GRACE_PERIOD_MS = 60 * 60 * 1000; // 1 hour

export interface TournamentSettings {
  /** Grace period after tournament end before distribution is allowed / score submission is rejected (ms). */
  gracePeriodMs: number;
  /**
   * Percent (0–100) of the creation fee the app pays back to the creator when a tournament refunds.
   * Unset means none of the creation fee is returned. The ante is always returned in full.
   */
  creationFeeRefundPercent?: number;
}

const SETTINGS_FILENAME = 'tournament-settings.json';

function getSettingsPath(): string {
  const dataDir = process.env.TOURNAMENT_SETTINGS_DIR ?? join(process.cwd(), 'data');
  return join(dataDir, SETTINGS_FILENAME);
}

let memoryCache: TournamentSettings | null = null;

async function readSettingsFile(): Promise<Partial<TournamentSettings>> {
  try {
    const raw = await readFile(getSettingsPath(), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<TournamentSettings>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function parseCreationFeeRefundPercent(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 100) return undefined;
  return Math.floor(raw);
}

async function resolveGracePeriodMs(): Promise<number> {
  try {
    const res = await platformAppConfigClient.getEventDistributionConfig();
    if (res.success && res.eventDistributionConfig?.grace_period_ms != null) {
      const ms = Number(res.eventDistributionConfig.grace_period_ms);
      if (Number.isFinite(ms) && ms >= 0) return ms;
    }
  } catch {
    // Platform unavailable or not configured; use file or default
  }
  try {
    const parsed = await readSettingsFile();
    if (typeof parsed.gracePeriodMs === 'number' && parsed.gracePeriodMs >= 0) return parsed.gracePeriodMs;
  } catch {
    /* ignore */
  }
  return DEFAULT_GRACE_PERIOD_MS;
}

/**
 * Get tournament settings. Grace period from platform (Helm) first, then file; defaults to 1 hour.
 */
export async function getTournamentSettings(): Promise<TournamentSettings> {
  if (memoryCache) return memoryCache;
  const gracePeriodMs = await resolveGracePeriodMs();
  const file = await readSettingsFile();
  memoryCache = {
    gracePeriodMs,
    creationFeeRefundPercent: parseCreationFeeRefundPercent(file.creationFeeRefundPercent),
  };
  return memoryCache;
}

/**
 * Get grace period in milliseconds. Platform Helm first, then file, then default.
 */
export async function getTournamentGracePeriodMs(): Promise<number> {
  const s = await getTournamentSettings();
  return s.gracePeriodMs;
}

/**
 * Update tournament settings (e.g. from admin PUT). Persists to file and invalidates cache.
 */
export async function setTournamentSettings(settings: Partial<TournamentSettings> & {
  creationFeeRefundPercent?: number | null;
}): Promise<TournamentSettings> {
  const current = await getTournamentSettings();
  const gracePeriodMs =
    typeof settings.gracePeriodMs === 'number' && settings.gracePeriodMs >= 0
      ? settings.gracePeriodMs
      : current.gracePeriodMs;
  const creationFeeRefundPercent =
    settings.creationFeeRefundPercent === null
      ? undefined
      : settings.creationFeeRefundPercent === undefined
        ? current.creationFeeRefundPercent
        : parseCreationFeeRefundPercent(settings.creationFeeRefundPercent);
  const next: TournamentSettings = {
    gracePeriodMs,
    ...(creationFeeRefundPercent !== undefined ? { creationFeeRefundPercent } : {}),
  };
  const path = getSettingsPath();
  const dataDir = process.env.TOURNAMENT_SETTINGS_DIR ?? join(process.cwd(), 'data');
  await mkdir(dataDir, { recursive: true });
  await writeFile(path, JSON.stringify(next, null, 2), 'utf-8');
  memoryCache = next;
  PlatformLogger.info('Tournament settings updated', { gracePeriodMs, creationFeeRefundPercent });
  return next;
}

/** Invalidate in-memory cache (e.g. after external file edit). */
export function invalidateTournamentSettingsCache(): void {
  memoryCache = null;
}
