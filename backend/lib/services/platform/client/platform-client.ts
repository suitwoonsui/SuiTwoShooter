// ==========================================
// Platform Backend API Client
// Utility for game backend to call platform backend APIs
// Uses env PLATFORM_BACKEND_URL and API_KEY. Routing identity is the CorridorCap object ID
// from config/contracts.<network>.json; legacy ECOSYSTEM_ID/APP_ID env values are optional.
//
// Read-only chain access: games use this client only — POST api/sonar/batch (single-op or multi-op).
// Higher-level batching (e.g. terminal store-catalog, station tournament lists) is implemented on
// the platform so every app reuses the same routes and Sonar batch executor, not per-app batch logic.
// ==========================================

import { gzipSync, gunzipSync } from 'zlib';
import { toBase64 } from '@mysten/bcs';
import { isTransaction } from '@mysten/sui/transactions';
import { getConfig } from '@/config/config';
import { getContractConfig, pickNetworked } from '@/config/contract-config';
import { fetchPlatformAppConfig } from '@/lib/services/platform/app-config/platform-app-config';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { getHeader, normalizeHeaders } from '@/lib/http/headers';
import { getOrCreateRequestId, makeRequestId } from '@/lib/http/request-id';

/** Decode a definition value (base64): if gzip magic, gunzip then utf8; else base64→utf8. Backward compatible with uncompressed stored values. */
export function decodeDefinitionValue(base64: string): string {
  const buf = Buffer.from(base64, 'base64');
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return gunzipSync(buf).toString('utf8');
  }
  return buf.toString('utf8');
}

/** Encode definition value for storage: gzip then base64 to reduce on-chain size and gas. */
export function encodeDefinitionValue(jsonString: string): string {
  return gzipSync(Buffer.from(jsonString, 'utf8')).toString('base64');
}

function normalizePlatformBackendBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * Get the platform backend base URL from env only (no hardcoded production URL).
 * PLATFORM_BACKEND_URL, NEXT_PUBLIC_PLATFORM_BACKEND_URL.
 * (Do not use API_BASE_URL here — on the game backend that often points at the game API, not Aqueduct Platform.)
 * Local dev defaults to http://localhost:3000 when unset. Production on Vercel must set env vars.
 */
export function getPlatformBackendUrl(): string {
  const fromEnv =
    (typeof process !== 'undefined' &&
      (process.env.PLATFORM_BACKEND_URL || process.env.NEXT_PUBLIC_PLATFORM_BACKEND_URL)) ||
    (typeof window !== 'undefined' && process.env.NEXT_PUBLIC_PLATFORM_BACKEND_URL);

  if (fromEnv) {
    return normalizePlatformBackendBaseUrl(fromEnv);
  }

  // Client-side on localhost: default to local platform backend
  if (typeof window !== 'undefined') {
    const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (isLocalhost) {
      return 'http://localhost:3000';
    }
  }

  // Server-side in development (no Vercel): default to local platform backend
  if (typeof process !== 'undefined' && (process.env.NODE_ENV === 'development' || !process.env.VERCEL)) {
    return 'http://localhost:3000';
  }

  return '';
}

/**
 * Options for platform backend calls. Every submission to the platform must include Corridor for proper routing; the platform requires it for every interaction.
 * - corridorCapabilityObjectId: from config file (contracts.<network>.json) when not passed; sent as X-Corridor-Capability-Object-Id. Required for all calls.
 * - corridorAdminCapabilityObjectId: for admin-only routes (e.g. regatta/create, execute-vault-release, catalog build). From config file or pass here.
 * - senderAddress / adminWalletAddress: wallet that will sign when platform returns a tx (e.g. add-credits). Sent as senderAddress to platform.
 * Identity is from corridor cap only (X-Corridor-Capability-Object-Id); do not pass ecosystemId or appId.
 */
export type CallPlatformBackendOptions = RequestInit & {
  /** @deprecated Not sent; identity from corridor cap only. */
  ecosystemId?: string;
  /** @deprecated Not sent; identity from corridor cap only. */
  appId?: string;
  corridorCapabilityObjectId?: string;
  corridorAdminCapabilityObjectId?: string;
  /** Signer when platform returns a tx to sign. Sent as senderAddress to platform. */
  senderAddress?: string;
  /** @deprecated Use senderAddress. Still supported; sent as senderAddress to platform. */
  adminWalletAddress?: string;
  identityFromCapOnly?: boolean;
  /**
   * Which env API key to send. Default `app` matches platform `requireApiKey` / `verifyApiKeyForEcosystemApp`
   * (expects app-scoped key when configured). Use `ecosystem` only for routes that call `verifyApiKeyForEcosystem`.
   */
  apiKeyScope?: 'app' | 'ecosystem';
};

/** Stripped before fetch; used only for game-backend logging around Channel execute. */
export type ChannelExecuteSignedOptions = CallPlatformBackendOptions & {
  channelExecuteLogContext?: Record<string, string | number | boolean | null | undefined>;
};

/**
 * Prefer corridor cap(s) from the incoming request. This allows the *player/app* to supply its own CorridorCap,
 * instead of relying on server config defaults.
 */
export function getCorridorCapabilityObjectIdFromRequest(
  request?: Request | null,
  body?: { corridorCapabilityObjectId?: string } | null
): string | undefined {
  const h =
    request?.headers.get('x-corridor-capability-object-id') ||
    request?.headers.get('X-Corridor-Capability-Object-Id') ||
    '';
  if (h && h.trim().startsWith('0x')) return h.trim();
  const b = body?.corridorCapabilityObjectId;
  if (typeof b === 'string' && b.trim().startsWith('0x')) return b.trim();
  return undefined;
}

export function getCorridorAdminCapabilityObjectIdFromRequest(
  request?: Request | null,
  body?: { corridorAdminCapabilityObjectId?: string } | null
): string | undefined {
  const h =
    request?.headers.get('x-corridor-admin-capability-object-id') ||
    request?.headers.get('X-Corridor-Admin-Capability-Object-Id') ||
    '';
  if (h && h.trim().startsWith('0x')) return h.trim();
  const b = body?.corridorAdminCapabilityObjectId;
  if (typeof b === 'string' && b.trim().startsWith('0x')) return b.trim();
  return undefined;
}

/**
 * Corridor cap (CorridorCap) object ID. .env wins over config/contracts.<network>.json.
 */
export function getCorridorCapabilityObjectIdFromEnv(): string {
  const fromConfig = getConfig().contracts.corridorCapabilityObjectId?.trim();
  return fromConfig && fromConfig.startsWith('0x') ? fromConfig : '';
}

/**
 * Corridor admin cap (CorridorAdminCap) object ID. .env wins over config/contracts.<network>.json.
 */
export function getCorridorAdminCapabilityObjectIdFromEnv(): string {
  // Shooter-game backend config uses CORRIDOR_ADMIN_CAP_OBJECT_ID_*; it's mapped to old "appAdminCapId" in typed config.
  // Keep backwards compatibility with both field names.
  const cfg = getConfig().contracts as { appAdminCapId?: string; corridorAdminCapObjectId?: string };
  const fromConfig = (cfg.corridorAdminCapObjectId ?? cfg.appAdminCapId ?? '').trim();
  return fromConfig && fromConfig.startsWith('0x') ? fromConfig : '';
}

/** App Stockroom v2 catalog. From config/contracts.<network>.json (*_TESTNET / *_MAINNET only). */
export function getStockroomCatalogV2ObjectIdFromEnv(): string {
  const config = getConfig();
  const fromConfig = pickNetworked(
    getContractConfig(config.sui.network),
    config.sui.network,
    'STOCKROOM_CATALOG_V2_OBJECT_ID'
  ).trim();
  return fromConfig.startsWith('0x') ? fromConfig : '';
}

/** Network-suffixed contract object IDs only (no bare-key fallback). */
function contractObjectIdOrEmpty(...baseKeys: string[]): string {
  const config = getConfig();
  const raw = pickNetworked(getContractConfig(config.sui.network), config.sui.network, ...baseKeys).trim();
  return raw.startsWith('0x') ? raw : '';
}

/** Helm AppRuntimeConfig. From config/contracts.<network>.json. */
export function getHelmRuntimeConfigObjectIdFromEnv(): string {
  return contractObjectIdOrEmpty('HELM_RUNTIME_CONFIG_OBJECT_ID', 'HELM_CONFIG_REGISTRY_OBJECT_ID');
}

/** Aquifer AppDefinitionStore. From config/contracts.<network>.json. */
export function getAquiferDefinitionStoreObjectIdFromEnv(): string {
  return contractObjectIdOrEmpty('AQUIFER_DEFINITIONS_OBJECT_ID', 'AQUIFER_OBJECT_ID');
}

/**
 * Eco/App + common module roots for Channel writes.
 * Caps authenticate; these IDs are write targets — always forward when present.
 * See Aqueduct Platform/docs/reference/INTEGRATOR_APP_WIRING.md.
 */
export function getObjectGraphWriteParams(): {
  ecosystemObjectId?: string;
  appObjectId?: string;
  provisionsCatalogObjectId?: string;
  stockroomCatalogV2ObjectId?: string;
  runtimeConfigObjectId?: string;
  definitionStoreObjectId?: string;
  insigniaConfigObjectId?: string;
  insigniaObjectId?: string;
  ecosystemAccessPolicyObjectId?: string;
  playerAccessPolicyObjectId?: string;
  collectionRootObjectId?: string;
  metricStoreObjectId?: string;
} {
  const pickId = (...baseKeys: string[]) => contractObjectIdOrEmpty(...baseKeys) || undefined;
  return {
    ecosystemObjectId: pickId('ECOSYSTEM_OBJECT_ID'),
    appObjectId: pickId('APP_OBJECT_ID'),
    provisionsCatalogObjectId: pickId('PROVISIONS_REGISTRY_ID'),
    stockroomCatalogV2ObjectId: pickId('STOCKROOM_CATALOG_V2_OBJECT_ID'),
    runtimeConfigObjectId: getHelmRuntimeConfigObjectIdFromEnv() || undefined,
    definitionStoreObjectId: getAquiferDefinitionStoreObjectIdFromEnv() || undefined,
    insigniaConfigObjectId: pickId('INSIGNIA_CONFIG_OBJECT_ID'),
    insigniaObjectId: pickId('INSIGNIA_STATUS_ROOT_OBJECT_ID'),
    ecosystemAccessPolicyObjectId: pickId('ECOSYSTEM_ACCESS_POLICY_OBJECT_ID'),
    playerAccessPolicyObjectId: pickId('PLAYER_ACCESS_POLICY_OBJECT_ID'),
    collectionRootObjectId: pickId('SHIPYARD_COLLECTION_ROOT_OBJECT_ID'),
    metricStoreObjectId: pickId('APP_METRIC_STORE_OBJECT_ID'),
  };
}

/** AppExecutorCap object ID for Reservoir v2 scoped writes (from config/contracts.<network>.json). */
export function getAppExecutorCapObjectIdFromEnv(): string {
  return contractObjectIdOrEmpty('APP_EXECUTOR_CAP_OBJECT_ID');
}

/**
 * Old corridor admin cap from contract config (config/contracts.<network>.json).
 * Used only by tournament distribute-by-event when a TypeMismatch retry against the prior cap is needed.
 */
export function getOldCorridorAdminCapabilityObjectIdFromEnv(): string {
  const v = getConfig().contracts.oldCorridorAdminCapObjectId?.trim();
  return v && v.startsWith('0x') ? v : '';
}

/**
 * Legacy app/ecosystem identity from env. Greenfield routing uses Corridor/AppObject IDs instead.
 * Kept for old admin/reporting code that still labels local records by app/ecosystem.
 */
export function getAppIdFromEnv(): string {
  const v = typeof process !== 'undefined' && process.env.APP_ID?.trim();
  return v ? v.toLowerCase() : '';
}

export function getEcosystemIdFromEnv(): string {
  const v = typeof process !== 'undefined' && process.env.ECOSYSTEM_ID?.trim();
  return v ? v.toLowerCase() : '';
}

const MISSING_ECOSYSTEM_MESSAGE =
  'ECOSYSTEM_ID must be set in .env for platform calls (read and write).';
const MISSING_APP_MESSAGE =
  'APP_ID must be set in .env for platform write operations. Generate a key (e.g. openssl rand -hex 16) and add it.';

/** Throws if ECOSYSTEM_ID is missing. */
export function requireEcosystemId(): void {
  if (!getEcosystemIdFromEnv()) throw new Error(MISSING_ECOSYSTEM_MESSAGE);
}

/** Throws if APP_ID or ECOSYSTEM_ID are missing (for writes). */
export function requirePlatformIds(): void {
  if (!getEcosystemIdFromEnv()) throw new Error(MISSING_ECOSYSTEM_MESSAGE);
  if (!getAppIdFromEnv()) throw new Error(MISSING_APP_MESSAGE);
}

/** True when ECOSYSTEM_ID and APP_ID are set (platform calls will use env for identity). */
export function isPlatformConfigured(): boolean {
  return Boolean(getEcosystemIdFromEnv() && getAppIdFromEnv());
}

function normalizeEnvId(id: string): string {
  return id.trim().replace(/-/g, '_');
}

/**
 * Get the platform API key for an ecosystem (for X-API-Key when calling the platform).
 * Uses env only: ECOSYSTEM_<id>_API_KEY for that ecosystem, or API_KEY / ADMIN_API_KEY when ecosystem id is empty (single-tenant).
 */
export function getApiKeyForEcosystem(ecosystemId: string): string | undefined {
  if (typeof process === 'undefined') return undefined;
  const id = (ecosystemId ?? '').trim().toLowerCase();
  if (id) {
    const keysToTry = [
      `ECOSYSTEM_${normalizeEnvId(id.toUpperCase())}_API_KEY`,
      `ECOSYSTEM_${normalizeEnvId(id)}_API_KEY`,
    ];
    for (const envKey of keysToTry) {
      const perEco = process.env[envKey];
      if (perEco != null && perEco !== '') return perEco;
    }
    return undefined;
  }
  try {
    const key = getConfig().security.apiKey;
    if (key && key !== '') return key;
  } catch { /* ignore */ }
  return process.env.AQUEDUCT_API_KEY || process.env.ADMIN_API_KEY || process.env.API_KEY || undefined;
}

/**
 * API key for corridor-scoped platform routes. Prefers ECOSYSTEM_<eco>_APP_<app>_API_KEY, then
 * ECOSYSTEM_<eco>_API_KEY. Matches platform `getApiKeyForEcosystemApp` / `requireApiKey`.
 * Required for app-only routes (`verifyAppScopedApiKeyOnly`: Anchor, Helm writes, Terminal purchase, Regatta enter, Reservoir balance, etc.).
 */
export function getApiKeyForEcosystemApp(ecosystemId: string, appId: string): string | undefined {
  if (typeof process === 'undefined') return undefined;
  const eco = (ecosystemId ?? '').trim().toLowerCase();
  if (!eco) return undefined;
  if (!(appId ?? '').trim()) return getApiKeyForEcosystem(eco);
  const app = appId.trim().toLowerCase();
  const keysToTry = [
    `ECOSYSTEM_${normalizeEnvId(eco.toUpperCase())}_APP_${normalizeEnvId(app.toUpperCase())}_API_KEY`,
    `ECOSYSTEM_${normalizeEnvId(eco)}_APP_${normalizeEnvId(app)}_API_KEY`,
  ];
  for (const envKey of keysToTry) {
    const perApp = process.env[envKey];
    if (perApp != null && perApp !== '') return perApp;
  }
  return getApiKeyForEcosystem(eco);
}

/** Resolve X-API-Key for outbound platform calls. Greenfield routing identity comes from CorridorCap. */
export function getPlatformApiKeyForCall(options?: { apiKeyScope?: 'app' | 'ecosystem' }): string | undefined {
  const scope = options?.apiKeyScope ?? 'app';
  const ecoId = getEcosystemIdFromEnv();
  const scoped =
    scope === 'ecosystem'
      ? getApiKeyForEcosystem(ecoId)
      : getApiKeyForEcosystemApp(ecoId, getAppIdFromEnv());
  return scoped || process.env.AQUEDUCT_API_KEY || process.env.API_KEY || process.env.ADMIN_API_KEY || undefined;
}

/**
 * Make a request to the platform backend. Identity is corridor-only: we send X-Corridor-Capability-Object-Id
 * (and X-Corridor-Admin-Capability-Object-Id when required). We do not send X-Ecosystem-Id or X-App-Id;
 * the platform derives ecosystem/app from the cap. Sends X-API-Key from env (app-scoped when configured).
 */
export async function callPlatformBackend<T = any>(
  path: string,
  options: CallPlatformBackendOptions = {}
): Promise<T> {
  const baseUrl = getPlatformBackendUrl();
  const cleanPath = path.startsWith('/') ? path.slice(1) : path;
  const url = `${baseUrl}/${cleanPath}`;

  const { ecosystemId: _eco, appId: _app, ...init } = options;
  const initHeadersObj = normalizeHeaders(init.headers);
  const { 'X-Ecosystem-Id': _xEco, 'X-App-Id': _xApp, ...restHeaders } = initHeadersObj;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...restHeaders,
  };
  if (!getHeader(headers, 'X-Request-Id')) {
    headers['X-Request-Id'] = makeRequestId();
  }

  // Corridor only: send Corridor cap (+ optional admin cap) and API key. Platform derives ecosystem/app from the cap. Do not send X-Ecosystem-Id or X-App-Id.
  const appCapFromOptions = Boolean((options as CallPlatformBackendOptions).corridorCapabilityObjectId);
  const appCapId = (options as CallPlatformBackendOptions).corridorCapabilityObjectId ?? getCorridorCapabilityObjectIdFromEnv();
  if (!appCapId) {
    PlatformLogger.error('[CORRIDOR] Missing CorridorCap for platform call', {
      path: cleanPath,
      method: (init as RequestInit)?.method ?? 'GET',
      baseUrl,
      source: appCapFromOptions ? 'options' : 'config',
      configCapPresent: Boolean(getCorridorCapabilityObjectIdFromEnv()),
    });
    throw new Error('Platform calls require corridorCapabilityObjectId (set CORRIDOR_CAPABILITY_OBJECT_ID_* in config/contracts.<network>.json).');
  }
  headers['X-Corridor-Capability-Object-Id'] = appCapId;
  const adminCapFromOptions = Boolean((options as CallPlatformBackendOptions).corridorAdminCapabilityObjectId);
  const adminCapId = (options as CallPlatformBackendOptions).corridorAdminCapabilityObjectId ?? getCorridorAdminCapabilityObjectIdFromEnv();
  if (adminCapId) headers['X-Corridor-Admin-Capability-Object-Id'] = adminCapId;
  const apiKeyScope = options.apiKeyScope ?? 'app';
  const apiKey = getPlatformApiKeyForCall({ apiKeyScope });
  if (apiKey) headers['X-API-Key'] = apiKey;

  // Detailed corridor logging (intermittent corridor routing issues).
  PlatformLogger.info('[CORRIDOR] Platform call headers resolved', {
    path: cleanPath,
    method: (init as RequestInit)?.method ?? 'GET',
    baseUrl,
    corridorCapabilityObjectId: appCapId,
    corridorCapabilitySource: appCapFromOptions ? 'options' : 'config',
    corridorAdminCapabilityObjectId: adminCapId || null,
    corridorAdminCapabilitySource: adminCapId ? (adminCapFromOptions ? 'options' : 'config') : null,
    apiKeyPresent: Boolean(apiKey),
    apiKeyScope,
    requestId: getHeader(headers, 'X-Request-Id') || null,
    headerKeys: Object.keys(headers),
  });

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const cause = (e as { cause?: unknown })?.cause;
    PlatformLogger.error('[CORRIDOR] Platform call fetch failed', {
      url,
      baseUrl,
      path: cleanPath,
      method: (init as RequestInit)?.method ?? 'GET',
      requestId: getHeader(headers, 'X-Request-Id') || null,
      error: msg,
      ...(cause ? { cause: String(cause) } : {}),
    });
    throw new Error(`Platform backend fetch failed for ${cleanPath}: ${msg}`);
  }

  if (!response.ok) {
    const errorText = await response.text();
    let errorData;
    try {
      errorData = JSON.parse(errorText);
    } catch {
      errorData = { error: errorText };
    }
    throw new Error(errorData.error || `Platform backend request failed: ${response.status} ${response.statusText}`);
  }

  return response.json();
}

/**
 * Extract ecosystem id from request. No default: returns '' when missing. Use getEcosystemIdFromEnv() for env value.
 */
export function getEcosystemIdFromRequest(
  request: Request,
  body?: { ecosystemId?: string; appId?: string }
): string {
  const h = request.headers.get('x-ecosystem-id') || request.headers.get('X-Ecosystem-Id') || '';
  if (h && h.trim()) return h.trim().toLowerCase();
  try {
    const u = new URL(request.url);
    const q = u.searchParams.get('ecosystemId');
    if (q && q.trim()) return q.trim().toLowerCase();
  } catch {
    /* ignore */
  }
  if (body?.ecosystemId != null && String(body.ecosystemId).trim()) {
    return String(body.ecosystemId).trim().toLowerCase();
  }
  return '';
}

/**
 * Extract app id from request. No default: returns '' when missing. Use getAppIdFromEnv() for env value.
 */
export function getAppIdFromRequest(
  request: Request,
  body?: { ecosystemId?: string; appId?: string }
): string {
  const h = request.headers.get('x-app-id') || request.headers.get('X-App-Id') || '';
  if (h && h.trim()) return h.trim().toLowerCase();
  try {
    const u = new URL(request.url);
    const q = u.searchParams.get('appId');
    if (q && q.trim()) return q.trim().toLowerCase();
  } catch {
    /* ignore */
  }
  if (body?.appId != null && String(body.appId).trim()) {
    return String(body.appId).trim().toLowerCase();
  }
  return '';
}

/**
 * Build platform options with only request/body overrides. Use when a route needs to pass
 * ecosystemId (or appId) from the request; otherwise omit options and callPlatformBackend uses env.
 */
export function getPlatformOptionsFromRequest(
  request?: Request | null,
  body?: { ecosystemId?: string; appId?: string } | null
): Partial<CallPlatformBackendOptions> {
  const ecosystemId = request ? getEcosystemIdFromRequest(request, body ?? undefined)?.trim() : '';
  const appId = request ? getAppIdFromRequest(request, body ?? undefined)?.trim() : '';
  const opts: Partial<CallPlatformBackendOptions> = {};
  if (ecosystemId) opts.ecosystemId = ecosystemId;
  if (appId) opts.appId = appId;
  return opts;
}

/**
 * Single place for all routes to build options for platform calls. Use this for every route that
 * calls the platform so identity is corridor-only (platform derives ecosystem/app from the cap).
 * Do not send ecosystemId or appId; send only corridor cap(s) and API key.
 * - corridorCapabilityObjectId from env when set
 * - Any route-specific extra (adminWalletAddress, corridorAdminCapabilityObjectId, etc.) via third argument
 * Example: platformGamePassClient.getGamePassStatus(addr, buildPlatformCallOptions(request))
 */
export function buildPlatformCallOptions(
  request?: Request | null,
  _body?: { ecosystemId?: string; appId?: string; [k: string]: unknown } | null,
  extra?: Partial<CallPlatformBackendOptions>
): Partial<CallPlatformBackendOptions> {
  const body = (_body ?? null) as { corridorCapabilityObjectId?: string; corridorAdminCapabilityObjectId?: string } | null;
  const appCapId = getCorridorCapabilityObjectIdFromRequest(request, body) ?? (getCorridorCapabilityObjectIdFromEnv() || undefined);
  const adminCapId = getCorridorAdminCapabilityObjectIdFromRequest(request, body) ?? undefined;
  const requestId = getOrCreateRequestId(request);
  return {
    ...(appCapId ? { corridorCapabilityObjectId: appCapId } : {}),
    ...(adminCapId ? { corridorAdminCapabilityObjectId: adminCapId } : {}),
    ...(requestId ? { headers: { 'X-Request-Id': requestId } } : {}),
    ...extra,
  };
}

function objectIdFromContract(...baseKeys: string[]): string {
  const config = getConfig();
  const raw = pickNetworked(getContractConfig(config.sui.network), config.sui.network, ...baseKeys).trim();
  return raw.startsWith('0x') ? raw : '';
}

/**
 * Catalog build overrides.
 * Game sends the app object-graph ids from config/contracts.<network>.json.
 * Do not send catalogPackageId (a game package id makes the platform look up a provisions module that is not there).
 * Catalog build requires CorridorAdminCap only (Move expects &CorridorAdminCap). We do not fall back to CorridorCap
 * (CORRIDOR_CAPABILITY_OBJECT_ID_*) here—using a CorridorCap object ID causes TypeMismatch on arg 0.
 */
export function getCatalogBuildOverrides(): {
  catalogPackageId?: string;
  catalogRegistryId?: string;
  catalogAdminCapId?: string;
  ecosystemObjectId?: string;
  appObjectId?: string;
  provisionsCatalogObjectId?: string;
} {
  const capId = (getCorridorAdminCapabilityObjectIdFromEnv() || getConfig().contracts.appAdminCapId || getConfig().contracts.provisionsAdminCap || '').trim();
  const ecosystemObjectId = objectIdFromContract('ECOSYSTEM_OBJECT_ID');
  const appObjectId = objectIdFromContract('APP_OBJECT_ID');
  const provisionsCatalogObjectId = objectIdFromContract('PROVISIONS_REGISTRY_ID');
  if (!capId || !capId.startsWith('0x')) {
    return { ecosystemObjectId, appObjectId, provisionsCatalogObjectId };
  }
  return { catalogAdminCapId: capId, ecosystemObjectId, appObjectId, provisionsCatalogObjectId };
}

/** Object-graph ids for Provisions catalog writes. */
export function catalogObjectGraphParams(overrides: {
  ecosystemObjectId?: string;
  appObjectId?: string;
  provisionsCatalogObjectId?: string;
}): {
  ecosystemObjectId?: string;
  appObjectId?: string;
  provisionsCatalogObjectId?: string;
} {
  return {
    ...(overrides.ecosystemObjectId?.startsWith('0x') ? { ecosystemObjectId: overrides.ecosystemObjectId } : {}),
    ...(overrides.appObjectId?.startsWith('0x') ? { appObjectId: overrides.appObjectId } : {}),
    ...(overrides.provisionsCatalogObjectId?.startsWith('0x') ? { provisionsCatalogObjectId: overrides.provisionsCatalogObjectId } : {}),
  };
}

type ReservoirStatusShape = {
  success: boolean;
  hasPass?: boolean;
  balance?: number;
  gamesRemaining?: number;
  isActive?: boolean;
  packType?: number;
  ticketCount?: number;
  itemCount?: number;
  error?: string;
};

export function mergeTicketUnitsIntoReservoirStatus(
  status: ReservoirStatusShape,
  ticketUnits: { success: boolean; tickets?: Array<unknown>; error?: string }
): void {
  if (!ticketUnits.success || !Array.isArray(ticketUnits.tickets)) return;
  const unitsCount = ticketUnits.tickets.length;
  const reportedCount =
    typeof status.ticketCount === 'number'
      ? status.ticketCount
      : typeof status.itemCount === 'number'
        ? status.itemCount
        : 0;
  status.ticketCount = Math.max(reportedCount, unitsCount);
  console.log('[TICKET-FLOW] merge ticket-units into reservoir status', {
    unitsCount,
    reportedCount,
    finalTicketCount: status.ticketCount,
  });
}

/**
 * Parallel reservoir + ticket-units (+ optional holdings) for menu/store batching.
 * Holdings failure is non-fatal (returns success: false shape).
 */
export async function fetchReservoirBundleFromPlatform(
  playerAddress: string,
  options?: CallPlatformBackendOptions & { includeHoldings?: boolean }
): Promise<{
  reservoir: ReservoirStatusShape;
  ticketUnits: { success: boolean; tickets?: Array<unknown>; error?: string };
  holdings?: { success: boolean; address?: string; inventory?: Record<string, number>; error?: string };
}> {
  const { includeHoldings, ...rest } = options ?? {};
  const { readAppHoldings } = await import('@/lib/services/platform/reservoir/wallet-holdings');
  const { availableTickets, readPlayerTickets } = await import('@/lib/services/platform/reservoir/ticket-units');
  const [read, ticketRead] = await Promise.all([
    readAppHoldings(playerAddress, rest).catch((err) => ({
      success: false as const,
      holdingsObjectId: null,
      inventory: {} as Record<string, number>,
      credits: 0,
      tickets: 0,
      error: err instanceof Error ? err.message : String(err),
    })),
    readPlayerTickets(playerAddress, rest).catch((err) => ({
      success: false as const,
      tickets: [] as Awaited<ReturnType<typeof readPlayerTickets>>['tickets'],
      holdingsObjectId: null,
      error: err instanceof Error ? err.message : String(err),
    })),
  ]);
  const openTickets = ticketRead.success ? availableTickets(ticketRead.tickets) : [];
  const reservoir: ReservoirStatusShape = read.success
    ? {
        success: true,
        hasPass: read.credits > 0,
        balance: read.credits,
        gamesRemaining: read.credits,
        isActive: read.credits > 0,
        ticketCount: openTickets.length,
      }
    : { success: false, error: read.error };
  const ticketUnits = {
    success: ticketRead.success,
    tickets: openTickets,
    error: ticketRead.success ? undefined : ticketRead.error,
  };
  const holdings = includeHoldings
    ? {
        success: read.success,
        address: playerAddress,
        inventory: read.inventory,
        error: read.error,
      }
    : undefined;
  return { reservoir, ticketUnits, holdings };
}

type GamePassStatusResult = {
  success: boolean;
  credits?: number;
  tickets?: number;
  hasPass?: boolean;
  gamesRemaining?: number;
  isActive?: boolean;
  ticketCount?: number;
  error?: string;
};

function readPlayerSideCacheTtlMs(envName: string, fallback: number): number {
  const raw = typeof process !== 'undefined' ? process.env[envName] : undefined;
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Shared default for Hydroscope stats + game pass in-memory cache (milliseconds). */
const PLAYER_STATS_CACHE_TTL_MS = readPlayerSideCacheTtlMs('PLAYER_HYDROSCOPE_STATS_CACHE_TTL_MS', 30_000);
const PLAYER_GAME_PASS_CACHE_TTL_MS = readPlayerSideCacheTtlMs('PLAYER_GAME_PASS_CACHE_TTL_MS', PLAYER_STATS_CACHE_TTL_MS);

type GamePassCacheState = {
  byKey: Map<string, { at: number; value: GamePassStatusResult }>;
  inflight: Map<string, { generation: number; promise: Promise<GamePassStatusResult> }>;
  generation: Map<string, number>;
};

const GAME_PASS_CACHE_SLOT = '__shooterPlayerGamePassCache';

function gamePassCacheState(): GamePassCacheState {
  const slot = globalThis as typeof globalThis & { [GAME_PASS_CACHE_SLOT]?: GamePassCacheState };
  if (!slot[GAME_PASS_CACHE_SLOT]) {
    slot[GAME_PASS_CACHE_SLOT] = {
      byKey: new Map(),
      inflight: new Map(),
      generation: new Map(),
    };
  }
  return slot[GAME_PASS_CACHE_SLOT];
}

const playerGamePassCacheByKey = gamePassCacheState().byKey;
const playerGamePassInflightByKey = gamePassCacheState().inflight;
const playerGamePassGenerationByAddress = gamePassCacheState().generation;

function gamePassCacheKey(address: string): string {
  const cap = getCorridorCapabilityObjectIdFromEnv() ?? '';
  return `${address.trim().toLowerCase()}|${cap}`;
}

export function readStoredGamePass(address: string): GamePassStatusResult | null {
  return playerGamePassCacheByKey.get(gamePassCacheKey(address))?.value ?? null;
}

export function storeGamePassStatus(address: string, value: GamePassStatusResult): void {
  playerGamePassCacheByKey.set(gamePassCacheKey(address), { at: Date.now(), value });
}

export function invalidatePlayerGamePassCacheForAddress(address: string): void {
  const normalized = address.toLowerCase();
  const prefix = `${normalized}|`;
  const holdings = (globalThis as typeof globalThis & {
    __shooterAppHoldingsRead?: {
      stored: Map<string, unknown>;
      readInflight: Map<string, unknown>;
      bagInflight: Map<string, unknown>;
    };
  }).__shooterAppHoldingsRead;
  holdings?.stored.delete(normalized);
  holdings?.readInflight.delete(normalized);
  holdings?.bagInflight.delete(normalized);
  playerGamePassGenerationByAddress.set(normalized, (playerGamePassGenerationByAddress.get(normalized) ?? 0) + 1);
  for (const k of playerGamePassCacheByKey.keys()) {
    if (k.startsWith(prefix)) playerGamePassCacheByKey.delete(k);
  }
}

async function fetchGamePassStatusUncached(
  playerAddress: string,
  options?: CallPlatformBackendOptions
): Promise<GamePassStatusResult> {
  const rest = options ?? {};
  const { readAppHoldings } = await import('@/lib/services/platform/reservoir/wallet-holdings');
  const { availableTickets, readPlayerTickets } = await import('@/lib/services/platform/reservoir/ticket-units');
  const [holdings, ticketRead] = await Promise.all([
    readAppHoldings(playerAddress, rest),
    readPlayerTickets(playerAddress, rest),
  ]);
  if (!holdings.success) {
    return { success: false, error: holdings.error ?? 'Failed to read wallet holdings' };
  }
  const credits = holdings.credits;
  const tickets = ticketRead.success ? availableTickets(ticketRead.tickets).length : 0;
  if (!ticketRead.success) {
    console.warn('[TICKET-FLOW] platform getGamePassStatus: ticket read failed; returning credits anyway', {
      playerAddress: playerAddress.slice(0, 10) + '...',
      error: ticketRead.error,
    });
  }
  console.log('[TICKET-FLOW] platform getGamePassStatus: app wallet holdings', {
    playerAddress: playerAddress.slice(0, 10) + '...',
    holdingsObjectId: holdings.holdingsObjectId,
    inventoryKeys: Object.keys(holdings.inventory ?? {}),
    credits,
    tickets,
  });
  return {
    success: true,
    credits,
    tickets,
    hasPass: credits > 0,
    gamesRemaining: credits,
    isActive: credits > 0,
    ticketCount: tickets,
  };
}

/**
 * Game Pass API Client
 * Provides methods to call platform backend game pass APIs
 */
export const platformGamePassClient = {
  /**
   * Get game pass status for a player.
   * Pass options.ecosystemId for multi-ecosystem (sends X-Ecosystem-Id and uses that ecosystem's API key).
   * Cached per address + corridor (same TTL as Hydroscope stats; see PLAYER_GAME_PASS_CACHE_TTL_MS).
   */
  async getGamePassStatus(playerAddress: string, options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    credits?: number;
    tickets?: number;
    hasPass?: boolean;
    gamesRemaining?: number;
    isActive?: boolean;
    ticketCount?: number;
    error?: string;
  }> {
    const rest = options ?? {};
    const effCap =
      rest.corridorCapabilityObjectId ??
      getCorridorCapabilityObjectIdFromEnv() ??
      '';
    const addressKey = playerAddress.toLowerCase();
    const key = `${addressKey}|${effCap}`;
    const generation = playerGamePassGenerationByAddress.get(addressKey) ?? 0;
    const cached = playerGamePassCacheByKey.get(key);
    if (cached) return { ...cached.value };

    const existing = playerGamePassInflightByKey.get(key);
    if (existing && existing.generation === generation) return existing.promise;

    const promise = fetchGamePassStatusUncached(playerAddress, options)
      .then((mapped) => {
        if (mapped.success && (playerGamePassGenerationByAddress.get(addressKey) ?? 0) === generation) {
          playerGamePassCacheByKey.set(key, { at: Date.now(), value: mapped });
        }
        return mapped;
      })
      .finally(() => {
        const current = playerGamePassInflightByKey.get(key);
        if (current?.promise === promise) playerGamePassInflightByKey.delete(key);
      });

    playerGamePassInflightByKey.set(key, { generation, promise });
    return promise;
  },

  /**
   * App-scope wallet bags. Platform lists PlayerHoldingsV2 when the ecosystem object graph is configured.
   * Identity is the corridor cap. Pass scanCursor when the previous page set truncated.
   */
  async listPlayers(
    options?: CallPlatformBackendOptions & { offset?: number; limit?: number; scanCursor?: string }
  ): Promise<{
    success: boolean;
    players?: Array<{
      address: string;
      gamesRemaining?: number;
      isActive?: boolean;
      packType?: number;
      ticketCount?: number;
      holdingsObjectIds?: string[];
    }>;
    totalCount?: number;
    matchCount?: number;
    scannedObjects?: number;
    truncated?: boolean;
    nextScanCursor?: string | null;
    source?: string;
    message?: string;
    error?: string;
  }> {
    const { offset, limit, scanCursor, ...rest } = options ?? {};
    const q = new URLSearchParams();
    if (offset != null && Number.isFinite(offset)) q.set('offset', String(Math.max(0, offset)));
    if (limit != null && Number.isFinite(limit)) q.set('limit', String(Math.max(1, limit)));
    if (scanCursor?.trim()) q.set('scanCursor', scanCursor.trim());
    const path = q.toString() ? `api/admin/reservoir/list-players?${q.toString()}` : 'api/admin/reservoir/list-players';
    return callPlatformBackend(path, {
      method: 'GET',
      ...rest,
    });
  },

  /**
   * Admin: Add credits on the player's app-bound wallet bag.
   */
  async adminAddCredits(playerAddress: string, amount: number, options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    digest?: string;
    gamesRemaining?: number;
    transactionBytesBase64?: string;
    message?: string;
    error?: string;
  }> {
    const { executeAppFungibleChange } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    return executeAppFungibleChange({
      playerAddress,
      unitKey: 'credits',
      amount,
      direction: 'fund',
      actionRef: `admin-add-credits:${Date.now()}`,
      options,
    });
  },

  /**
   * Admin: Set credits to a specific amount by funding or consuming the delta.
   */
  async adminSetCredits(playerAddress: string, amount: number, options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    digest?: string;
    gamesRemaining?: number;
    transactionBytesBase64?: string;
    message?: string;
    error?: string;
  }> {
    const { readAppHoldings, executeAppFungibleChange } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const read = await readAppHoldings(playerAddress, options);
    if (!read.success) return { success: false, error: read.error };
    const want = Math.floor(amount);
    const delta = want - read.credits;
    if (delta === 0) return { success: true, gamesRemaining: read.credits };
    return executeAppFungibleChange({
      playerAddress,
      unitKey: 'credits',
      amount: Math.abs(delta),
      direction: delta > 0 ? 'fund' : 'consume',
      actionRef: `admin-set-credits:${Date.now()}`,
      options,
    });
  },

  /**
   * Admin: Remove credits from the player's app-bound wallet bag.
   */
  async adminRemoveCredits(playerAddress: string, amount: number, options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    digest?: string;
    gamesRemaining?: number;
    transactionBytesBase64?: string;
    message?: string;
    error?: string;
  }> {
    const { executeAppFungibleChange } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    return executeAppFungibleChange({
      playerAddress,
      unitKey: 'credits',
      amount,
      direction: 'consume',
      actionRef: `admin-remove-credits:${Date.now()}`,
      options,
    });
  },

  /**
   * Build unsigned credit-pack checkout via Channel (`store-cart-purchase`).
   * Pass options.ecosystemId for multi-ecosystem. Returns first transaction from batch.
   */
  async buildPurchasePackTransaction(
    playerAddress: string,
    creditsAmount: number,
    priceUsdCents: number,
    paymentToken: 'SUI' | 'MEWS' | 'USDC',
    options?: CallPlatformBackendOptions & { badgeDiscount?: number; packType?: number; totalTokenAmount?: string }
  ): Promise<{
    success: boolean;
    transaction?: string;
    gasEstimate?: string;
    totalUSD?: string;
    originalTotalUSD?: string;
    discountApplied?: number;
    totalToken?: string;
    paymentToken?: string;
    packType?: number;
    creditsAmount?: number;
    playerAddress?: string;
    error?: string;
  }> {
    const { resolveAppHoldingsObjectId } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const holdingsObjectId = await resolveAppHoldingsObjectId(playerAddress, options);
    const totalTokenAmount = options?.totalTokenAmount ?? String(priceUsdCents / 100);
    const offerId = typeof (options as { offerId?: string } | undefined)?.offerId === 'string'
      ? (options as { offerId?: string }).offerId!.trim()
      : '';
    if (!offerId) {
      return {
        success: false,
        error: 'Stockroom offerId is required. Credits and tickets are fungible unit keys granted by an offer, not a pack type.',
      };
    }
    const batchRes = await callPlatformBackend('api/channel/batch', {
      method: 'POST',
      body: JSON.stringify({
        operations: [{
          operationId: 'store-cart-purchase',
          params: {
            playerAddress,
            ...(holdingsObjectId ? { holdingsObjectId } : {}),
            ensureHoldings: true,
            allowAppExecutorSpend: true,
            custody: 'shared',
            binding: 'app',
            paymentToken,
            senderAddress: playerAddress,
            ...(typeof (options as { recipientAddress?: string } | undefined)?.recipientAddress === 'string'
              ? { recipientAddress: (options as { recipientAddress: string }).recipientAddress.trim() }
              : {}),
            fulfillmentSigner: 'app',
            appExecutorCapObjectId: getAppExecutorCapObjectIdFromEnv(),
            corridorCapabilityObjectId: getCorridorCapabilityObjectIdFromEnv(),
            tokenType: paymentToken,
            amount: totalTokenAmount,
            lines: [{ offerId, redeemCount: 1 }],
          },
        }],
      }),
      ...options,
    }) as {
      success?: boolean;
      transactions?: string[];
      errors?: string[];
      gasEstimateMist?: number;
      phase?: string;
      message?: string;
    };
    if (!batchRes.success || !batchRes.transactions?.length) {
      return { success: false, error: batchRes.errors?.[0] ?? 'Build failed' };
    }
    if (batchRes.phase === 'create-holdings') {
      return {
        success: false,
        error:
          batchRes.message ||
          'Play wallet required: sign create-holdings (retry purchase with ensureHoldings), then checkout again.',
      };
    }
    return {
      success: true,
      transaction: batchRes.transactions[0],
      gasEstimate: batchRes.gasEstimateMist?.toString(),
      creditsAmount,
      playerAddress,
      paymentToken,
    };
  },

  /**
   * Spend a fungible unit on the player's app-bound wallet bag. The app executor signs.
   */
  async consumeBalance(
    playerAddress: string,
    amount: number,
    balanceKey: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    digest?: string;
    transactionBytesBase64?: string;
    transactionBytes?: string;
    message?: string;
    balance?: number;
    playerAddress?: string;
    error?: string;
  }> {
    const { executeAppFungibleChange } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const res = await executeAppFungibleChange({
      playerAddress,
      unitKey: balanceKey,
      amount,
      direction: 'consume',
      actionRef: `consume-balance:${balanceKey}:${Date.now()}`,
      options,
    });
    return { ...res, playerAddress };
  },

  /**
   * Admin: Mint unique tickets. One metadata blob is copied onto each new unit.
   */
  async adminAddTickets(
    playerAddress: string,
    quantity: number,
    valuePerTicketUsdCents?: number,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; digest?: string; transactionBytesBase64?: string; message?: string; error?: string }> {
    const { mintAppUniqueUnits } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const { encodeTicketMetadata, TICKET_UNIT_KEY } = await import('@/lib/services/platform/reservoir/ticket-units');
    return mintAppUniqueUnits({
      playerAddress,
      unitKey: TICKET_UNIT_KEY,
      quantity,
      metadata: encodeTicketMetadata({
        valuePaidUsdCents: valuePerTicketUsdCents ?? 0,
        purchasedAt: Math.floor(Date.now() / 1000),
      }),
      options,
    });
  },

  /**
   * Admin: Consume one unique ticket by its unit id.
   */
  async adminRemoveTicket(
    playerAddress: string,
    unitId: number,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; digest?: string; transactionBytesBase64?: string; message?: string; error?: string }> {
    const { consumeAppUniqueUnit } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const { TICKET_UNIT_KEY } = await import('@/lib/services/platform/reservoir/ticket-units');
    return consumeAppUniqueUnit({
      playerAddress,
      unitKey: TICKET_UNIT_KEY,
      unitId,
      actionRef: `admin-remove-ticket:${unitId}:${Date.now()}`,
      options,
    });
  },

  /**
   * Admin: Move the fungible ticket count to correctCount by funding or consuming the delta.
   */
  async fixTickets(
    playerAddress: string,
    correctCount: number,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; digest?: string; error?: string }> {
    const { mintAppUniqueUnits, consumeAppUniqueUnit } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const { availableTickets, encodeTicketMetadata, readPlayerTickets, TICKET_UNIT_KEY } = await import(
      '@/lib/services/platform/reservoir/ticket-units'
    );
    const read = await readPlayerTickets(playerAddress, options);
    if (!read.success) return { success: false, error: read.error };
    const have = availableTickets(read.tickets);
    const want = Math.max(0, Math.floor(correctCount));
    const delta = want - have.length;
    if (delta === 0) return { success: true };
    if (delta > 0) {
      return mintAppUniqueUnits({
        playerAddress,
        unitKey: TICKET_UNIT_KEY,
        quantity: delta,
        metadata: encodeTicketMetadata({ valuePaidUsdCents: 0, purchasedAt: Math.floor(Date.now() / 1000) }),
        options,
      });
    }
    const extras = [...have].sort((a, b) => a.valuePaidUsdCents - b.valuePaidUsdCents).slice(0, -delta);
    let digest: string | undefined;
    for (const ticket of extras) {
      const consumed = await consumeAppUniqueUnit({
        playerAddress,
        unitKey: TICKET_UNIT_KEY,
        unitId: ticket.unitId,
        actionRef: `admin-fix-ticket:${ticket.unitId}:${Date.now()}`,
        options,
      });
      if (!consumed.success) return { success: false, error: consumed.error, digest };
      digest = consumed.digest;
    }
    return { success: true, digest };
  },

  /**
   * Get reservoir status for a player (balance, itemCount).
   */
  async getReservoirStatus(
    playerAddress: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; hasPass?: boolean; balance?: number; isActive?: boolean; itemCount?: number; error?: string }> {
    const { readAppHoldings } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const read = await readAppHoldings(playerAddress, options);
    if (!read.success) return { success: false, error: read.error };
    return {
      success: true,
      hasPass: read.credits > 0,
      balance: read.credits,
      isActive: read.credits > 0,
      itemCount: read.tickets,
    };
  },

  /**
   * Unconsumed unique tickets. Each row is one unit and its metadata.
   */
  async getAvailableTicketUnits(
    playerAddress: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    tickets?: Array<{
      ticketId: number;
      unitId: number;
      valuePaidUsdCents: number;
      purchasedAt?: number;
      metadata: string;
      data: Record<string, unknown>;
    }>;
    error?: string;
  }> {
    const { availableTickets, readPlayerTickets } = await import('@/lib/services/platform/reservoir/ticket-units');
    const read = await readPlayerTickets(playerAddress, options);
    if (!read.success) return { success: false, error: read.error };
    return {
      success: true,
      tickets: availableTickets(read.tickets).map((t) => ({
        ticketId: t.unitId,
        unitId: t.unitId,
        valuePaidUsdCents: t.valuePaidUsdCents,
        purchasedAt: t.purchasedAt,
        metadata: t.metadata,
        data: t.data,
      })),
    };
  },
};

/**
 * Events API Client
 * List events (tournaments) from platform; platform has PLATFORM_WALLET for app registry.
 */
export const platformEventsClient = {
  /**
   * Get a single event by object ID. Use to obtain vaultId (event.poolVault?.vaultId or event.metadata?.vaultId) for Glacier calls.
   */
  async getEvent(
    eventObjectId: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; event?: any; error?: string }> {
    return callPlatformBackend(`api/station/${eventObjectId}`, {
      method: 'GET',
      ...options,
    });
  },

  /**
   * Get events for an app (used by game to list tournaments without needing platform wallet in game backend).
   * Does not include past events; use getPastEvents for those to reduce load.
   *
   * Platform Station has separate upcoming vs active tables; pass `status` to target the table explicitly.
   * - status=upcoming → upcoming_events table
   * - status=active   → active_events table
   * - status=all/omit → both (upcoming + active)
   */
  /**
   * Get events. Identity from corridor cap (no appId/ecosystemId).
   */
  async getEvents(
    params?: { status?: 'upcoming' | 'active' | 'all' } & CallPlatformBackendOptions
  ): Promise<{ success: boolean; events?: any[]; error?: string }> {
    const status = params?.status;
    const q = new URLSearchParams();
    q.set('scope', 'app');
    if (status && status !== 'all') q.set('status', status);
    const path = `api/station?${q.toString()}`;
    return callPlatformBackend(path, {
      method: 'GET',
      ...params,
    });
  },

  async getUpcomingEvents(
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; events?: any[]; error?: string }> {
    return this.getEvents({ status: 'upcoming', ...(options ?? {}) });
  },

  async getActiveEvents(
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; events?: any[]; error?: string }> {
    return this.getEvents({ status: 'active', ...(options ?? {}) });
  },

  /**
   * Open-list events past end + grace that nobody has advanced yet (computed `ended`).
   * The app lifecycle cycle submits the public advance for these (E28).
   */
  async getEventsDueForAdvance(
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; events?: any[]; error?: string }> {
    const q = new URLSearchParams();
    q.set('scope', 'app');
    q.set('status', 'due');
    return callPlatformBackend(`api/station?${q.toString()}`, { method: 'GET', ...options });
  },

  /**
   * Pending list: ended past grace, rewards not yet distributed. Fails closed when the app did not enable
   * the pending list at Station root create (listFlags).
   */
  async getPendingEvents(
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; events?: any[]; error?: string }> {
    const q = new URLSearchParams();
    q.set('scope', 'app');
    q.set('status', 'pending');
    return callPlatformBackend(`api/station?${q.toString()}`, { method: 'GET', ...options });
  },

  /**
   * Events this player entered on the app Station root, including ended ones.
   * Platform reads that player's index. It does not scan the open list.
   */
  async getPlayerEnteredEvents(
    playerAddress: string,
    page?: { cursor?: string | null; limit?: number },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    events?: any[];
    enteredCount?: number;
    nextCursor?: string | null;
    error?: string;
  }> {
    const q = new URLSearchParams();
    q.set('scope', 'app');
    q.set('playerAddress', playerAddress);
    q.set('limit', String(Math.min(Math.max(page?.limit ?? 200, 1), 200)));
    if (page?.cursor) q.set('cursor', page.cursor);
    return callPlatformBackend(`api/station/entered?${q.toString()}`, { method: 'GET', ...options });
  },

  /**
   * Get past events (pending + done lists the app enabled). Identity from corridor cap.
   */
  async getPastEvents(
    limit: number = 50,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; events?: any[]; error?: string }> {
    return callPlatformBackend(
      `api/station/past?limit=${Math.min(Math.max(1, limit), 200)}&scope=app`,
      { method: 'GET', ...options }
    );
  },

  /**
   * Get event entries (participants who entered). Platform API: GET api/station/[id]/entries.
   */
  async getEventEntries(
    eventObjectId: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; entries?: Array<{ participantAddress?: string; enteredAt?: number; entryData?: Record<string, unknown>; participant?: string }>; error?: string }> {
    return callPlatformBackend(`api/station/${eventObjectId}/entries`, {
      method: 'GET',
      ...options,
    });
  },

  /**
   * Get event submissions. Platform API: GET api/station/[id]/submissions.
   */
  async getSubmissions(
    eventObjectId: string,
    options?: CallPlatformBackendOptions & { includeRuns?: boolean }
  ): Promise<{ success: boolean; submissions?: Array<{ participant: string; submissionData?: Record<string, unknown>; submittedAt?: number; source?: 'slot' | 'run'; runId?: number }>; error?: string }> {
    const includeRuns = options?.includeRuns === true;
    const { includeRuns: _omit, ...callOptions } = options ?? {};
    void _omit;
    return callPlatformBackend(
      `api/station/${eventObjectId}/submissions${includeRuns ? '?runs=1' : ''}`,
      {
        method: 'GET',
        ...callOptions,
      }
    );
  },

  /**
   * Prepare reward distribution for an ended event (leaderboard, rewards, vaultReleaseParams or closeVaultEmpty, item/credit tx(s)).
   * Sustain API. When vaultReleaseParams is present, call executeVaultRelease; when closeVaultEmpty is present, call glacier-release-vault-empty; then sign/submit transactions; then markRewardsDistributed.
   */
  async prepareDistribution(
    eventObjectId: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    event?: any;
    leaderboard?: any[];
    rewards?: any[];
    transactions?: Array<{ type: string; bytesBase64: string; recipientAddress: string; tokenType?: string; tokenAmount?: string; itemCount?: number; credits?: number }>;
    payerAddress?: string;
    vaultReleaseParams?: { vaultId: string; recipients: string[]; amounts: string[]; coinType: string; coinTypeId?: string };
    /** When vault has no balance: close via glacier-release-vault-empty. */
    closeVaultEmpty?: { vaultId: string; coinTypeId: string };
    message?: string;
    error?: string;
  }> {
    return callPlatformBackend(`api/sustain/events/${eventObjectId}/prepare-distribution`, {
      method: 'POST',
      body: JSON.stringify({}),
      ...options,
    });
  },

  /**
   * Build distribution tx(s) for an event (prepare + vault release or close empty + sustain). Platform does prepare and Channel build; game signs and submits, then calls markRewardsDistributed.
   * Use this for manual distribution to centralize build logic on the platform.
   */
  async buildDistribution(
    eventObjectId: string,
    options?: CallPlatformBackendOptions & {
      adminWalletAddress?: string;
      corridorAdminCapId?: string;
      /** Player address → app PlayerHoldingsV2. Required for credit and item rewards. */
      holdingsObjectIdByRecipient?: Record<string, string>;
      /** Shooter rule forwarded when the event does not already store one. */
      minUniqueParticipants?: number;
      /** Percent of the recorded creation fee to pay back on a refund. The ante returns in full. */
      creationFeeRefundPercent?: number;
      /** Tickets released in the same Glacier transaction as the coin payout. */
      uniqueReleases?: Array<{ vaultId: string; unitKey: string; unitId: number; recipient: string }>;
    }
  ): Promise<{
    success: boolean;
    eventObjectId?: string;
    transactions?: string[];
    /** True when creator was paid from pool (Phase 3). Skip separate distributeCreatorReward. */
    creatorPaidFromPool?: boolean;
    /** True when pool vault has no unpaid balance (or no vault). */
    vaultSettled?: boolean;
    /** True when mark-complete with zero payout txs is legal. */
    allowMarkWithoutPayoutTxs?: boolean;
    message?: string;
    error?: string;
  }> {
    const {
      holdingsObjectIdByRecipient,
      adminWalletAddress,
      corridorAdminCapId,
      minUniqueParticipants,
      creationFeeRefundPercent,
      uniqueReleases,
      ...callOptions
    } = options ?? {};
    const body: {
      adminWalletAddress?: string;
      corridorAdminCapId?: string;
      holdingsObjectIdByRecipient?: Record<string, string>;
      minUniqueParticipants?: number;
      creationFeeRefundPercent?: number;
      uniqueReleases?: Array<{ vaultId: string; unitKey: string; unitId: number; recipient: string }>;
    } = {};
    if (adminWalletAddress?.startsWith('0x')) {
      body.adminWalletAddress = adminWalletAddress;
    }
    if (corridorAdminCapId?.startsWith('0x')) {
      body.corridorAdminCapId = corridorAdminCapId;
    }
    if (holdingsObjectIdByRecipient && Object.keys(holdingsObjectIdByRecipient).length > 0) {
      body.holdingsObjectIdByRecipient = holdingsObjectIdByRecipient;
    }
    if (typeof minUniqueParticipants === 'number' && Number.isFinite(minUniqueParticipants)) {
      body.minUniqueParticipants = Math.floor(minUniqueParticipants);
    }
    if (
      typeof creationFeeRefundPercent === 'number' &&
      Number.isFinite(creationFeeRefundPercent) &&
      creationFeeRefundPercent >= 0 &&
      creationFeeRefundPercent <= 100
    ) {
      body.creationFeeRefundPercent = Math.floor(creationFeeRefundPercent);
    }
    if (uniqueReleases?.length) {
      body.uniqueReleases = uniqueReleases;
    }
    return callPlatformBackend(`api/sustain/events/${eventObjectId}/distribute-build`, {
      method: 'POST',
      body: JSON.stringify(body),
      ...callOptions,
    });
  },

  /**
   * Get distribution state for an event (Phase 4). Returns state, retryCount, lastError, digests, etc.
   */
  async getDistributionStatus(
    eventObjectId: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    eventObjectId?: string;
    distribution?: { state: string; retryCount: number; lastError?: string; updatedAt: number; completedAt?: number; digests?: string[] } | null;
    error?: string;
  }> {
    return callPlatformBackend(`api/sustain/events/${eventObjectId}/distribution-status`, {
      method: 'GET',
      ...options,
    });
  },

  /**
   * Report that distribution completed successfully (Phase 4). Call after sign, execute, markRewardsDistributed.
   */
  async reportDistributionComplete(
    eventObjectId: string,
    params?: { digests?: string[] },
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; distribution?: unknown; error?: string }> {
    return callPlatformBackend(`api/sustain/events/${eventObjectId}/distribution-complete`, {
      method: 'POST',
      body: JSON.stringify(params ?? {}),
      ...options,
    });
  },

  /**
   * Report that distribution failed (Phase 4). Call when sign/execute/mark fails after build succeeded.
   */
  async reportDistributionFailed(
    eventObjectId: string,
    params: { error: string },
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; distribution?: unknown; error?: string }> {
    return callPlatformBackend(`api/sustain/events/${eventObjectId}/distribution-failed`, {
      method: 'POST',
      body: JSON.stringify(params),
      ...options,
    });
  },

  /**
   * Clear distribution failure: reset retryCount to 0 and set state to SCHEDULED so the app lifecycle cycle picks it up again.
   */
  async retryDistribution(
    eventObjectId: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; distribution?: unknown; error?: string }> {
    return callPlatformBackend(`api/sustain/events/${eventObjectId}/distribution-retry`, {
      method: 'POST',
      body: JSON.stringify({}),
      ...options,
    });
  },

  /**
   * Get per-event distribution overrides (override_auto_distribute, override_grace_period_ms).
   */
  async getDistributionOverrides(
    eventObjectId: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    override_auto_distribute?: boolean;
    override_grace_period_ms?: number;
    error?: string;
  }> {
    return callPlatformBackend(`api/sustain/events/${eventObjectId}/distribution-overrides`, {
      method: 'GET',
      ...options,
    });
  },

  /**
   * Set per-event distribution overrides. Partial update (only sent fields are updated).
   */
  async setDistributionOverrides(
    eventObjectId: string,
    body: { override_auto_distribute?: boolean; override_grace_period_ms?: number },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    override_auto_distribute?: boolean;
    override_grace_period_ms?: number;
    error?: string;
  }> {
    return callPlatformBackend(`api/sustain/events/${eventObjectId}/distribution-overrides`, {
      method: 'POST',
      body: JSON.stringify(body),
      ...options,
    });
  },

  /**
   * Execute vault release via Glacier: build (returns unsigned tx for game to sign) or execute (submits game-signed tx).
   * Gets vaultId and recipients/amounts from prepareDistribution; then calls Glacier POST /api/glacier/[vaultId]/release-distribute.
   * X-Corridor-Admin-Capability-Object-Id required (from contract config: CORRIDOR_ADMIN_CAP_OBJECT_ID_*).
   */
  async executeVaultRelease(
    eventObjectId: string,
    params: { senderAddress?: string; signedTransactionBlock?: string; signature?: string },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transaction?: string;
    digest?: string;
    message?: string;
    error?: string;
  }> {
    const opts = {
      ...options,
      corridorAdminCapabilityObjectId: options?.corridorAdminCapabilityObjectId ?? getCorridorAdminCapabilityObjectIdFromEnv(),
    };
    if (params.signedTransactionBlock && params.signature) {
      const prep = await this.prepareDistribution(eventObjectId, opts);
      if (!prep.success || !prep.vaultReleaseParams?.vaultId) {
        return { success: false, error: prep.error ?? 'prepare-distribution failed or no vaultReleaseParams' };
      }
      const vaultId = prep.vaultReleaseParams.vaultId;
      return callPlatformBackend(`api/glacier/${vaultId}/release-distribute`, {
        method: 'POST',
        body: JSON.stringify({
          signedTransactionBlock: params.signedTransactionBlock,
          signature: params.signature,
        }),
        ...opts,
      });
    }
    const prep = await this.prepareDistribution(eventObjectId, opts);
    if (!prep.success || !prep.vaultReleaseParams) {
      return { success: false, error: prep.error ?? 'prepare-distribution failed or no vaultReleaseParams' };
    }
    const { vaultId, recipients, amounts, coinTypeId } = prep.vaultReleaseParams;
    const coinType = coinTypeId ?? prep.vaultReleaseParams.coinType;
    if (!vaultId || !recipients?.length || !amounts?.length || !coinType) {
      return { success: false, error: 'vaultReleaseParams missing vaultId, recipients, amounts, or coinTypeId' };
    }
    const res = await callPlatformBackend<{ success: boolean; transactionBytesBase64?: string; transaction?: string; digest?: string; message?: string; error?: string }>(
      `api/glacier/${vaultId}/release-distribute`,
      {
        method: 'POST',
        body: JSON.stringify({
          senderAddress: params.senderAddress,
          recipients,
          amounts,
          coinTypeId: coinType,
          ...(opts.corridorAdminCapabilityObjectId ? { corridorAdminCapabilityObjectId: opts.corridorAdminCapabilityObjectId } : {}),
        }),
        ...opts,
      }
    );
    return { ...res, transaction: res.transactionBytesBase64 ?? res.transaction };
  },

  /**
   * Mark that rewards have been distributed for this event (on-chain, Sustain Rain status). Call after vault release and item/credit txs are done.
   * The platform operator signs this. The game does not hold HarborMasterCap.
   * Aqueduct Platform: POST /api/sustain/events/[id]/mark-distribution-complete
   */
  async markRewardsDistributed(
    eventObjectId: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; digest?: string; message?: string; error?: string }> {
    return callPlatformBackend(`api/sustain/events/${eventObjectId}/mark-distribution-complete`, {
      method: 'POST',
      body: JSON.stringify({}),
      ...options,
    });
  },

  /**
   * Cancel an event (before start, no participants). Platform admin signs.
   */
  async cancelEvent(
    eventObjectId: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; digest?: string; message?: string; error?: string }> {
    return callPlatformBackend(`api/station/${eventObjectId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
      ...options,
    });
  },
};

/**
 * Tournament API Client
 * Provides methods to call platform backend tournament APIs
 */
export const platformTournamentClient = {
  /**
   * Get tournament creation fee from the platform. Platform performs on-chain lookup (Sonar) and returns MIST.
   * Call this first when user clicks create.
   */
  async getTournamentFee(
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; tournamentCreationFeeMist?: number; error?: string }> {
    const res = await callPlatformBackend<{
      success: boolean;
      regattaEventFeeMist?: number;
      error?: string;
    }>('api/regatta/event-fee', { method: 'GET', ...options });
    return {
      success: res.success,
      tournamentCreationFeeMist: res.regattaEventFeeMist,
      error: res.error,
    };
  },

  /**
   * Get vault creation fee from the platform. Platform performs on-chain lookup (Sonar) and returns MIST.
   * Call this after getTournamentFee when user clicks create.
   */
  async getVaultFee(
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; vaultCreationFeeMist?: number; error?: string }> {
    return callPlatformBackend('api/regatta/vault-fee', { method: 'GET', ...options });
  },

  /**
   * Get platform payment address and gas reserve. Use with tournament + vault fees to build total payment amount.
   */
  async getGasPaymentAddress(
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    address?: string;
    gasMist?: number;
    vaultCreationFeeMist?: number;
    tournamentCreationFeeMist?: number;
    totalMist?: number;
    error?: string;
  }> {
    return callPlatformBackend('api/regatta/gas-payment-address', {
      method: 'GET',
      ...options,
    });
  },

  /**
   * Create a tournament.
   * Multi-phase when game pays for vault+ante: transfer_ante → vault (app admin signs create_glacier_vault*) → tournament. Glacier uses single signer (CorridorAdminCap), not multisig.
   */
  async createTournament(
    params: {
      name: string;
      category: 'totalCoins' | 'longestStreak' | 'highestScore' | 'longestDistance' | 'mostBosses' | 'mostEnemies';
      /** Competition type (e.g. 'all-vs-all'). Required by platform. */
      competitionType: string;
      startTime: number;  // Unix timestamp (milliseconds)
      endTime: number;    // Unix timestamp (milliseconds)
      entryFeeTickets: number;   // Number of tournament tickets required (typically 1)
      /** Value per ticket in USD cents; when a user enters, this × entryFeeTickets is added to the pool. Required by platform. */
      ticketValueUSDCents: number;
      /** 'individual' or 'team'. Required by platform. */
      participationMode: 'individual' | 'team';
      startingAnteUSDCents?: number;  // Optional starting ante in USD cents (default: 0)
      /** Optional: raw token amount for vault+ante (e.g. MIST for SUI). When set with senderAddress, phase 1 returns vault tx. */
      startingAnteAmountRaw?: string;
      rewardToken?: 'SUI' | 'MEWS' | 'USDC';  // Optional token type for reward distribution
      /** Full Move coin type for pool vault. When set, a vault is created for the tournament. */
      rewardTokenTypeId?: string;
      rewardConfig?: any;  // Optional custom reward configuration
      /** Opaque field score submit writes. This game ranks `value`. */
      rankingConfig?: { valueKey: string; sort?: 'asc' | 'desc' };
      /** App-owned event config. Category lives here so listings can read it back. */
      config?: { category: number; categoryLabel: string };
      createdBy?: string;  // Optional creator address (defaults to admin wallet)
      createdByApiKey?: string;  // Optional API key for creator tracking
      appId?: string;  // Optional app identifier (for multi-tenant tracking)
      /** Game/app wallet that will sign and pay for vault+ante (phase 1). */
      senderAddress?: string;
      /** Phase 2: base64 signed transfer (ante) transaction. */
      signedTransactionBlock?: string;
      /** Phase 2: signature for the transfer. */
      signature?: string;
      /** Phase 3 (vault): base64 create_glacier_vault or create_glacier_vault_with_coin from platform; app admin signs (single signer). */
      vaultTransactionBlock?: string;
      /** Phase 3 (vault): app admin signature for the vault tx. */
      vaultPartialSignature?: string;
      /** Phase 3 result: vaultId created by Glacier. Must be sent back for create_event_corridor so platform doesn't rebuild another vault. */
      vaultId?: string;
      /** Phase 4 (Corridor): signed create_tournament_event_corridor tx; platform submits via Channel. */
      signedCreateEventTransactionBlock?: string;
      /** Phase 4: app admin signature for the create_event tx. */
      createEventSignature?: string;
      /** Signed SUI transfer (gas + vault + tournament fee). Platform submits via Channel (all token transfers through Channel). */
      signedGasPaymentTransactionBlock?: string;
      /** Signature for the gas payment transaction. */
      gasPaymentSignature?: string;
      /** App admin address (holds CorridorAdminCap; signs vault and event create). Required for vault pool (Glacier) in admin-created flow. */
      appAdminAddress?: string;
      /** Tournament creation fee in MIST (from GET tournament-fee). Platform uses this when performing the transaction. */
      tournamentCreationFeeMist?: number;
      /** Vault creation fee in MIST (from GET vault-fee). Platform uses this when performing the transaction. */
      vaultCreationFeeMist?: number;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    tournament?: any;
    transaction?: string;
    phase?: string;
    message?: string;
    amountRaw?: string;
    coinTypeId?: string;
    vaultId?: string;
    error?: string;
  }> {
    // Platform expects createVaultTransactionBlock + createVaultSignature for vault phase; game uses vaultTransactionBlock + vaultPartialSignature.
    const body: Record<string, unknown> = { ...params };
    if (params.vaultTransactionBlock !== undefined) body.createVaultTransactionBlock = params.vaultTransactionBlock;
    if (params.vaultPartialSignature !== undefined) body.createVaultSignature = params.vaultPartialSignature;
    const res = await callPlatformBackend<{
      success: boolean;
      tournament?: any;
      transactionBytesBase64?: string;
      transaction?: string;
      phase?: string;
      message?: string;
      amountRaw?: string;
      coinTypeId?: string;
      vaultId?: string;
      error?: string;
    }>('api/regatta/create', {
      method: 'POST',
      body: JSON.stringify(body),
      ...options,
    });
    // Normalize: platform returns transactionBytesBase64; game loop expects transaction.
    return { ...res, transaction: res.transactionBytesBase64 ?? res.transaction };
  },

  /**
   * Enter a tournament (with ticket consumption)
   */
  async enterTournament(
    params: {
      tournamentObjectId: string;
      playerAddress: string;
      /** Unique ticket unit ids to consume. */
      unitIds: number[];
      appId?: string;
      /** Included on the enter transaction. Entry is not built without these. */
      poolDepositAmountRaw?: string;
      poolDepositCoinTypeId?: string;
      corridorAdminCapId?: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    digest?: string;
    tournamentObjectId?: string;
    playerAddress?: string;
    unitIds?: number[];
    error?: string;
  }> {
    const { resolveAppHoldingsObjectId, TICKET_UNIT_KEY } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const unitIds = (params.unitIds ?? []).map((id) => Math.floor(id)).filter((id) => id > 0);
    if (unitIds.length === 0) return { success: false, error: 'At least one ticket unitId is required' };
    const { getReservoirExecutorWalletForCapOwner } = await import('@/lib/services/wallet/executor/reservoir-executor-wallet');
    const holdingsObjectId = await resolveAppHoldingsObjectId(params.playerAddress, options);
    if (!holdingsObjectId) {
      return { success: false, error: 'No app play wallet for this address. Buy a ticket so the wallet bag is created, then enter again.' };
    }
    const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
    if (!appExecutorCapObjectId.startsWith('0x')) {
      return { success: false, error: 'APP_EXECUTOR_CAP_OBJECT_ID is required for tournament entry.' };
    }
    const executor = await getReservoirExecutorWalletForCapOwner();
    const gameWalletAddress = executor.getAddress();
    const batch = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'events-enter',
            params: {
              eventObjectId: params.tournamentObjectId,
              participantAddress: params.playerAddress,
              playerAddress: params.playerAddress,
              holdingsObjectId,
              appExecutorCapObjectId,
              corridorCapabilityObjectId: getCorridorCapabilityObjectIdFromEnv(),
              gasOwnerAddress: gameWalletAddress,
              poolDepositAmountRaw: params.poolDepositAmountRaw,
              poolDepositCoinTypeId: params.poolDepositCoinTypeId,
              corridorAdminCapId: params.corridorAdminCapId,
              spends: unitIds.map((unitId, index) => ({
                id: `ticket-${index}`,
                source: 'reservoir',
                op: 'consume',
                unitKey: TICKET_UNIT_KEY,
                unitId,
                scope: 'app',
                actionRef: `enter-ticket:${unitId}:${Date.now()}`,
              })),
            },
          },
        ],
      },
      options
    );
    if (!batch.success || !batch.transactions?.[0]) {
      return { success: false, error: batch.errors?.[0] ?? batch.error ?? 'Failed to build tournament entry' };
    }
    const tx = batch.transactions[0];
    const signed = await executor.getKeypair().signTransaction(Buffer.from(tx, 'base64'));
    const exec = await platformTxClient.executeSigned(
      { transactionBytesBase64: tx, signature: signed.signature },
      options
    );
    return {
      success: exec.success,
      digest: exec.digest,
      tournamentObjectId: params.tournamentObjectId,
      playerAddress: params.playerAddress,
      unitIds,
      error: exec.error,
    };
  },

  /**
   * Add to pool via Glacier: build (platform builds unsigned tx for game to sign).
   * Resolves event → vaultId, then calls Glacier POST /api/glacier/[vaultId]/add. Game signs then calls addToPoolExecute.
   */
  async addToPoolBuild(
    eventObjectId: string,
    params: { amountRaw: string; coinTypeId: string; senderAddress: string },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transactionBytesBase64?: string;
    transaction?: string;
    amountRaw?: string;
    coinTypeId?: string;
    message?: string;
    error?: string;
  }> {
    const eventRes = await platformEventsClient.getEvent(eventObjectId, options);
    if (!eventRes.success || !eventRes.event) {
      return { success: false, error: eventRes.error ?? 'Event not found' };
    }
    const vaultId =
      eventRes.event.poolVault?.vaultId ??
      (eventRes.event.metadata?.vaultId && typeof eventRes.event.metadata.vaultId === 'string'
        ? eventRes.event.metadata.vaultId
        : undefined);
    if (!vaultId) {
      return { success: false, error: 'Event has no pool vault' };
    }
    const res = await callPlatformBackend<{ success: boolean; transactionBytesBase64?: string; transaction?: string; amountRaw?: string; coinTypeId?: string; message?: string; error?: string }>(
      `api/glacier/${vaultId}/add`,
      {
        method: 'POST',
        body: JSON.stringify({
          amountRaw: params.amountRaw,
          coinTypeId: params.coinTypeId,
          senderAddress: params.senderAddress,
        }),
        ...options,
      }
    );
    return { ...res, transaction: res.transactionBytesBase64 ?? res.transaction, transactionBytesBase64: res.transactionBytesBase64 };
  },

  /**
   * Add to pool via Glacier: execute (platform submits game-signed transaction).
   * Resolves event → vaultId, then calls Glacier POST /api/glacier/[vaultId]/add.
   */
  async addToPoolExecute(
    eventObjectId: string,
    params: { signedTransactionBlock: string; signature: string },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    digest?: string;
    message?: string;
    error?: string;
  }> {
    const eventRes = await platformEventsClient.getEvent(eventObjectId, options);
    if (!eventRes.success || !eventRes.event) {
      return { success: false, error: eventRes.error ?? 'Event not found' };
    }
    const vaultId =
      eventRes.event.poolVault?.vaultId ??
      (eventRes.event.metadata?.vaultId && typeof eventRes.event.metadata.vaultId === 'string'
        ? eventRes.event.metadata.vaultId
        : undefined);
    if (!vaultId) {
      return { success: false, error: 'Event has no pool vault' };
    }
    return callPlatformBackend(`api/glacier/${vaultId}/add`, {
      method: 'POST',
      body: JSON.stringify({
        signedTransactionBlock: params.signedTransactionBlock,
        signature: params.signature,
      }),
      ...options,
    });
  },
};

/**
 * Store API Client
 * Provides methods to call platform backend store APIs
 */
export const platformStoreClient = {
  /**
   * Build purchase transaction
   * Game backend validates items/catalog, then calls this.
   * Pass options.ecosystemId for multi-ecosystem (sends X-Ecosystem-Id and API key).
   */
  async purchase(
    params: {
      playerAddress: string;
      items: Array<{ itemType: number; level: number; quantity: number }>;
      paymentToken: 'SUI' | 'MEWS' | 'USDC';
      totalTokenAmount: string;
      adminAddress?: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transaction?: string;
    gasEstimate?: string;
    totalTokenAmount?: string;
    paymentToken?: string;
    items?: Array<{ itemType: number; level: number; quantity: number }>;
    playerAddress?: string;
    error?: string;
  }> {
    const { readAppHoldings } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const holdings = await readAppHoldings(params.playerAddress, options);
    if (!holdings.holdingsObjectId) {
      return { success: false, error: 'Player has no app holdings bag. Create one before checkout.' };
    }
    const batchRes = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'store-cart-purchase',
            params: {
              senderAddress: params.playerAddress,
              playerAddress: params.playerAddress,
              fulfillmentSigner: 'player',
              corridorCapabilityObjectId: getCorridorCapabilityObjectIdFromEnv(),
              tokenType: params.paymentToken,
              amount: params.totalTokenAmount,
              holdingsObjectId: holdings.holdingsObjectId,
              ...(params.adminAddress?.startsWith('0x') ? { recipientAddress: params.adminAddress } : {}),
              lines: params.items.map((item) => ({
                offerId: String(item.itemType),
                redeemCount: item.quantity,
              })),
            },
          },
        ],
      },
      options
    );
    if (!batchRes.success || !batchRes.transactions?.[0]) {
      return { success: false, error: batchRes.errors?.[0] ?? batchRes.error ?? 'Failed to build cart purchase' };
    }
    return {
      success: true,
      transaction: batchRes.transactions[0],
      totalTokenAmount: params.totalTokenAmount,
      paymentToken: params.paymentToken,
      items: params.items,
      playerAddress: params.playerAddress,
    };
  },

  /**
   * Build a player-signed craft transaction (Channel reservoir-craft).
   * itemType is the provision index (0 = extra_lives). The player signs the returned bytes.
   */
  async merge(
    params: {
      playerAddress: string;
      itemType: number;
      sourceLevel: number;
      targetLevel: number;
      paymentToken: 'SUI' | 'MEWS' | 'USDC';
      totalTokenAmount: string;
      isHyperMerge?: boolean;
      adminAddress?: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transaction?: string;
    gasEstimate?: string;
    totalTokenAmount?: string;
    paymentToken?: string;
    itemType?: number;
    sourceLevel?: number;
    targetLevel?: number;
    isHyperMerge?: boolean;
    playerAddress?: string;
    error?: string;
  }> {
    const keys = ['extra_lives', 'force_field', 'orb_level', 'slow_time', 'destroy_all', 'boss_kill_shot', 'coin_tractor_beam'];
    const itemId = keys[params.itemType];
    if (!itemId) return { success: false, error: `Unknown item type: ${params.itemType}` };
    const { buildInventoryCraftTransaction } = await import('@/lib/services/inventory/craft-transaction');
    const built = await buildInventoryCraftTransaction({
      playerAddress: params.playerAddress,
      itemId,
      sourceLevel: params.sourceLevel,
      targetLevel: params.targetLevel,
      isHyperMerge: params.isHyperMerge === true,
      paymentToken: params.paymentToken,
      options,
    });
    return {
      success: built.success,
      transaction: built.transaction,
      totalTokenAmount: built.totalTokenAmount,
      paymentToken: built.paymentToken,
      itemType: params.itemType,
      sourceLevel: params.sourceLevel,
      targetLevel: params.targetLevel,
      isHyperMerge: params.isHyperMerge,
      playerAddress: params.playerAddress,
      error: built.error,
    };
  },

  /**
   * Consume provision items from the app wallet bag. The app executor signs and submits.
   */
  async consume(
    params: {
      playerAddress: string;
      items: Array<{ itemType: number; level: number; quantity: number }>;
      appId?: string;
    },
    options?: CallPlatformBackendOptions & { senderAddress?: string; adminWalletAddress?: string }
  ): Promise<{
    success: boolean;
    digest?: string;
    transactionBytesBase64?: string;
    playerAddress?: string;
    items?: Array<{ itemType: number; level: number; quantity: number }>;
    appId?: string;
    gasPaidBy?: string;
    message?: string;
    error?: string;
  }> {
    const built = await this.consumeBuild(
      { playerAddress: params.playerAddress, items: params.items, senderAddress: params.playerAddress },
      options
    );
    if (!built.success || !built.transactionBytes) {
      return { success: false, error: built.error ?? 'Failed to build item consume', playerAddress: params.playerAddress, items: params.items, appId: params.appId };
    }
    const { getReservoirExecutorWalletForCapOwner } = await import('@/lib/services/wallet/executor/reservoir-executor-wallet');
    const executor = await getReservoirExecutorWalletForCapOwner();
    const signed = await executor.getKeypair().signTransaction(Buffer.from(built.transactionBytes, 'base64'));
    const exec = await platformTxClient.executeSigned(
      { transactionBytesBase64: built.transactionBytes, signature: signed.signature },
      options
    );
    return {
      success: exec.success,
      digest: exec.digest,
      transactionBytesBase64: built.transactionBytes,
      playerAddress: params.playerAddress,
      items: params.items,
      appId: params.appId,
      gasPaidBy: 'app_executor',
      error: exec.error,
    };
  },

  /**
   * Build an unsigned provision consume. The app executor wallet must sign it.
   */
  async consumeBuild(
    params: {
      playerAddress: string;
      items: Array<{ itemType: number; level: number; quantity: number }>;
      senderAddress: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transactionBytes?: string;
    message?: string;
    error?: string;
  }> {
    const keys = ['extra_lives', 'force_field', 'orb_level', 'slow_time', 'destroy_all', 'boss_kill_shot', 'coin_tractor_beam'];
    const { resolveAppHoldingsObjectId } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const { getReservoirExecutorWalletForCapOwner } = await import('@/lib/services/wallet/executor/reservoir-executor-wallet');
    const holdingsObjectId = await resolveAppHoldingsObjectId(params.playerAddress, options);
    if (!holdingsObjectId) return { success: false, error: 'No app play wallet for this address.' };
    const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
    if (!appExecutorCapObjectId.startsWith('0x')) {
      return { success: false, error: 'APP_EXECUTOR_CAP_OBJECT_ID is required for item consume.' };
    }
    const executor = await getReservoirExecutorWalletForCapOwner();
    const nonce = `${Date.now()}`;
    const lines: Array<{ unitKey: string; amount: number; actionRef: string }> = [];
    for (const [index, item] of params.items.entries()) {
      const unitKey = keys[item.itemType];
      if (!unitKey || !Number.isInteger(item.quantity) || item.quantity <= 0) {
        return { success: false, error: 'Each item needs a known itemType and a positive quantity.' };
      }
      lines.push({
        unitKey,
        amount: item.quantity,
        actionRef: `item-consume:${unitKey}:l${item.level}:${nonce}:${index}`,
      });
    }
    if (lines.length === 0) {
      return { success: false, error: 'Each item needs a known itemType and a positive quantity.' };
    }
    const batch = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'reservoir-v2-consume-fungible-batch',
            params: {
              playerAddress: params.playerAddress,
              holdingsObjectId,
              appExecutorCapObjectId,
              gameWalletAddress: executor.getAddress(),
              lines,
            },
          },
        ],
      },
      options
    );
    if (!batch.success || !batch.transactions?.[0]) {
      return { success: false, error: batch.errors?.[0] ?? batch.error ?? 'Failed to build item consume' };
    }
    return { success: true, transactionBytes: batch.transactions[0] };
  },

  /**
   * Get transaction status.
   * Pass options.ecosystemId for multi-ecosystem.
   */
  async getTransactionStatus(
    digest: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    digest?: string;
    exists?: boolean;
    confirmed?: boolean;
    error?: string;
  }> {
    return callPlatformBackend(`api/terminal/transaction/${digest}`, {
      method: 'GET',
      ...options,
    });
  },

  /**
   * Settle a store purchase: forward MEWS/USDC received by the platform wallet
   * to the app's configured admin wallet (platform signs settlement tx).
   */
  async settlePurchase(
    digest: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    digest?: string;
    settled?: boolean;
    recipient?: string;
    platformAddress?: string;
    settlement?: Array<{ coinType: string; amountRaw: string }>;
    settleDigest?: string;
    message?: string;
    error?: string;
  }> {
    void digest;
    void options;
    return {
      success: true,
      settled: true,
      message: 'Checkout settles inside store-cart-purchase. There is no separate settlement transaction.',
    };
  },

  /**
   * Get provisions catalog from platform (same shape as game ProvisionsCatalog).
   */
  async getCatalog(
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    catalog?: Record<string, { id: string; name: string; description: string; category: string; icon: string; levels: Array<{ level: number; effect: string; description: string }> }>;
    error?: string;
  }> {
    return callPlatformBackend('api/provisions/catalog?scope=app', {
      method: 'GET',
      ...options,
    });
  },

  /**
   * Terminal storefront: Provisions definitions merged with Stockroom prices (flow provisions → stockroom → terminal).
   * Prefer this over getCatalog + separate stockroom reads for store UI.
   */
  async getTerminalStoreCatalog(
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    flow?: readonly string[];
    definitions?: Record<string, unknown>;
    /** On-chain Stockroom display order (SKU keys); game fills fallback if missing. */
    offerOrder?: string[];
    offers?: Record<string, Record<string, unknown>>;
    items?: Array<{
      id: string;
      name: string;
      description: string;
      category: string;
      icon: string;
      levels: Array<{
        level: number;
        effect: string;
        description: string;
        stockroomSku: string;
        priceUsdCents: number | null;
      }>;
    }>;
    bundleAndPackSkus?: unknown[];
    error?: string;
  }> {
    return callPlatformBackend('api/terminal/store-catalog', {
      method: 'GET',
      ...options,
    });
  },

  /**
   * Build provisions admin transaction (platform builds, game signs and submits).
   * action: set_definition | set_level | set_status | remove_level | batched_init.
   * Pass catalogPackageId, catalogRegistryId, catalogAdminCapId when the app has its own provisions registry/cap so the platform builds for that catalog.
   */
  async buildCatalogAdmin(
    params: {
      action: 'set_definition' | 'set_level' | 'set_status' | 'remove_level' | 'batched_init';
      ecosystemId?: string;
      itemId?: string;
      name?: string;
      description?: string;
      category?: 'defensive' | 'offensive' | 'tactical' | 'utility';
      icon?: string;
      active?: boolean;
      level?: number;
      effect?: string;
      levels?: Array<{ level: number; effect?: string; description?: string }>;
      items?: Array<{
        itemId: string;
        name: string;
        description: string;
        category: 'defensive' | 'offensive' | 'tactical' | 'utility';
        icon: string;
        levels: Array<{ level: number; effect?: string; description?: string }>;
      }>;
      /** Client-provided catalog contract IDs. When set, platform builds the tx for this registry/cap (app's catalog). */
      catalogPackageId?: string;
      catalogRegistryId?: string;
      catalogAdminCapId?: string;
      catalogSender?: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transactionBytesBase64?: string;
    transaction?: string;
    operationCount?: number;
    message?: string;
    error?: string;
  }> {
    const { ecosystemId: _eco, ...rest } = params;
    const res = await callPlatformBackend<{ success: boolean; transactionBytesBase64?: string; transaction?: string; operationCount?: number; message?: string; error?: string }>(
      'api/provisions/admin/catalog/build',
      { method: 'POST', body: JSON.stringify(rest), ...options }
    );
    return { ...res, transaction: res.transactionBytesBase64 ?? res.transaction };
  },
};

/**
 * Inventory API Client
 * Inventory is separated from Store: inventory = reads + admin add-items; store = purchase/consume/merge.
 * Supports multi-ecosystem via options.ecosystemId (X-Ecosystem-Id).
 */
export const platformInventoryClient = {
  /**
   * Get player inventory from platform.
   */
  async getInventory(
    playerAddress: string,
    options?: CallPlatformBackendOptions & { debug?: boolean }
  ): Promise<{
    success: boolean;
    address?: string;
    inventory?: Record<string, number>;
    error?: string;
  }> {
    const { debug: _debug, ...rest } = options ?? {};
    const { readAppHoldings } = await import('@/lib/services/platform/reservoir/wallet-holdings');
    const read = await readAppHoldings(playerAddress, rest);
    return {
      success: read.success,
      address: playerAddress,
      inventory: read.inventory,
      error: read.error,
    };
  },

  /**
   * Admin: build unsigned register_item_keys transaction. Registers the app's item keys (catalog)
   * with the platform store so purchase/add/consume can use them. Call once per app.
   * Game backend signs and submits the returned transactionBytes.
   */
  async registerItemKeysBuild(
    params: {
      itemKeys: string[];
      senderAddress: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transactionBytesBase64?: string;
    transactionBytes?: string;
    message?: string;
    error?: string;
  }> {
    const res = await callPlatformBackend<{ success: boolean; transactionBytesBase64?: string; message?: string; error?: string }>(
      'api/admin/inventory/register-item-keys/build',
      { method: 'POST', body: JSON.stringify(params), ...options }
    );
    return { ...res, transactionBytes: res.transactionBytesBase64 };
  },

  /**
   * Admin: build unsigned add-items transaction. Platform does not hold app/game keys.
   * Game backend signs and submits the returned transactionBytes.
   */
  async adminAddItemsBuild(
    params: {
      playerAddress: string;
      items: Array<{ itemId: string; level: number; quantity: number }>;
      senderAddress: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transactionBytesBase64?: string;
    transactionBytes?: string;
    message?: string;
    error?: string;
  }> {
    const res = await callPlatformBackend<{ success: boolean; transactionBytesBase64?: string; message?: string; error?: string }>(
      'api/admin/inventory/add-items/build',
      { method: 'POST', body: JSON.stringify(params), ...options }
    );
    return { ...res, transactionBytes: res.transactionBytesBase64 };
  },

  /**
   * Admin: add items (execute). Only works when platform signs (legacy AdminCapability path).
   * For AppCapability path use adminAddItemsBuild and sign/submit from game backend.
   */
  async adminAddItems(
    params: {
      playerAddress: string;
      items: Array<{ itemId: string; level: number; quantity: number }>;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    digest?: string;
    message?: string;
    error?: string;
  }> {
    return callPlatformBackend('api/admin/inventory/add-items', {
      method: 'POST',
      body: JSON.stringify(params),
      ...options,
    });
  },
};

/**
 * Rewards API Client (Aqueduct: Sustain)
 * Only Channel builds. buildDistribute returns params then calls Channel batch to get tx(s).
 */
export const platformRewardsClient = {
  /**
   * Build unsigned reward distribution transaction(s).
   * Calls sustain/build-distribute (params only), then Channel batch to get tx(s). Game signs with payerAddress and submits.
   */
  async buildDistribute(
    params: {
      rewards: Array<{
        recipientAddress: string;
        tokenType?: 'SUI' | 'MEWS' | 'USDC';
        tokenAmount?: string;
        credits?: number;
        amount?: number;
        items?: Array<{ itemId: string; level: number; quantity: number }>;
      }>;
      idempotencyKey?: string;
      source?: string;
      adminWalletAddress?: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transactions?: string[];
    payerAddress?: string;
    errors?: string[];
    message?: string;
    error?: string;
  }> {
    const body = {
      ...params,
      rewards: (params.rewards ?? []).map((r) => ({
        recipientAddress: r.recipientAddress,
        tokenType: r.tokenType,
        tokenAmount: r.tokenAmount,
        amount: (r as { amount?: number }).amount ?? (r as { credits?: number }).credits,
        items: r.items,
      })),
    };
    if (options?.adminWalletAddress) body.adminWalletAddress = options.adminWalletAddress;
    const buildRes = await callPlatformBackend('api/sustain/build-distribute', {
      method: 'POST',
      body: JSON.stringify(body),
      ...options,
    }) as {
      success: boolean;
      channelBuildParams?: { operationId: string; params: Record<string, unknown> };
      payerAddress?: string;
      message?: string;
      error?: string;
    };
    if (!buildRes.success || !buildRes.channelBuildParams) {
      return buildRes;
    }
    const batchRes = await callPlatformBackend('api/channel/batch', {
      method: 'POST',
      body: JSON.stringify({
        operations: [{
          operationId: buildRes.channelBuildParams.operationId,
          params: buildRes.channelBuildParams.params,
        }],
      }),
      ...options,
    }) as { success?: boolean; transactions?: string[]; errors?: string[] };
    return {
      ...buildRes,
      transactions: batchRes.transactions ?? [],
      errors: batchRes.errors,
      message: batchRes.transactions?.length
        ? `Built ${batchRes.transactions.length} transaction(s). Sign with payerAddress and submit via POST /api/channel/execute.`
        : buildRes.message,
    };
  },
};

/**
 * Stats API Client (Hydroscope HTTP API).
 * On-chain persistence is **Wake** (`aqueduct_wake::wake`): the contract is an on-chain **footprint store (stats + marks)** —
 * the same `submit_wake_stats` / `PlayerStatStore` machinery, with app-defined UTF-8 keys. **Stats** are the usual
 * cumulative/max metrics (e.g. totalGames, bestScore). **Marks** are the other key family (one-shot flags, per-id
 * claimed rows under keys like `wake_mark_*`, etc.—app-defined UTF-8 keys). Hydroscope is the HTTP read/write surface for that Wake registry.
 * **Anchor** remains separate: session + verifiable **claim attestations**, not the Wake u64 key/value store.
 */
export const platformStatsClient = {
  async getStats(address: string, options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    address?: string;
    ecosystemId?: string;
    stats?: Record<string, unknown>;
    error?: string;
  }> {
    return callPlatformBackend(`api/hydroscope/${address}?scope=app`, {
      method: 'GET',
      ...options,
    });
  },

  async updateStats(
    params: { address: string; stats: Record<string, unknown>; sessionId?: string | null },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    address?: string;
    ecosystemId?: string;
    updated?: boolean;
    transactionBytesBase64?: string;
    error?: string;
  }> {
    const senderAddress = options?.senderAddress ?? options?.adminWalletAddress ?? '';
    const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
    if (!senderAddress.startsWith('0x')) {
      return { success: false, error: 'senderAddress is required for Wake stats submit' };
    }
    if (!appExecutorCapObjectId.startsWith('0x')) {
      return { success: false, error: 'APP_EXECUTOR_CAP_OBJECT_ID is required for Wake stats submit' };
    }
    const batchRes = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'hydroscope-submit-stats',
            params: {
              address: params.address,
              stats: params.stats,
              sessionId: params.sessionId ?? '',
              senderAddress,
              appExecutorCapObjectId,
              corridorCapabilityObjectId:
                options?.corridorCapabilityObjectId ?? getCorridorCapabilityObjectIdFromEnv(),
            },
          },
        ],
      },
      options
    );
    if (!batchRes.success || !batchRes.transactions?.[0]) {
      return { success: false, error: batchRes.errors?.[0] ?? batchRes.error ?? 'Wake stats build failed' };
    }
    return {
      success: true,
      address: params.address,
      transactionBytesBase64: batchRes.transactions[0],
    };
  },

  /**
   * One stored Wake STAT board. The platform returns entries already ranked for statKey.
   */
  async getStatLeaderboard(
    statKey: string,
    limit: number = 200,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    statKey?: string;
    entries?: Array<{ playerAddress: string; value: number; playerName?: string; teamId?: string }>;
    count?: number;
    limit?: number;
    error?: string;
  }> {
    const key = statKey.trim();
    const limitClamped = Math.min(Math.max(limit, 1), 200);
    return callPlatformBackend(
      `api/hydroscope/leaderboard?limit=${limitClamped}&scope=app&statKey=${encodeURIComponent(key)}`,
      {
        method: 'GET',
        ...options,
      }
    );
  },

  /**
   * Get per-game (append-only) results feed from Wake events.
   * Platform API: GET api/hydroscope/game-results?limit=...
   */
  async getGameResults(
    limit: number = 200,
    options?: CallPlatformBackendOptions,
    page?: { cursor?: string | null }
  ): Promise<{
    success: boolean;
    leaderboard?: Array<{
      walletAddress: string;
      playerAddress: string;
      playerName?: string;
      score: number;
      distance: number;
      coins: number;
      bossesDefeated: number;
      enemiesDefeated: number;
      longestCoinStreak: number;
      timestamp: number;
      sessionId?: unknown;
      stats?: Record<string, number>;
    }>;
    count?: number;
    limit?: number;
    error?: string;
    source?: string;
    hasNextPage?: boolean;
    nextCursor?: string | null;
  }> {
    const limitClamped = Math.min(Math.max(limit, 1), 1000);
    const cursor =
      page?.cursor && page.cursor.length > 0 ? `&cursor=${encodeURIComponent(page.cursor)}` : '';
    return callPlatformBackend(`api/hydroscope/game-results?limit=${limitClamped}&scope=app${cursor}`, {
      method: 'GET',
      ...options,
    });
  },
};

/** Normalized Hydroscope read for one player (shared cache + in-flight dedupe). */
type PlayerHydroStatsResult = {
  success: boolean;
  hasStats?: boolean;
  totalGames?: number;
  bestScore?: number;
  bestDistance?: number;
  bestCoins?: number;
  bestBossesDefeated?: number;
  bestEnemiesDefeated?: number;
  bestCoinStreak?: number;
  totalScore?: number;
  totalDistance?: number;
  totalCoins?: number;
  totalBossesDefeated?: number;
  totalEnemiesDefeated?: number;
  totalCoinStreak?: number;
  firstGameDate?: number;
  lastGameDate?: number;
  averageScore?: number;
  averageDistance?: number;
  averageCoins?: number;
  averageBossesDefeated?: number;
  averageEnemiesDefeated?: number;
  averageCoinStreak?: number;
  error?: string;
};

/**
 * Concurrent GETs for the same player share one Hydroscope request (e.g. /api/stats and
 * /api/badges?includePendingUpgrade=1 in parallel on menu load).
 * Successful responses are also kept briefly so back-to-back routes avoid a second Hydroscope hit.
 * TTL: PLAYER_HYDROSCOPE_STATS_CACHE_TTL_MS (default 30s), defined with game pass cache above.
 */
type PlayerStatsCacheState = {
  byKey: Map<string, { at: number; value: PlayerHydroStatsResult }>;
  inflight: Map<string, Promise<PlayerHydroStatsResult>>;
};

const PLAYER_STATS_CACHE_SLOT = '__shooterPlayerStatsCache';

function playerStatsCacheState(): PlayerStatsCacheState {
  const slot = globalThis as typeof globalThis & { [PLAYER_STATS_CACHE_SLOT]?: PlayerStatsCacheState };
  if (!slot[PLAYER_STATS_CACHE_SLOT]) {
    slot[PLAYER_STATS_CACHE_SLOT] = { byKey: new Map(), inflight: new Map() };
  }
  return slot[PLAYER_STATS_CACHE_SLOT];
}

const playerStatsCacheByKey = playerStatsCacheState().byKey;
const playerStatsInflightByAddress = playerStatsCacheState().inflight;

function playerStatsCacheKey(address: string): string {
  const cap = getCorridorCapabilityObjectIdFromEnv() ?? '';
  return `${address.trim().toLowerCase()}|${cap}`;
}

export function readStoredPlayerStats(address: string): PlayerHydroStatsResult | null {
  return playerStatsCacheByKey.get(playerStatsCacheKey(address))?.value ?? null;
}

export function storePlayerStats(address: string, value: PlayerHydroStatsResult): void {
  playerStatsCacheByKey.set(playerStatsCacheKey(address), { at: Date.now(), value });
}

export function invalidatePlayerStatsCacheForAddress(address: string): void {
  const prefix = `${address.toLowerCase()}|`;
  for (const k of playerStatsCacheByKey.keys()) {
    if (k.startsWith(prefix)) playerStatsCacheByKey.delete(k);
  }
}

/**
 * Game score / stats / trace / verify — uses generic platform modules (Hydroscope, Anchor).
 * No api/game on platform; game client maps request/response shapes.
 */
export const platformGameScoreClient = {
  /**
   * Submit score via Channel `hydroscope-submit-stats` (app executor). Fetches current stats, then submits this run's deltas.
   * If platform returns buildOnly + transactionBytesBase64, caller must sign and submit via platformTxClient.executeSigned; digest then comes from that.
   */
  async submitScore(
    params: {
      playerAddress: string;
      scoreData: {
        score: number;
        distance: number;
        coins: number;
        bossesDefeated: number;
        enemiesDefeated: number;
        longestCoinStreak: number;
        bossTiers?: number[];
        enemyTypes?: number[];
        bossHits?: number;
      };
      playerName?: string;
      sessionId?: string | null;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    digest?: string;
    buildOnly?: boolean;
    transactionBytesBase64?: string;
    updated?: boolean;
    /** Games played after this run is counted. Used to tell a mint prompt from an ordinary score. */
    totalGames?: number;
    error?: string;
  }> {
    const opts = { ...options };
    const toNum = (v: unknown): number => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };
    let existing: { success?: boolean; stats?: Record<string, unknown>; totalGames?: number; totalScore?: number; totalDistance?: number; totalCoins?: number; totalBossesDefeated?: number; totalEnemiesDefeated?: number; totalCoinStreak?: number; bestScore?: number; bestDistance?: number; bestCoins?: number; bestBossesDefeated?: number; bestEnemiesDefeated?: number; bestCoinStreak?: number; firstGameDate?: number; lastGameDate?: number } | null = null;
    try {
      existing = await callPlatformBackend(`api/hydroscope/${encodeURIComponent(params.playerAddress)}?scope=app`, { method: 'GET', ...opts });
    } catch {
      existing = null;
    }
    const prev = existing?.stats ?? {};
    const totalGames = toNum(prev.totalGames) + 1;
    // Wake `total*` keys use OP_ADD on-chain: stored += submitted. Submitted values must be **this run only**
    // (deltas), not pre-merged cumulative totals — otherwise game 2 sends (g1+g2) and chain does prev+(g1+g2).
    const d = params.scoreData;
    const stats: Record<string, unknown> = {
      totalGames,
      totalScore: d.score,
      totalDistance: d.distance,
      totalCoins: d.coins,
      totalBossesDefeated: d.bossesDefeated,
      totalEnemiesDefeated: d.enemiesDefeated,
      totalCoinStreak: d.longestCoinStreak,
      // `best*` uses OP_MAX on-chain: stored = max(stored, submitted). Submit this run's values only.
      bestScore: d.score,
      bestDistance: d.distance,
      bestCoins: d.coins,
      bestBossesDefeated: d.bossesDefeated,
      bestEnemiesDefeated: d.enemiesDefeated,
      bestCoinStreak: d.longestCoinStreak,
      lastGameDate: Date.now(),
    };
    if (totalGames === 1) stats.firstGameDate = Date.now();
    // Compact debug log for aggregation correctness (prev + delta = next).
    PlatformLogger.info('[SCORE][AGG] merge', {
      addressPrefix: params.playerAddress.slice(0, 10),
      sessionIdPrefix: (params.sessionId ?? '').slice(0, 12),
      note: 'Wake total* = ADD(deltas); best* = MAX(run); totals in log are expected-on-chain after tx',
      prev: {
        totalGames: toNum(prev.totalGames),
        totalScore: toNum(prev.totalScore),
        totalCoins: toNum(prev.totalCoins),
        totalEnemiesDefeated: toNum(prev.totalEnemiesDefeated),
      },
      submittedDeltas: {
        score: d.score,
        coins: d.coins,
        enemiesDefeated: d.enemiesDefeated,
      },
      expectedNextTotals: {
        totalGames,
        totalScore: toNum(prev.totalScore) + d.score,
        totalCoins: toNum(prev.totalCoins) + d.coins,
        totalEnemiesDefeated: toNum(prev.totalEnemiesDefeated) + d.enemiesDefeated,
      },
      prevTypes: {
        totalCoins: typeof (prev as any).totalCoins,
        totalEnemiesDefeated: typeof (prev as any).totalEnemiesDefeated,
      },
    });
    // Allow empty display names: omit key only when the client did not send playerName at all.
    // When playerName is "" (or whitespace-only), store trimmed "" so callers can clear a previous name.
    if (params.playerName !== undefined && params.playerName !== null) {
      stats.playerName = typeof params.playerName === 'string' ? params.playerName.trim() : '';
    }

    // Canonical on-chain write path: build via Channel batch (hydroscope-submit-stats), then caller signs and executes.
    const effCap =
      (opts as CallPlatformBackendOptions | undefined)?.corridorCapabilityObjectId ??
      getCorridorCapabilityObjectIdFromEnv() ??
      '';
    const senderAddress =
      (opts as CallPlatformBackendOptions | undefined)?.senderAddress ??
      (opts as CallPlatformBackendOptions | undefined)?.adminWalletAddress ??
      '';
    if (!senderAddress || !senderAddress.startsWith('0x')) {
      return { success: false, error: 'senderAddress is required for Hydroscope submit (game wallet address that will sign and pay gas).' };
    }

    const batchRes = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'hydroscope-submit-stats',
            params: {
              address: params.playerAddress,
              stats,
              sessionId: params.sessionId ?? '',
              corridorCapabilityObjectId: effCap,
              appExecutorCapObjectId: getAppExecutorCapObjectIdFromEnv(),
              senderAddress,
              // Append-only, on-chain "every game is a row" event in Wake.
              // This is separate from the per-wallet aggregate stats above.
              gameResult: {
                score: params.scoreData.score,
                distance: params.scoreData.distance,
                coins: params.scoreData.coins,
                bossesDefeated: params.scoreData.bossesDefeated,
                enemiesDefeated: params.scoreData.enemiesDefeated,
                longestCoinStreak: params.scoreData.longestCoinStreak,
                // Per-run display name on Wake `GameResultSubmitted` (separate from optional aggregate name update).
                playerName:
                  params.playerName !== undefined && params.playerName !== null
                    ? String(params.playerName).trim()
                    : '',
              },
            },
          },
        ],
      },
      opts
    );

    if (!batchRes.success || !batchRes.transactions?.length) {
      const err = batchRes.errors?.[0] ?? batchRes.error ?? 'Hydroscope submit stats build failed';
      return { success: false, error: err };
    }

    // Return build-only tx bytes; caller signs and executes via platformTxClient.executeSigned.
    return { success: true, buildOnly: true, transactionBytesBase64: batchRes.transactions[0], totalGames };
  },

  /** Get player stats from Hydroscope (GET api/hydroscope/[address]). */
  async getPlayerStats(
    address: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    hasStats?: boolean;
    totalGames?: number;
    bestScore?: number;
    bestDistance?: number;
    bestCoins?: number;
    bestBossesDefeated?: number;
    bestEnemiesDefeated?: number;
    bestCoinStreak?: number;
    totalScore?: number;
    totalDistance?: number;
    totalCoins?: number;
    totalBossesDefeated?: number;
    totalEnemiesDefeated?: number;
    totalCoinStreak?: number;
    firstGameDate?: number;
    lastGameDate?: number;
    averageScore?: number;
    averageDistance?: number;
    averageCoins?: number;
    averageBossesDefeated?: number;
    averageEnemiesDefeated?: number;
    averageCoinStreak?: number;
    error?: string;
  }> {
    const effCap =
      (options as CallPlatformBackendOptions | undefined)?.corridorCapabilityObjectId ??
      getCorridorCapabilityObjectIdFromEnv() ??
      '';
    const key = `${address.toLowerCase()}|${effCap}`;
    const cached = playerStatsCacheByKey.get(key);
    if (cached) return { ...cached.value };

    const existing = playerStatsInflightByAddress.get(key);
    if (existing) return existing;

    const promise = (async (): Promise<PlayerHydroStatsResult> => {
      const res = await callPlatformBackend<{
        success: boolean;
        hasStats?: boolean;
        totalGames?: number;
        bestScore?: number;
        bestDistance?: number;
        bestCoins?: number;
        bestBossesDefeated?: number;
        bestEnemiesDefeated?: number;
        bestCoinStreak?: number;
        totalScore?: number;
        totalDistance?: number;
        totalCoins?: number;
        totalBossesDefeated?: number;
        totalEnemiesDefeated?: number;
        totalCoinStreak?: number;
        firstGameDate?: number;
        lastGameDate?: number;
        stats?: Record<string, unknown>;
        error?: string;
      }>(`api/hydroscope/${encodeURIComponent(address)}?scope=app`, { method: 'GET', ...options });

      if (!res.success) return { success: false, error: res.error };
      const nested = res.stats && typeof res.stats === 'object' ? res.stats : {};
      const num = (key: string): number | undefined => {
        const top = (res as Record<string, unknown>)[key];
        const inner = (nested as Record<string, unknown>)[key];
        const v = top ?? inner;
        if (typeof v === 'number' && Number.isFinite(v)) return v;
        if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
        return undefined;
      };
      const totalGames = num('totalGames') ?? 0;
      const totalScore = num('totalScore');
      const totalDistance = num('totalDistance');
      const totalCoins = num('totalCoins');
      const totalBossesDefeated = num('totalBossesDefeated');
      const totalEnemiesDefeated = num('totalEnemiesDefeated');
      const totalCoinStreak = num('totalCoinStreak');
      return {
        success: true,
        hasStats: res.hasStats ?? totalGames > 0,
        totalGames,
        bestScore: num('bestScore'),
        bestDistance: num('bestDistance'),
        bestCoins: num('bestCoins'),
        bestBossesDefeated: num('bestBossesDefeated'),
        bestEnemiesDefeated: num('bestEnemiesDefeated'),
        bestCoinStreak: num('bestCoinStreak'),
        totalScore,
        totalDistance,
        totalCoins,
        totalBossesDefeated,
        totalEnemiesDefeated,
        totalCoinStreak,
        firstGameDate: num('firstGameDate'),
        lastGameDate: num('lastGameDate'),
        averageScore: totalGames > 0 && totalScore != null ? totalScore / totalGames : undefined,
        averageDistance: totalGames > 0 && totalDistance != null ? totalDistance / totalGames : undefined,
        averageCoins: totalGames > 0 && totalCoins != null ? totalCoins / totalGames : undefined,
        averageBossesDefeated: totalGames > 0 && totalBossesDefeated != null ? totalBossesDefeated / totalGames : undefined,
        averageEnemiesDefeated: totalGames > 0 && totalEnemiesDefeated != null ? totalEnemiesDefeated / totalGames : undefined,
        averageCoinStreak: totalGames > 0 && totalCoinStreak != null ? totalCoinStreak / totalGames : undefined,
      };
    })()
      .then((mapped) => {
        if (mapped.success) {
          playerStatsCacheByKey.set(key, { at: Date.now(), value: mapped });
        }
        return mapped;
      })
      .finally(() => {
        playerStatsInflightByAddress.delete(key);
      });

    playerStatsInflightByAddress.set(key, promise);
    return promise;
  },

  /**
   * Trace: Hydroscope `participants/.../claims` returns **Anchor claim** records (attestation / audit trail),
   * not Wake stats rows. `regularGameScores` here is that claim-derived trace only.
   * Canonical per-game aggregates live in **Wake** via `api/hydroscope/{address}` (see platformStatsClient.getStats).
   * Tournament scores go through Channel batch (regatta-submit-score) and POST /api/channel/execute;
   * they are not in the generic Hydroscope claims list. tournamentScores left empty unless platform adds a per-player regatta/station trace.
   */
  async trace(
    address: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    playerAddress: string;
    regularGameScores: unknown[];
    tournamentScores: unknown[];
    summary: { totalRegularScores: number; totalTournamentScores: number; latestRegularScore: unknown; latestTournamentScore: unknown };
    message?: string;
  }> {
    // Note: best-effort composite trace. Claim rows here are Anchor attestations exposed by Hydroscope;
    // authoritative stats for gameplay/leaderboards come from Wake via Hydroscope GET /api/hydroscope/{address}.
    // Tournament scores are derived from Station submissions (Regatta records submissions to Station).
    const claimsRes = await callPlatformBackend<{ success: boolean; participant?: string; claims?: unknown[]; error?: string }>(
      `api/hydroscope/participants/${encodeURIComponent(address)}/claims`,
      { method: 'GET', ...options }
    );
    if (!claimsRes.success) {
      return {
        success: false,
        playerAddress: address,
        regularGameScores: [],
        tournamentScores: [],
        summary: { totalRegularScores: 0, totalTournamentScores: 0, latestRegularScore: null, latestTournamentScore: null },
        message: claimsRes.error,
      };
    }
    const claims = claimsRes.claims ?? [];
    const regularGameScores = claims;

    let tournamentScores: unknown[] = [];
    try {
      const [upcomingRes, activeRes, pastRes] = await Promise.all([
        platformEventsClient.getUpcomingEvents(options),
        platformEventsClient.getActiveEvents(options),
        platformEventsClient.getPastEvents(30, options),
      ]);

      const events = [
        ...(upcomingRes.success && Array.isArray(upcomingRes.events) ? upcomingRes.events : []),
        ...(activeRes.success && Array.isArray(activeRes.events) ? activeRes.events : []),
        ...(pastRes.success && Array.isArray(pastRes.events) ? pastRes.events : []),
      ]
        .filter((e: { type?: number; objectId?: string }) => e && e.type === 0 && typeof e.objectId === 'string')
        .slice(0, 40);

      const norm = String(address).trim().toLowerCase();
      const perEvent = await Promise.all(
        events.map(async (e: { objectId: string; eventId?: number }) => {
          const sub = await platformEventsClient.getSubmissions(e.objectId, options);
          if (!sub.success || !Array.isArray(sub.submissions)) return [];
          return sub.submissions
            .filter((s: { participant?: string }) => String(s.participant ?? '').trim().toLowerCase() === norm)
            .map((s: { submittedAt?: number; submissionData?: unknown }) => ({
              tournamentObjectId: e.objectId,
              tournamentId: e.eventId,
              submittedAt: s.submittedAt,
              submission: s.submissionData,
            }));
        })
      );
      tournamentScores = perEvent.flat().sort((a: { submittedAt?: number }, b: { submittedAt?: number }) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0));
    } catch {
      // Non-fatal: keep tournamentScores empty if platform API calls fail.
    }

    return {
      success: true,
      playerAddress: address,
      regularGameScores,
      tournamentScores,
      summary: {
        totalRegularScores: regularGameScores.length,
        totalTournamentScores: tournamentScores.length,
        latestRegularScore: regularGameScores[regularGameScores.length - 1] ?? null,
        latestTournamentScore: tournamentScores[tournamentScores.length - 1] ?? null,
      },
    };
  },

  /** Verify by digest via Anchor (GET api/anchor/verify?digest=). Map response to game shape. */
  async verifyByDigest(
    digest: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transaction?: { digest: string; status?: string; timestamp?: number };
    gameSession?: { objectId: string; objectType: string } | null;
    event?: Record<string, unknown> | null;
    explorerUrl?: string;
    error?: string;
  }> {
    const q = new URLSearchParams({ digest });
    const res = await callPlatformBackend<{
      success: boolean;
      verified?: boolean;
      claimId?: string;
      sessionId?: number;
      participant?: string;
      registryId?: string;
      submittedAtMs?: number;
      error?: string;
    }>(`api/anchor/verify?${q.toString()}`, { method: 'GET', ...options });

    if (!res.success) return { success: false, error: res.error };
    return {
      success: true,
      transaction: { digest, ...(res.submittedAtMs != null && { timestamp: res.submittedAtMs }) },
      gameSession: res.claimId != null ? { objectId: res.claimId, objectType: 'claim' } : null,
      event: res.sessionId != null || res.participant ? { sessionId: res.sessionId, participant: res.participant } : null,
    };
  },

  /** Verify by txHash: on Sui txHash is the digest; call Anchor verify with digest=txHash. */
  async verifyByTxHash(
    txHash: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    transaction?: { digest: string; status?: string; timestamp?: number };
    gameSession?: { objectId: string; objectType: string } | null;
    event?: Record<string, unknown> | null;
    explorerUrl?: string;
    error?: string;
  }> {
    return this.verifyByDigest(txHash, options);
  },
};

/**
 * Anchor — session + **claim attestation** (e.g. milestone completion payloads). On-chain claim records; not the Wake stats store.
 * Audit-style trace is often consumed through Hydroscope list routes; build submit_claim via POST /api/anchor/claims.
 */
export const platformAnchorClient = {
  /**
   * List Anchor claim records for a participant (Hydroscope HTTP surface over claim attestation data).
   * Use for "claimed milestone IDs" by filtering claimType. Player **stats** for eligibility come from Wake via platformStatsClient.
   * When submittedByAddress is the game admin (game submits claims on behalf of players), set payloadPlayerAddress to the player address to filter.
   */
  async listParticipantClaims(
    address: string,
    options?: CallPlatformBackendOptions & { limit?: number; payloadPlayerAddress?: string; debug?: boolean }
  ): Promise<{
    success: boolean;
    participant?: string;
    debug?: any;
    claims?: Array<{
      claimId?: number;
      sessionId?: number;
      participant?: string;
      submittedAtMs?: number;
      digest?: string;
      claimType?: string;
      payload?: Record<string, unknown>;
    }>;
    error?: string;
  }> {
    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 100);
    // Hydroscope claims endpoint supports enrich=1 to include claimType + payload (via get_claim).
    // Admin discovery and "claimed milestone IDs" require payloadJson to extract playerAddress/milestoneId.
    const params = new URLSearchParams({ limit: String(limit), enrich: '1' });
    if (options?.payloadPlayerAddress?.trim().startsWith('0x')) {
      params.set('payloadPlayerAddress', options.payloadPlayerAddress.trim());
    }
    if (options?.debug === true) {
      params.set('debug', '1');
    }
    type ClaimsResponse = {
      success: boolean;
      participant?: string;
      debug?: any;
      claims?: Array<{
        claimId?: number;
        sessionId?: number;
        participant?: string;
        submittedAtMs?: number;
        digest?: string;
        claimType?: string;
        payload?: Record<string, unknown>;
      }>;
      error?: string;
    };
    const res = await callPlatformBackend<{
      success: boolean;
      participant?: string;
      debug?: any;
      claims?: unknown[];
      error?: string;
    }>(`api/hydroscope/participants/${encodeURIComponent(address)}/claims?${params.toString()}`, { method: 'GET', ...options });
    if (!res.success) return res as ClaimsResponse;
    return {
      ...res,
      claims: Array.isArray(res.claims) ? (res.claims as Array<{ claimId?: number; sessionId?: number; participant?: string; submittedAtMs?: number; digest?: string; claimType?: string; payload?: Record<string, unknown> }>) : [],
    };
  },

  /**
   * Build create_session transaction for Anchor. Used for tournament score submission: create a session for the player, then pass sessionId to regatta submit-score.
   * Returns transaction (base64) for the corridor cap holder to sign and submit via platformTxClient.executeSigned.
   * After execution, parse sessionId from the transaction effects (return value of create_session).
   */
  async buildCreateSession(
    params: {
      participant: string;
      ttlMs: number;
      maxUses: number;
      stationEventId?: string | null;
      senderAddress?: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; transactionBytesBase64?: string; transaction?: string; message?: string; error?: string }> {
    const senderAddress = params.senderAddress ?? options?.senderAddress ?? options?.adminWalletAddress;
    const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
    if (!appExecutorCapObjectId.startsWith('0x')) {
      return {
        success: false,
        error: 'APP_EXECUTOR_CAP_OBJECT_ID is required for Anchor create_session (legacy CorridorCap path archived).',
      };
    }
    const body = {
      ...params,
      appExecutorCapObjectId,
      ...(senderAddress ? { senderAddress } : {}),
    };
    const res = await callPlatformBackend<{ success: boolean; transactionBytesBase64?: string; message?: string; error?: string }>(
      'api/anchor/sessions',
      { method: 'POST', body: JSON.stringify(body), ...options }
    );
    return {
      ...res,
      transaction: res.transactionBytesBase64,
    };
  },

  /**
   * Build create_anchor_registry_ecosystem transaction for this app (one-time init).
   * Returns transaction (base64) for the corridor admin cap holder to sign and submit via platformTxClient.executeSigned.
   */
  async buildCreateRegistry(
    params: { senderAddress?: string },
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; transactionBytesBase64?: string; transaction?: string; message?: string; error?: string }> {
    const senderAddress = params.senderAddress ?? options?.senderAddress ?? options?.adminWalletAddress;
    const body = { ...(senderAddress ? { senderAddress } : {}) };
    const res = await callPlatformBackend<{ success: boolean; transactionBytesBase64?: string; message?: string; error?: string }>(
      'api/anchor/registry',
      { method: 'POST', body: JSON.stringify(body), ...options }
    );
    return { ...res, transaction: res.transactionBytesBase64 };
  },

  /**
   * Build submit_claim transaction. Game admin can sign and pay: use game's corridor cap and sessionId; pass senderAddress (or gasOwnerAddress) as signer.
   * Returns transaction (base64) for the cap holder to sign (game admin when using game-held cap) and submit via platformTxClient.executeSigned.
   */
  async buildSubmitClaim(
    params: { sessionId: number; claimType: string; payload: Record<string, unknown> | string; gasOwnerAddress?: string; senderAddress?: string },
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; transactionBytesBase64?: string; transaction?: string; message?: string; error?: string }> {
    const senderAddress = params.senderAddress ?? params.gasOwnerAddress ?? options?.senderAddress ?? options?.adminWalletAddress;
    const body = { sessionId: params.sessionId, claimType: params.claimType, payload: params.payload, ...(senderAddress ? { senderAddress } : {}) };
    const res = await callPlatformBackend<{ success: boolean; transactionBytesBase64?: string; message?: string; error?: string }>(
      'api/anchor/claims',
      { method: 'POST', body: JSON.stringify(body), ...options }
    );
    return {
      ...res,
      transaction: res.transactionBytesBase64,
    };
  },
};

/**
 * Aquifer is the generic platform component for milestone definitions, achievement definitions, and the like.
 * Read/write definitions via these methods; evaluate/claim/claimed are implemented by the app/game.
 */
/** Full definitions shape: category -> list of { milestoneId?, threshold, credits, items }. Parsed from Aquifer key "milestone_definitions". */
export type MilestoneFullDefinitions = Record<string, Array<{ milestoneId?: number; threshold: number; credits: number; items?: Array<{ itemId: string; level: number; quantity: number }> }>>;

export const platformMilestonesClient = {
  /**
   * List definitions from Aquifer and return as fullDefinitions.
   * Expects key "milestone_definitions" with base64-encoded JSON of category -> definitions[].
   */
  async getDefinitions(options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    definitions?: Array<{ key: string; value: string }>;
    fullDefinitions?: MilestoneFullDefinitions;
    error?: string;
  }> {
    const res = await callPlatformBackend<{ success: boolean; definitions?: Array<{ key: string; value: string }>; error?: string }>(
      'api/aquifer/definitions?scope=app',
      { method: 'GET', ...options }
    );
    if (!res.success || !res.definitions) {
      return res;
    }
    const entry = res.definitions.find((d) => d.key === 'milestone_definitions');
    if (!entry?.value) {
      return { ...res, fullDefinitions: {} };
    }
    try {
      const json = decodeDefinitionValue(entry.value);
      const fullDefinitions = JSON.parse(json) as MilestoneFullDefinitions;
      return { ...res, fullDefinitions: fullDefinitions && typeof fullDefinitions === 'object' ? fullDefinitions : {} };
    } catch {
      return { ...res, fullDefinitions: {} };
    }
  },

  /** Get one definition by key from Aquifer. */
  async getDefinition(
    key: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; key?: string; value?: string; error?: string }> {
    return callPlatformBackend(`api/aquifer/definitions/${encodeURIComponent(key)}?scope=app`, { method: 'GET', ...options });
  },

  /**
   * Set milestone (or other) definitions in Aquifer. Serializes definitions under key "milestone_definitions".
   * Builds via Channel (aquifer-set-definition), game signs and submits via Channel execute.
   */
  async setDefinitions(
    definitions: Record<string, unknown>,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; error?: string }> {
    const opts = {
      identityFromCapOnly: true,
      corridorCapabilityObjectId: (options as CallPlatformBackendOptions)?.corridorCapabilityObjectId ?? getCorridorCapabilityObjectIdFromEnv(),
      corridorAdminCapabilityObjectId: (options as CallPlatformBackendOptions)?.corridorAdminCapabilityObjectId ?? getCorridorAdminCapabilityObjectIdFromEnv(),
      ...options,
    };
    const adminCapId = (opts as CallPlatformBackendOptions).corridorAdminCapabilityObjectId;
    if (!adminCapId?.startsWith('0x')) {
      return { success: false, error: 'Aquifer set definitions requires CorridorAdminCap. Set CORRIDOR_ADMIN_CAP_OBJECT_ID_* in game backend config/contracts.<network>.json.' };
    }
    const { getAdminWalletService } = await import('@/lib/services/wallet/admin/admin-wallet-service');
    const adminWallet = getAdminWalletService();
    const senderAddress = adminWallet.getAddress();
    const key = 'milestone_definitions';
    const value = encodeDefinitionValue(JSON.stringify(definitions));
    const graph = getObjectGraphWriteParams();
    if (!graph.definitionStoreObjectId?.startsWith('0x')) {
      return {
        success: false,
        error:
          'AQUIFER_DEFINITIONS_OBJECT_ID_* is required in config/contracts.<network>.json for Aquifer definition writes.',
      };
    }
    const batchRes = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'aquifer-set-definition',
            params: {
              key,
              value,
              corridorAdminCapabilityObjectId: adminCapId,
              senderAddress,
              ...(graph.ecosystemObjectId ? { ecosystemObjectId: graph.ecosystemObjectId } : {}),
              ...(graph.appObjectId ? { appObjectId: graph.appObjectId } : {}),
              definitionStoreObjectId: graph.definitionStoreObjectId,
            },
          },
        ],
      },
      opts
    );
    if (!batchRes.success || !batchRes.transactions?.length) {
      return { success: false, error: batchRes.error ?? batchRes.errors?.[0] ?? 'Channel build failed' };
    }
    const transactionBytesBase64 = batchRes.transactions[0];
    const txBytes = Buffer.from(transactionBytesBase64, 'base64');
    const signed = await adminWallet.getKeypair().signTransaction(txBytes);
    const signature = typeof signed === 'object' && signed !== null && 'signature' in signed
      ? (signed as { signature: string }).signature
      : String(signed);
    const result = await platformTxClient.executeSigned(
      { transactionBytesBase64, signature },
      opts
    );
    return result.success ? { success: true } : { success: false, error: result.error };
  },

  /** Get claimed IDs for a player (Sustain). */
  async getClaimed(
    address: string,
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; claimedIds?: string[]; error?: string }> {
    const q = new URLSearchParams({ player: address });
    const res = await callPlatformBackend<{
      success: boolean;
      milestoneIds?: number[];
      claimedMilestoneIds?: number[];
      error?: string;
    }>(`api/sustain/v2/claimed?${q.toString()}`, { method: 'GET', ...options });
    const ids = res.milestoneIds ?? res.claimedMilestoneIds ?? [];
    return { success: res.success, claimedIds: ids.map(String), error: res.error };
  },

  async evaluate(
    params: {
      address: string;
      definitionKey: string;
      stats?: Record<string, unknown>;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    eligible?: boolean;
    error?: string;
  }> {
    const milestoneId = Number((params as { milestoneId?: number }).milestoneId ?? params.definitionKey);
    return callPlatformBackend('api/sustain/v2/evaluate', {
      method: 'POST',
      body: JSON.stringify({
        playerAddress: params.address,
        milestoneId,
        rules: (params as { rules?: unknown }).rules,
        stats: params.stats,
      }),
      ...options,
    });
  },

  async claim(
    params: {
      address: string;
      claimId: string;
      definitionKey: string;
      stats?: Record<string, unknown>;
      adminWalletAddress?: string;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    address?: string;
    claimId?: string;
    definitionKey?: string;
    ecosystemId?: string;
    /** Unsigned tx(s) base64 — from Channel batch (only Channel builds). Sign with payerAddress and submit via channel execute. */
    transactions?: string[];
    payerAddress?: string;
    message?: string;
    error?: string;
  }> {
    const senderAddress = params.adminWalletAddress ?? options?.adminWalletAddress ?? options?.senderAddress ?? '';
    const body = {
      playerAddress: params.address,
      milestoneId: Number(params.claimId),
      senderAddress,
      rules: (params as { rules?: unknown }).rules,
    };
    const claimRes = await callPlatformBackend('api/sustain/v2/claim', {
      method: 'POST',
      body: JSON.stringify(body),
      ...options,
    }) as {
      success: boolean;
      channelBuildParams?: { operationId: string; params: Record<string, unknown> };
      payerAddress?: string;
      message?: string;
      error?: string;
    };
    if (!claimRes.success || !claimRes.channelBuildParams) {
      return claimRes;
    }
    const batchRes = await callPlatformBackend('api/channel/batch', {
      method: 'POST',
      body: JSON.stringify({
        operations: [{
          operationId: claimRes.channelBuildParams.operationId,
          params: claimRes.channelBuildParams.params,
        }],
      }),
      ...options,
    }) as { success?: boolean; transactions?: string[]; errors?: string[] };
    return {
      ...claimRes,
      transactions: batchRes.transactions ?? [],
      message: batchRes.transactions?.length
        ? 'Sign each transaction with payerAddress and submit via POST /api/channel/execute.'
        : claimRes.message,
    };
  },
};

/**
 * Insignia API Client — per-wallet progression state for the corridor app (opaque key → value, base64).
 * GET `api/insignia/{address}`. Definitions belong in Aquifer; app tuning in Helm.
 */
export const platformInsigniaClient = {
  async getPlayerConfig(
    walletAddress: string,
    options?: CallPlatformBackendOptions
  ): Promise<{
    success: boolean;
    address?: string;
    config?: Record<string, string>;
    configSource?: string;
    rankValue?: number | null;
    signalNftObjectId?: string | null;
    hasStatus?: boolean;
    updatedAtMs?: number | null;
    version?: number | null;
    active?: boolean;
    title?: string;
    tierKey?: string;
    error?: string;
  }> {
    const addr = walletAddress.trim();
    if (!addr.startsWith('0x')) {
      return { success: false, error: 'walletAddress must be a 0x Sui address' };
    }
    const res = await callPlatformBackend<{
      success?: boolean;
      status?: {
        rankValue?: number;
        tierKey?: string;
        title?: string;
        active?: boolean;
        signalNftObjectId?: string | null;
        updatedAtMs?: number;
        version?: number;
      };
      error?: string;
    }>(`api/insignia/${encodeURIComponent(addr)}?storage=v2&scope=app`, { method: 'GET', ...options });
    if (!res?.success) return { success: false, error: res?.error ?? 'Insignia status read failed' };
    const status = res.status;
    const tierKey = typeof status?.tierKey === 'string' ? status.tierKey : '';
    const updatedAtMs = typeof status?.updatedAtMs === 'number' && Number.isFinite(status.updatedAtMs) ? status.updatedAtMs : 0;
    const version = typeof status?.version === 'number' && Number.isFinite(status.version) ? status.version : 0;
    const hasStatus = Boolean(status?.active || version > 0 || updatedAtMs > 0 || tierKey.trim());
    const rank = status?.rankValue;
    const config: Record<string, string> = {};
    if (hasStatus && typeof rank === 'number' && Number.isFinite(rank)) {
      config.tier = Buffer.from(String(rank), 'utf8').toString('base64');
    }
    if (hasStatus && tierKey) config.tierKey = Buffer.from(tierKey, 'utf8').toString('base64');
    const signal = typeof status?.signalNftObjectId === 'string' ? status.signalNftObjectId.trim() : '';
    const title = typeof status?.title === 'string' ? status.title.trim() : '';
    return {
      success: true,
      address: addr,
      config,
      configSource: 'insignia-v2',
      hasStatus,
      rankValue: hasStatus && typeof rank === 'number' && Number.isFinite(rank) ? rank : null,
      signalNftObjectId: hasStatus && signal.startsWith('0x') ? signal : null,
      updatedAtMs: hasStatus ? updatedAtMs : null,
      version: hasStatus ? version : null,
      active: hasStatus ? status?.active === true : false,
      ...(title ? { title } : {}),
      ...(tierKey ? { tierKey } : {}),
    };
  },

  /**
   * Build (do not execute) a CorridorAdminCap-gated write to Insignia (per-wallet per-app).
   * Returns unsigned tx bytes (base64) which must be signed by `senderAddress` and submitted via Channel execute.
   *
   * Platform endpoint: POST /api/insignia/{address}
   * Body: { key, value, senderAddress } where value is base64 string (opaque).
   */
  async buildSetPlayerEntry(
    walletAddress: string,
    params: { key: string; valueBase64: string; senderAddress: string; signalNftObjectId?: string },
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; transaction?: string; error?: string }> {
    const addr = walletAddress.trim();
    if (!addr.startsWith('0x')) return { success: false, error: 'walletAddress must be a 0x Sui address' };
    const key = (params.key || '').trim();
    const value = (params.valueBase64 || '').trim();
    const senderAddress = (params.senderAddress || '').trim();
    if (!key) return { success: false, error: 'key is required' };
    if (!value) return { success: false, error: 'valueBase64 is required' };
    if (!senderAddress.startsWith('0x')) return { success: false, error: 'senderAddress must be a 0x Sui address' };
    if (key !== 'tier') {
      return { success: false, error: 'Insignia v2 stores player status (tier/rank), not arbitrary config keys' };
    }
    let rankValue = 0;
    try {
      rankValue = Number(Buffer.from(value, 'base64').toString('utf8'));
    } catch {
      rankValue = Number.NaN;
    }
    if (!Number.isFinite(rankValue)) return { success: false, error: 'tier value must be a number' };
    const signalNftObjectId = params.signalNftObjectId?.trim() ?? '';
    const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
    const built = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'insignia-v2-set-status',
            params: {
              playerAddress: addr,
              tierKey: String(rankValue),
              rankValue,
              title: '',
              scope: 'app',
              appExecutorCapObjectId,
              gameWalletAddress: senderAddress,
              ...(signalNftObjectId.startsWith('0x') ? { signalNftObjectId } : {}),
            },
          },
        ],
      },
      options
    );
    const res = {
      success: built.success && Boolean(built.transactions?.[0]),
      transactionBytesBase64: built.transactions?.[0],
      error: built.errors?.[0] ?? built.error,
    } as { success?: boolean; transaction?: string; transactionBytesBase64?: string; error?: string };

    // Platform returns `transactionBytesBase64`; normalize to `transaction` for game-side helpers.
    if (res && res.success === true) {
      return {
        success: true,
        transaction: (res.transaction ?? res.transactionBytesBase64) as string | undefined,
      };
    }
    return { success: false, error: res?.error ?? 'Failed to build insignia set tx' };
  },

  /**
   * Build (do not execute) a CorridorAdminCap-gated delete from Insignia (per-wallet per-app).
   * Returns unsigned tx bytes (base64) which must be signed by `senderAddress` and submitted via Channel execute.
   *
   * Platform endpoint: DELETE /api/insignia/{address}?key=...
   */
  async buildRemovePlayerEntry(
    walletAddress: string,
    params: { key: string; senderAddress: string },
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; transaction?: string; error?: string }> {
    const addr = walletAddress.trim();
    if (!addr.startsWith('0x')) return { success: false, error: 'walletAddress must be a 0x Sui address' };
    const key = (params.key || '').trim();
    const senderAddress = (params.senderAddress || '').trim();
    if (!key) return { success: false, error: 'key is required' };
    if (!senderAddress.startsWith('0x')) return { success: false, error: 'senderAddress must be a 0x Sui address' };
    const q = new URLSearchParams({ key });
    const res = await callPlatformBackend(`api/insignia/${encodeURIComponent(addr)}?${q.toString()}`, {
      method: 'DELETE',
      body: JSON.stringify({ senderAddress }),
      ...options,
    }) as { success?: boolean; transaction?: string; transactionBytesBase64?: string; error?: string };

    if (res && res.success === true) {
      return {
        success: true,
        transaction: (res.transaction ?? res.transactionBytesBase64) as string | undefined,
      };
    }
    return { success: false, error: res?.error ?? 'Failed to build insignia remove tx' };
  },
};

/**
 * App Config API Client (Helm)
 * App-, game-, and utility-level behavior config (how the app behaves). GET returns all config entries; values are base64.
 * Use for pack_configs, min_token_balance, ticket_bundles, feature flags, etc. Definitions → Aquifer; player state → Insignia.
 */
/** Decoded event distribution config from Helm (Phase 2). */
export interface EventDistributionConfigFromPlatform {
  grace_period_ms?: number;
  auto_distribute?: boolean;
  max_retries?: number;
  max_concurrent_distributions?: number;
}

export const platformAppConfigClient = {
  async getAppConfig(options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    config?: Record<string, string>;
    configSource?: string;
    error?: string;
  }> {
    return callPlatformBackend('api/helm', { method: 'GET', ...options });
  },

  /**
   * Get decoded event_distribution_config from platform (Helm). Used for grace period and distribution policy.
   * Returns null when platform is unavailable or key is not set.
   */
  async getEventDistributionConfig(options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    eventDistributionConfig?: EventDistributionConfigFromPlatform | null;
    error?: string;
  }> {
    try {
      const res = await callPlatformBackend('api/helm/event-distribution-config', { method: 'GET', ...options });
      return {
        success: res.success === true,
        eventDistributionConfig: res.eventDistributionConfig ?? null,
      };
    } catch (e) {
      return { success: false, eventDistributionConfig: null, error: e instanceof Error ? e.message : String(e) };
    }
  },

  /**
   * Get decoded creator_reward_config from platform (Helm). Used for creator reward policy (pay from pool first).
   */
  async getCreatorRewardConfig(options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    creatorRewardConfig?: {
      creator_reward_enabled?: boolean;
      creator_reward_creation_fee_usd_cents?: number;
      creator_reward_boost_percentage?: number;
      creator_reward_standard_percentage?: number;
      creator_reward_token?: 'MEWS' | 'SUI' | 'USDC';
    } | null;
    error?: string;
  }> {
    try {
      const res = await callPlatformBackend('api/helm/creator-reward-config', { method: 'GET', ...options });
      return {
        success: res.success === true,
        creatorRewardConfig: res.creatorRewardConfig ?? null,
      };
    } catch (e) {
      return { success: false, creatorRewardConfig: null, error: e instanceof Error ? e.message : String(e) };
    }
  },

  /**
   * Set one app config entry. Body: { key, value } (value base64). Requires ecosystem API key and sender (adminWalletAddress or senderAddress).
   * Platform expects senderAddress in body when returning a tx to sign.
   */
  async setAppConfig(
    params: { key: string; value: string; adminWalletAddress?: string; senderAddress?: string },
    options?: CallPlatformBackendOptions
  ): Promise<{ success: boolean; transactionBytesBase64?: string; message?: string; digest?: string; error?: string }> {
    const senderAddress = params.senderAddress ?? params.adminWalletAddress;
    const body = { key: params.key, value: params.value, ...(senderAddress ? { senderAddress } : {}) };
    return callPlatformBackend('api/helm', {
      method: 'POST',
      body: JSON.stringify(body),
      ...options,
    });
  },
};

/**
 * Config API Client
 * Platform config (network, rpcUrl, walletModuleUrl, etc.) for frontend or game.
 * Pass options.ecosystemId or rely on ECOSYSTEM_ID from env (no default).
 */
export const platformConfigClient = {
  async getConfig(options?: CallPlatformBackendOptions): Promise<{
    success: boolean;
    network?: string;
    rpcUrl?: string;
    walletModuleUrl?: string;
    storageKey?: string;
    error?: string;
  }> {
    return callPlatformBackend('api/estuary/connect', { method: 'GET', ...options });
  },
};

/** Aligns with platform `getWalletBalance` default when `coinType` is omitted. */
const SONAR_BALANCE_DEFAULT_COIN_TYPE = '0x2::sui::SUI';

/**
 * Sonar balance (read-only chain query) via POST /api/sonar/batch (getBalance leg).
 * Same response shape as the legacy GET /api/sonar/balance/[address] helper for callers.
 * Gatekeeping (min balance) is game-specific — apply in game routes.
 */
export const platformSonarBalanceClient = {
  async getBalance(
    address: string,
    options?: CallPlatformBackendOptions & { coinType?: string }
  ): Promise<{
    success: boolean;
    address: string;
    totalBalance: string;
    coinType: string;
    error?: string;
  }> {
    const { coinType: coinTypeOpt, ...rest } = options ?? {};
    const trimmed = coinTypeOpt?.trim();
    const params: Record<string, unknown> = { owner: address };
    if (trimmed) params.coinType = trimmed;
    const coinTypeLabel = trimmed || SONAR_BALANCE_DEFAULT_COIN_TYPE;

    const batch = await callPlatformSonarBatch([{ id: 'balance', method: 'getBalance', params }], rest);
    if (!batch.success) {
      return {
        success: false,
        address,
        totalBalance: '0',
        coinType: coinTypeLabel,
        error: batch.error,
      };
    }
    const item = batch.results.find((r) => r.id === 'balance') ?? batch.results[0];
    if (!item) {
      return {
        success: false,
        address,
        totalBalance: '0',
        coinType: coinTypeLabel,
        error: 'Sonar batch: empty results',
      };
    }
    if (!item.success) {
      return {
        success: false,
        address,
        totalBalance: '0',
        coinType: coinTypeLabel,
        error: item.error,
      };
    }
    const data = item.data as { totalBalance?: string; coinType?: string };
    const totalBalance = data?.totalBalance != null ? String(data.totalBalance) : '0';
    const coinType =
      typeof data?.coinType === 'string' && data.coinType.trim() !== '' ? data.coinType : coinTypeLabel;
    return {
      success: true,
      address,
      totalBalance,
      coinType,
    };
  },
};

/** @deprecated Use platformSonarBalanceClient.getBalance; kept for compatibility. */
export const platformTokensClient = platformSonarBalanceClient;

/**
 * Sign pre-built transaction bytes and submit via platform (POST /api/channel/execute).
 * All transaction execution goes through the channel; use this when you have bytes from buildBatchViaChannel or buildTransactionBytesWithClient.
 */
export async function signAndExecuteSigned(params: {
  keypair: import('@mysten/sui/cryptography').Keypair;
  transactionBytesBase64: string;
  options?: CallPlatformBackendOptions;
}): Promise<{ success: boolean; digest?: string; error?: string; objectChanges?: unknown }> {
  const { keypair, transactionBytesBase64, options } = params;
  const txBytesBuf = Buffer.from(transactionBytesBase64, 'base64');
  const signed = await keypair.signTransaction(txBytesBuf);
  const signature = typeof signed === 'object' && signed !== null && 'signature' in signed
    ? (signed as { signature: string }).signature
    : String(signed);
  return platformTxClient.executeSigned(
    { transactionBytesBase64, signature },
    options
  );
}

/**
 * Build a transaction using the given client (e.g. for gas price). Use only when no channel build exists for this operation.
 * Prefer buildBatchViaChannel so building also goes through the platform.
 */
export async function buildTransactionBytesWithClient(
  txb: import('@mysten/sui/transactions').Transaction,
  client: import('@mysten/sui/client').SuiClient
): Promise<string> {
  const txBytes = await txb.build({ client });
  const buf = Buffer.isBuffer(txBytes)
    ? txBytes
    : Buffer.from(txBytes instanceof Uint8Array ? txBytes : new Uint8Array(txBytes as ArrayBuffer));
  return buf.toString('base64');
}

/**
 * Build a transaction via platform (or with client if provided), sign with keypair, and submit via platform (POST /api/channel/execute).
 * When client is omitted, builds transaction kind bytes locally and uses platform Sonar buildTransaction (no direct chain). Prefer omitting client.
 */
export async function signAndSubmitViaPlatform(params: {
  /** Optional: use only when platform build fails (e.g. unresolved refs). When omitted, build goes through platform Sonar buildTransaction. */
  client?: import('@mysten/sui/client').SuiClient;
  keypair: import('@mysten/sui/cryptography').Keypair;
  /** Transaction to build and submit */
  txb: import('@mysten/sui/transactions').Transaction;
  options?: CallPlatformBackendOptions;
}): Promise<{ success: boolean; digest?: string; error?: string }> {
  const { client, keypair, txb, options } = params;
  let transactionBytesBase64: string;
  if (client) {
    transactionBytesBase64 = await buildTransactionBytesWithClient(txb, client);
  } else {
    const sender = (keypair as { toSuiAddress: () => string }).toSuiAddress();
    const kindBytes = await (txb as { build: (opts: { onlyTransactionKind?: boolean }) => Promise<Uint8Array> }).build({ onlyTransactionKind: true });
    const gasBudget = (txb as { getData?: () => { gasData?: { budget?: number } } }).getData?.()?.gasData?.budget;
    const built = await platformSonarClient.buildTransaction({
      transactionKindBytesBase64: toBase64(kindBytes),
      sender,
      gasBudget: typeof gasBudget === 'number' ? gasBudget : undefined,
    });
    transactionBytesBase64 = built.transactionBytesBase64;
  }
  return signAndExecuteSigned({ keypair, transactionBytesBase64, options });
}

/**
 * Build one or more transactions via Aqueduct Channel (POST /api/channel/batch).
 * Uses dry-run for gas estimation. Returns unsigned tx(s) for the game to sign and submit via executeSigned.
 */
export async function buildBatchViaChannel(
  params: {
    operations: Array<{ operationId: string; params: Record<string, unknown> }>;
  },
  options?: CallPlatformBackendOptions
): Promise<{
  success: boolean;
  transactions?: string[];
  errors?: string[];
  gasEstimateMist?: number;
  error?: string;
  /** e.g. create-holdings when store-cart-purchase ensureHoldings finds no bag. */
  phase?: string;
  message?: string;
}> {
  const body: { operations: typeof params.operations } = {
    operations: params.operations,
  };
  return callPlatformBackend('api/channel/batch', {
    method: 'POST',
    body: JSON.stringify(body),
    ...options,
  });
}

/**
 * Submit a signed transaction via platform (POST /api/channel/execute).
 * Use when platform returns tx bytes and game signs; game sends signed tx to platform to submit (no direct SuiClient).
 */
export const platformTxClient = {
  async executeSigned(
    params: { transactionBytesBase64: string; signature: string },
    options?: ChannelExecuteSignedOptions
  ): Promise<{
    success: boolean;
    digest?: string;
    effects?: unknown;
    objectChanges?: unknown;
    results?: unknown;
    events?: Array<{ type: string; parsedJson?: Record<string, unknown> }>;
    error?: string;
  }> {
    const { channelExecuteLogContext, ...restOptions } = options ?? {};
    const txLen = params.transactionBytesBase64?.length ?? 0;
    const ctx = channelExecuteLogContext;
    if (ctx && Object.keys(ctx).length > 0) {
      PlatformLogger.info('[CHANNEL] executeSigned request', {
        ...ctx,
        transactionBytesBase64Length: txLen,
      });
    }

    const result = await callPlatformBackend<{
      success: boolean;
      digest?: string;
      effects?: unknown;
      objectChanges?: unknown;
      results?: unknown;
      events?: Array<{ type: string; parsedJson?: Record<string, unknown> }>;
      error?: string;
    }>('api/channel/execute', {
      method: 'POST',
      body: JSON.stringify({
        transactionBytesBase64: params.transactionBytesBase64,
        signature: params.signature,
      }),
      ...restOptions,
    });

    if (!result.success) {
      const err = String(result.error ?? '');
      const errLower = err.toLowerCase();
      PlatformLogger.error('[CHANNEL] executeSigned failed', {
        ...(ctx ?? {}),
        transactionBytesBase64Length: txLen,
        errorLength: err.length,
        errorPrefix: err.slice(0, 800),
        looksLikeDynamicFieldAddAbort:
          errLower.includes('identifier("dynamic_field")') &&
          errLower.includes('function_name: some("add")') &&
          errLower.includes(' in command'),
      });
    } else if (ctx && Object.keys(ctx).length > 0) {
      PlatformLogger.transaction('[CHANNEL] executeSigned ok', {
        ...ctx,
        digest: result.digest,
      });
    }

    return result;
  },
};

/**
 * Gauge: price discovery from the platform (single source of truth for token USD values).
 * GET /api/gauge. Use when the game should align token values with the platform (e.g. ticket value, store).
 */
export const platformGaugeClient = {
  async getTokenPrices(
    options?: CallPlatformBackendOptions & { coinType?: string }
  ): Promise<{
    success: boolean;
    prices?: { sui: number; usdc: number; mews?: number; extras?: Record<string, number> };
    sources?: { sui: string; usdc: string; mews?: string; extras?: Record<string, string> };
    timestamp?: number;
    error?: string;
  }> {
    const coinType = options?.coinType?.trim();
    const { coinType: _coinType, ...callOptions } = options ?? {};
    const path =
      coinType && coinType.includes('::')
        ? `api/gauge?coinType=${encodeURIComponent(coinType)}`
        : 'api/gauge';
    return callPlatformBackend(path, { method: 'GET', ...callOptions });
  },
};

export function getDefaultBadgeCollectionId(_ecosystemId?: string): string {
  // Primary source: backend config (contracts.badgeCollectionName), which comes from
  // config/contracts.<network>.json via BADGE_COLLECTION_NAME, without requiring .env.
  const fromConfig = getConfig().contracts.badgeCollectionName?.trim();
  if (fromConfig) return fromConfig;

  // Optional override: env var, if explicitly set.
  const fromEnv =
    typeof process !== 'undefined' && process.env.BADGE_COLLECTION_NAME?.trim();
  if (fromEnv) return fromEnv;

  // Final fallback: baked-in default to keep behavior stable if config is missing.
  return 'SuiTwo Shooter Game Player Badges';
}

function moveObjectType(obj: unknown): string {
  const record = obj as { data?: { type?: string }; type?: string };
  const data = record?.data ?? record;
  return typeof data?.type === 'string' ? data.type : '';
}

/**
 * Check if an address owns a platform-minted soulbound badge (ShipyardNFT).
 * Sends only X-Corridor-Capability-Object-Id and X-API-Key; platform derives ecosystem/app from the cap.
 * IMPORTANT: collectionId filtering is OPTIONAL.
 * Historically, the game treated "any Shipyard soulbound badge for this corridor/app" as valid.
 * Passing a collectionId can break previously-minted badges if the collection name/config changes.
 */
export async function getHasSoulboundBadge(
  address: string,
  options?: CallPlatformBackendOptions & { collectionId?: string }
): Promise<{ success: boolean; hasBadge: boolean; badgeId?: string; error?: string }> {
  const q = new URLSearchParams({ address });
  const collectionId = options?.collectionId;
  if (typeof collectionId === 'string' && collectionId.trim() !== '') {
    q.set('collectionId', collectionId.trim());
  }
  const res = await callPlatformBackend<{
    success?: boolean;
    hasBadge?: boolean;
    hasSoulbound?: boolean;
    badgeId?: string;
    objectId?: string;
    error?: string;
  }>(`api/shipyard/has-badge?${q.toString()}`, {
    ...options,
    method: 'GET',
    identityFromCapOnly: true,
    corridorCapabilityObjectId: options?.corridorCapabilityObjectId ?? (getCorridorCapabilityObjectIdFromEnv() || undefined),
  });
  const badgeId = (res.badgeId || res.objectId || '').trim();
  if (!badgeId) {
    return {
      success: res.success !== false,
      hasBadge: false,
      ...(res.error ? { error: res.error } : {}),
    };
  }
  let objectType = '';
  try {
    const obj = await platformSonarClient.getObject(badgeId, { showType: true });
    objectType = moveObjectType(obj);
  } catch (err) {
    return {
      success: false,
      hasBadge: false,
      error: err instanceof Error ? err.message : 'Could not read the reported badge object',
    };
  }
  if (!objectType.includes(SOULBOUND_NFT_TYPE_FRAGMENT)) {
    return { success: true, hasBadge: false };
  }
  return {
    success: res.success !== false,
    hasBadge: res.hasBadge === true || res.hasSoulbound === true,
    badgeId,
    ...(res.error ? { error: res.error } : {}),
  };
}

/** Match `SoulboundNFT` in Sui `objectChanges` after a Shipyard soulbound mint. */
const SOULBOUND_NFT_TYPE_FRAGMENT = '::shipyard::SoulboundNFT';

export function findSoulboundNftCreatedObjectId(objectChanges: unknown): string | undefined {
  if (!Array.isArray(objectChanges)) return undefined;
  for (const raw of objectChanges) {
    if (!raw || typeof raw !== 'object') continue;
    const ch = raw as Record<string, unknown>;
    if (ch.type !== 'created') continue;
    const objectType = String(ch.objectType ?? ch.object_type ?? '');
    if (!objectType.includes(SOULBOUND_NFT_TYPE_FRAGMENT)) continue;
    const id = ch.objectId ?? ch.object_id;
    if (typeof id === 'string' && id.startsWith('0x')) return id;
  }
  return undefined;
}

/** Match `SoulboundMintPermit` in Sui `objectChanges` after `issue_soulbound_mint_permit`. */
const SOULBOUND_MINT_PERMIT_TYPE_FRAGMENT = '::shipyard::SoulboundMintPermit';

export function findSoulboundMintPermitCreatedObjectId(objectChanges: unknown): string | undefined {
  if (!Array.isArray(objectChanges)) return undefined;
  for (const raw of objectChanges) {
    if (!raw || typeof raw !== 'object') continue;
    const ch = raw as Record<string, unknown>;
    if (ch.type !== 'created') continue;
    const objectType = String(ch.objectType ?? ch.object_type ?? '');
    if (!objectType.includes(SOULBOUND_MINT_PERMIT_TYPE_FRAGMENT)) continue;
    const id = ch.objectId ?? ch.object_id;
    if (typeof id === 'string' && id.startsWith('0x')) return id;
  }
  return undefined;
}

/**
 * Build tx that issues a `SoulboundMintPermit` to the player. Game admin wallet must sign and execute (owns `CorridorAdminCap`).
 */
export async function buildShipyardIssueSoulboundMintPermit(
  params: {
    recipient: string;
    sender: string;
    metadata?: Record<string, unknown>;
    collectionId?: string;
  },
  options?: CallPlatformBackendOptions
): Promise<{ success: boolean; transaction?: string; error?: string }> {
  if (!params.recipient.startsWith('0x')) {
    return { success: false, error: 'recipient is required and must be a valid Sui address (0x...)' };
  }
  if (!params.sender.startsWith('0x')) {
    return { success: false, error: 'sender must be the game admin address (0x...) that owns CorridorAdminCap' };
  }
  const metadata = params.metadata ?? {};
  const name = typeof metadata.name === 'string' ? metadata.name.trim() : '';
  const imageUrl = typeof metadata.image_url === 'string' ? metadata.image_url.trim() : '';
  if (!name || !imageUrl) {
    return {
      success: false,
      error: 'metadata.name and metadata.image_url are required (non-empty strings) for Shipyard permit issue.',
    };
  }
  const corridorAdminCapId = (options?.corridorAdminCapabilityObjectId ?? getCorridorAdminCapabilityObjectIdFromEnv())?.trim();
  if (!corridorAdminCapId?.startsWith('0x')) {
    return {
      success: false,
      error:
        'CORRIDOR_ADMIN_CAP_OBJECT_ID (or corridorAdminCapabilityObjectId in options) is required for shipyard-issue-soulbound-mint-permit.',
    };
  }
  const collectionId =
    typeof params.collectionId === 'string' && params.collectionId.trim() !== ''
      ? params.collectionId.trim()
      : undefined;
  const graph = getObjectGraphWriteParams();
  const opts = {
    identityFromCapOnly: true,
    corridorCapabilityObjectId: options?.corridorCapabilityObjectId ?? (getCorridorCapabilityObjectIdFromEnv() || undefined),
    ...options,
  };
  const res = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'shipyard-issue-soulbound-mint-permit',
          params: {
            recipient: params.recipient,
            sender: params.sender,
            ...(collectionId ? { collectionId } : {}),
            corridorAdminCapId,
            metadata: params.metadata ?? {},
            ...(graph.ecosystemObjectId ? { ecosystemObjectId: graph.ecosystemObjectId } : {}),
            ...(graph.appObjectId ? { appObjectId: graph.appObjectId } : {}),
            ...(graph.collectionRootObjectId
              ? { collectionRootObjectId: graph.collectionRootObjectId }
              : {}),
          },
        },
      ],
    },
    opts
  );
  if (!res.success) {
    return { success: false, error: res.error ?? res.errors?.[0] ?? 'Build failed' };
  }
  const transaction = res.transactions?.[0];
  if (!transaction) {
    return { success: false, error: res.errors?.[0] ?? 'No transaction returned' };
  }
  return { success: true, transaction };
}

/**
 * Build tx that consumes a `SoulboundMintPermit` and mints the soulbound NFT. **Player** (`sender`) signs.
 */
export async function buildShipyardMintSoulboundWithPermit(
  params: { sender: string; permitObjectId: string; embeddedImage?: boolean },
  options?: CallPlatformBackendOptions
): Promise<{ success: boolean; transaction?: string; error?: string }> {
  if (!params.sender.startsWith('0x')) {
    return { success: false, error: 'sender (player 0x address) is required' };
  }
  if (!params.permitObjectId.startsWith('0x')) {
    return { success: false, error: 'permitObjectId (0x...) is required' };
  }
  const opts = {
    identityFromCapOnly: true,
    corridorCapabilityObjectId: options?.corridorCapabilityObjectId ?? (getCorridorCapabilityObjectIdFromEnv() || undefined),
    ...options,
  };
  const res = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'shipyard-mint-soulbound-with-permit',
          params: {
            sender: params.sender,
            permitObjectId: params.permitObjectId,
            embeddedImage: params.embeddedImage === true,
          },
        },
      ],
    },
    opts
  );
  if (!res.success) {
    return { success: false, error: res.error ?? res.errors?.[0] ?? 'Build failed' };
  }
  const transaction = res.transactions?.[0];
  if (!transaction) {
    return { success: false, error: res.errors?.[0] ?? 'No transaction returned' };
  }
  return { success: true, transaction };
}

/**
 * Build a single PTB for badge mint that includes **game fee payment** (player → game admin) and **Shipyard mint** (consume permit).
 * Player signs once.
 */
/**
 * Build Shipyard soulbound badge mint transaction via Channel (shipyard-mint).
 * Returns unsigned tx (base64) for the signer to sign; then submit via platformTxClient.executeSigned.
 * Sends only X-Corridor-Capability-Object-Id and X-API-Key; platform derives ecosystem/app from the cap.
 *
 * Shipyard requires: recipient (0x), metadata.name (non-empty), metadata.image_url (non-empty).
 * Channel `shipyard-mint` uses `mint_with_corridor_admin_cap`; the **signer must own `corridorAdminCapId`** (e.g. game admin self-mint).
 * **Player** badge mint from the app uses permit issue + `buildShipyardMintSoulboundWithPermit` inside `BadgeService.buildMintBadgeTransaction`.
 * Optional: collectionId, metadata.description, metadata.attributes, etc.
 */
export async function buildShipyardBadgeMint(
  params: { recipient: string; sender?: string; metadata?: Record<string, unknown>; collectionId?: string },
  options?: CallPlatformBackendOptions
): Promise<{ success: boolean; transaction?: string; error?: string }> {
  if (!params.recipient || !params.recipient.startsWith('0x')) {
    return { success: false, error: 'recipient is required and must be a valid Sui address (0x...)' };
  }
  const metadata = params.metadata ?? {};
  const name = typeof metadata.name === 'string' ? metadata.name.trim() : '';
  const imageUrl = typeof metadata.image_url === 'string' ? metadata.image_url.trim() : '';
  if (!name || !imageUrl) {
    return {
      success: false,
      error: 'metadata.name and metadata.image_url are required (non-empty strings) for Shipyard mint.',
    };
  }
  const corridorAdminCapId = (options?.corridorAdminCapabilityObjectId ?? getCorridorAdminCapabilityObjectIdFromEnv())?.trim();
  if (!corridorAdminCapId?.startsWith('0x')) {
    return {
      success: false,
      error:
        'CORRIDOR_ADMIN_CAP_OBJECT_ID (or corridorAdminCapabilityObjectId in options) is required for shipyard-mint; platform builds mint_with_corridor_admin_cap.',
    };
  }
  const collectionId =
    typeof params.collectionId === 'string' && params.collectionId.trim() !== ''
      ? params.collectionId.trim()
      : undefined;
  const sender = params.sender && params.sender.startsWith('0x') ? params.sender : params.recipient;
  const graph = getObjectGraphWriteParams();
  const opts = {
    identityFromCapOnly: true,
    corridorCapabilityObjectId: options?.corridorCapabilityObjectId ?? (getCorridorCapabilityObjectIdFromEnv() || undefined),
    ...options,
  };
  const res = await buildBatchViaChannel(
    {
      operations: [
        {
          operationId: 'shipyard-mint',
          params: {
            recipient: params.recipient,
            sender,
            soulbound: true,
            ...(collectionId ? { collectionId } : {}),
            corridorAdminCapId,
            metadata: params.metadata ?? {},
            ...(graph.ecosystemObjectId ? { ecosystemObjectId: graph.ecosystemObjectId } : {}),
            ...(graph.appObjectId ? { appObjectId: graph.appObjectId } : {}),
            ...(graph.collectionRootObjectId
              ? { collectionRootObjectId: graph.collectionRootObjectId }
              : {}),
          },
        },
      ],
    },
    opts
  );
  if (!res.success) {
    return { success: false, error: res.error ?? res.errors?.[0] ?? 'Build failed' };
  }
  const transaction = res.transactions?.[0];
  if (!transaction) {
    return { success: false, error: res.errors?.[0] ?? 'No transaction returned' };
  }
  return { success: true, transaction };
}

/**
 * Build Shipyard soulbound badge upgrade transaction. Returns unsigned tx (base64) for the player to sign and submit.
 * Tier definitions (name, image_url for metadata) should come from platform app-config (badgeConfig derived from Aquifer badge_discounts_and_thresholds); see docs/platform/nft/BADGE_TIER_PLATFORM_FLOW.md.
 * Sends only X-Corridor-Capability-Object-Id and X-API-Key; platform derives ecosystem/app from the cap.
 */
export async function buildShipyardBadgeUpgrade(
  params: {
    sender: string;
    nftObjectId: string;
    metadata: { name: string; image_url: string; description?: string; [k: string]: unknown };
  },
  options?: CallPlatformBackendOptions
): Promise<{ success: boolean; transactionBytesBase64?: string; transaction?: string; message?: string; error?: string }> {
  const res = await callPlatformBackend<{ success: boolean; transactionBytesBase64?: string; message?: string; error?: string }>(
    'api/shipyard/set-metadata',
    {
      ...options,
      method: 'POST',
      identityFromCapOnly: true,
      corridorCapabilityObjectId: options?.corridorCapabilityObjectId ?? (getCorridorCapabilityObjectIdFromEnv() || undefined),
      body: JSON.stringify({
        sender: params.sender,
        nftObjectId: params.nftObjectId,
        soulbound: true,
        metadata: params.metadata,
      }),
    }
  );
  return { ...res, transaction: res.transactionBytesBase64 };
}

/**
 * Badge tier config used by NFT metadata / upgrade flows.
 * For MVP, we derive it from the same Aquifer definition that powers badgeConfig (badge_discounts_and_thresholds).
 */
export interface BadgeTierConfig {
  thresholds: number[];
  tiers: Array<{
    tier: number;
    label: string;
    minGames: number;
    imageUrl: string;
    storeDiscount: number;
    gameplayDiscount: number;
  }>;
}

/** Same shape as platform / game `badgeConfig` (Aquifer badge_discounts_and_thresholds). */
export type BadgeConfigThresholdInput = {
  thresholds?: number[];
  storeDiscounts?: number[];
  gameplayDiscounts?: number[];
};

/**
 * Pure: build tier upgrade thresholds from badgeConfig (no I/O).
 * Matches GET /api/game-config and menu bootstrap `gameConfig.config.badgeConfig`.
 */
export function badgeConfigToBadgeTierConfig(
  cfg: BadgeConfigThresholdInput | null | undefined
): BadgeTierConfig | null {
  if (!cfg) return null;
  const thresholds = Array.isArray(cfg.thresholds) ? cfg.thresholds : [];
  const tiers: BadgeTierConfig['tiers'] = thresholds.map((minGames, idx) => ({
    tier: idx + 1,
    label: ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary'][idx] ?? `Tier ${idx + 1}`,
    minGames,
    imageUrl: '',
    storeDiscount: Array.isArray(cfg.storeDiscounts) ? cfg.storeDiscounts[idx] ?? 0 : 0,
    gameplayDiscount: Array.isArray(cfg.gameplayDiscounts) ? cfg.gameplayDiscounts[idx] ?? 0 : 0,
  }));
  return { thresholds, tiers };
}

/**
 * Get badge tier definitions from the platform by reusing the badgeConfig already loaded via app-config.
 * Returns null if badgeConfig is missing, so callers can fall back to defaults.
 */
export async function getBadgeTierConfigFromPlatform(
  options?: CallPlatformBackendOptions
): Promise<BadgeTierConfig | null> {
  const appConfig = await fetchPlatformAppConfig().catch(() => null);
  return badgeConfigToBadgeTierConfig(appConfig?.badgeConfig ?? null);
}

export type PlatformSonarBatchItemResult =
  | { id: string; success: true; data: unknown }
  | { id: string; success: false; error: string };

export type PlatformSonarBatchResponse =
  | { success: true; results: PlatformSonarBatchItemResult[] }
  | { success: false; error: string };

/** One leg for POST api/sonar/batch (matches platform SonarBatchOperationInput). */
export type PlatformSonarBatchOperationInput = {
  id: string;
  method: string;
  params?: Record<string, unknown>;
  /** Platform merges all pages for getDynamicFields, getCoins, getOwnedObjects, queryEvents. */
  autoPaginate?: boolean;
  maxPages?: number;
  maxRows?: number;
};

function isLogSonarBatchLoud(): boolean {
  const v = process.env.LOG_SONAR_BATCH?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/**
 * Multiple independent Sonar reads in one HTTP round-trip (platform POST /api/sonar/batch).
 * Platform enforces a per-request operation cap (currently 32).
 *
 * Prefer platform-owned HTTP endpoints when a flow is shared across apps (catalog, events list, etc.);
 * use this from the game for ad-hoc multi-reads that are game-specific. The platform runs the same
 * `executeSonarBatch` in-process for those routes.
 *
 * Per-operation `autoPaginate` (getDynamicFields, getCoins, getOwnedObjects, queryEvents): platform
 * follows cursors server-side and returns merged `data` (see platform `sonar-batch.ts` caps).
 *
 * Verification: set `LOG_SONAR_BATCH=true` in the game backend `.env` and grep logs for `[SONAR_BATCH]`.
 * On the platform, set the same env to log when the batch route handles a request.
 */
export async function callPlatformSonarBatch(
  operations: ReadonlyArray<PlatformSonarBatchOperationInput>,
  options?: CallPlatformBackendOptions
): Promise<PlatformSonarBatchResponse> {
  const summary = {
    path: 'api/sonar/batch',
    opCount: operations.length,
    methods: operations.map((o) => o.method),
    ids: operations.map((o) => o.id),
  };
  if (isLogSonarBatchLoud()) {
    PlatformLogger.info('[SONAR_BATCH] game → platform', summary);
  } else {
    PlatformLogger.debug('[SONAR_BATCH] game → platform', summary);
  }

  return callPlatformBackend<PlatformSonarBatchResponse>('api/sonar/batch', {
    method: 'POST',
    body: JSON.stringify({ operations: [...operations] }),
    ...options,
  });
}

async function sonarSingleOp(
  method: string,
  params: Record<string, unknown>,
  options?: CallPlatformBackendOptions
): Promise<unknown> {
  const res = await callPlatformSonarBatch([{ id: '0', method, params }], options);
  if (!res.success) throw new Error(res.error || 'Sonar batch failed');
  const item = res.results[0];
  if (!item) throw new Error('Sonar batch: empty results');
  if (!item.success) throw new Error(item.error || `${method} failed`);
  return item.data;
}

/**
 * Aqueduct Sonar — read-only chain queries via platform POST /api/sonar/batch (one op per call; same path as multi-op batching).
 */
export const platformSonarClient = {
  async getObject(
    id: string,
    options?: { showContent?: boolean; showOwner?: boolean; showType?: boolean; showDisplay?: boolean; showPreviousTransaction?: boolean; showStorageRebate?: boolean; showBcs?: boolean }
  ): Promise<unknown> {
    return sonarSingleOp('getObject', { id, options: options ?? {} });
  },

  async getDynamicFields(params: { parentId: string; limit?: number; cursor?: string }): Promise<unknown> {
    return sonarSingleOp('getDynamicFields', {
      parentId: params.parentId,
      limit: params.limit ?? 50,
      cursor: params.cursor,
    });
  },

  async getTransactionBlock(params: { digest: string; options?: Record<string, unknown> }): Promise<unknown> {
    return sonarSingleOp('getTransactionBlock', { digest: params.digest, options: params.options });
  },

  async getDynamicFieldObject(params: { parentId: string; name: unknown }): Promise<unknown> {
    return sonarSingleOp('getDynamicFieldObject', { parentId: params.parentId, name: params.name });
  },

  async waitForTransaction(params: {
    digest: string;
    options?: Record<string, unknown>;
    timeout?: number;
    pollInterval?: number;
  }): Promise<unknown> {
    return sonarSingleOp('waitForTransaction', {
      digest: params.digest,
      options: params.options,
      timeout: params.timeout,
      pollInterval: params.pollInterval,
    });
  },

  /** Call with transactionBlockBytes (base64). For Transaction objects use getSonarClient().devInspectTransactionBlock. */
  async devInspectTransactionBlock(params: { sender: string; transactionBlockBytes: string }): Promise<unknown> {
    return sonarSingleOp('devInspectTransactionBlock', {
      sender: params.sender,
      transactionBlockBytes: params.transactionBlockBytes,
    });
  },

  async getCoins(params: { owner: string; coinType?: string; limit?: number; cursor?: string }): Promise<unknown> {
    return sonarSingleOp('getCoins', {
      owner: params.owner,
      coinType: params.coinType,
      limit: params.limit ?? 50,
      cursor: params.cursor,
    });
  },

  async getBalance(params: { owner: string; coinType?: string }): Promise<unknown> {
    return sonarSingleOp('getBalance', { owner: params.owner, coinType: params.coinType });
  },

  async queryEvents(params: {
    query: Record<string, unknown>;
    limit?: number;
    order?: 'ascending' | 'descending';
    cursor?: unknown;
  }): Promise<unknown> {
    return sonarSingleOp('queryEvents', {
      query: params.query,
      limit: params.limit ?? 50,
      order: params.order ?? 'descending',
      ...(params.cursor != null ? { cursor: params.cursor } : {}),
    });
  },

  async queryObjectsByType(params: {
    type: string;
    first?: number;
    after?: string | null;
  }): Promise<unknown> {
    return sonarSingleOp('queryObjectsByType', {
      type: params.type,
      first: params.first ?? 50,
      ...(params.after ? { after: params.after } : {}),
    });
  },

  async getOwnedObjects(params: {
    owner: string;
    options?: Record<string, unknown>;
    cursor?: string;
    limit?: number;
  }): Promise<unknown> {
    return sonarSingleOp('getOwnedObjects', {
      owner: params.owner,
      options: params.options,
      cursor: params.cursor,
      limit: params.limit ?? 50,
    });
  },

  async getNormalizedMoveModule(params: { package: string; module: string }): Promise<unknown> {
    return sonarSingleOp('getNormalizedMoveModule', { packageId: params.package, module: params.module });
  },

  /** Build full transaction from kind bytes (platform adds gas via Channel). Returns { transactionBytesBase64 }. Uses Channel, not Sonar; Sonar is read-only. */
  async buildTransaction(
    params: {
      transactionKindBytesBase64: string;
      sender: string;
      gasBudget?: number;
      minBalanceForGasMist?: number;
    },
    options?: CallPlatformBackendOptions
  ): Promise<{ transactionBytesBase64: string }> {
    const res = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'build-transaction-from-kind',
            params: {
              transactionKindBytesBase64: params.transactionKindBytesBase64,
              sender: params.sender,
              gasBudget: params.gasBudget,
              ...(params.minBalanceForGasMist != null ? { minBalanceForGasMist: params.minBalanceForGasMist } : {}),
            },
          },
        ],
      },
      options
    );
    if (!res.success || !res.transactions?.[0]) throw new Error(res.error || res.errors?.[0] || 'buildTransaction failed');
    return { transactionBytesBase64: res.transactions[0] };
  },
};

/** Sonar client interface — same shape as SuiClient for reads + waitForTransaction + devInspectTransactionBlock + getCoins + getBalance + queryEvents. */
export type SonarClient = {
  getObject: (params: { id: string; options?: object }) => Promise<unknown>;
  getDynamicFields: (params: { parentId: string; limit?: number; cursor?: string }) => Promise<unknown>;
  getTransactionBlock: (params: { digest: string; options?: object }) => Promise<unknown>;
  getDynamicFieldObject: (params: { parentId: string; name: unknown }) => Promise<unknown>;
  waitForTransaction: (params: { digest: string; options?: object; timeout?: number; pollInterval?: number }) => Promise<unknown>;
  devInspectTransactionBlock: (params: { sender: string; transactionBlock: import('@mysten/sui/transactions').Transaction | string | Uint8Array }) => Promise<unknown>;
  getCoins: (params: { owner: string; coinType?: string; limit?: number; cursor?: string }) => Promise<unknown>;
  getBalance: (params: { owner: string; coinType?: string }) => Promise<unknown>;
  queryEvents: (params: { query: Record<string, unknown>; limit?: number; order?: 'ascending' | 'descending'; cursor?: unknown }) => Promise<unknown>;
  getOwnedObjects: (params: { owner: string; options?: Record<string, unknown>; cursor?: string; limit?: number }) => Promise<unknown>;
  getNormalizedMoveModule: (params: { package: string; module: string }) => Promise<unknown>;
};

/**
 * Returns the platform Sonar client. All reads and devInspect go through the platform (POST /api/sonar/batch, one op per call).
 * For multiple independent reads, use callPlatformSonarBatch. The game must not call the chain directly.
 */
export function getSonarClient(): SonarClient {
  return {
    getObject: (params) => platformSonarClient.getObject(params.id, params.options as Record<string, unknown> | undefined),
    getDynamicFields: (params) => platformSonarClient.getDynamicFields(params),
    getTransactionBlock: (params) =>
      platformSonarClient.getTransactionBlock({
        digest: params.digest,
        options: params.options as Record<string, unknown> | undefined,
      }),
    getDynamicFieldObject: (params) => platformSonarClient.getDynamicFieldObject(params),
    waitForTransaction: (params) =>
      platformSonarClient.waitForTransaction({
        digest: params.digest,
        options: params.options as Record<string, unknown> | undefined,
        timeout: params.timeout,
        pollInterval: params.pollInterval,
      }),
    getCoins: (params) => platformSonarClient.getCoins(params),
    getBalance: (params) => platformSonarClient.getBalance(params),
    queryEvents: (params) => platformSonarClient.queryEvents(params),
    getOwnedObjects: (params) => platformSonarClient.getOwnedObjects(params),
    getNormalizedMoveModule: (params) => platformSonarClient.getNormalizedMoveModule(params),
    devInspectTransactionBlock: async (params) => {
      const tx = params.transactionBlock;
      let transactionBlockBytes: string;
      if (isTransaction(tx)) {
        try {
          const bytes = await (tx as { build: (opts: { onlyTransactionKind?: boolean }) => Promise<Uint8Array> }).build({
            onlyTransactionKind: true,
          });
          transactionBlockBytes = toBase64(bytes);
        } catch (err) {
          throw new Error(
            'Cannot build Transaction without chain access. Pass pre-built transaction bytes (base64 or Uint8Array) or ensure the transaction has no unresolved object/pure inputs.',
            { cause: err },
          );
        }
      } else if (typeof tx === 'string') {
        transactionBlockBytes = tx;
      } else if (tx instanceof Uint8Array) {
        transactionBlockBytes = toBase64(tx);
      } else {
        throw new Error('Unknown transaction block format.');
      }
      return platformSonarClient.devInspectTransactionBlock({ sender: params.sender, transactionBlockBytes });
    },
  };
}
