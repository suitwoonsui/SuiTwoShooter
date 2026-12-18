// ==========================================
// GAME DATA FLOW LOADERS - Data Loading Operations
// ==========================================

// Use FrontendLogger if available, fallback to console
// Use var to allow redeclaration when multiple scripts are loaded
var log = (typeof window !== 'undefined' && window.FrontendLogger) 
  ? {
      debug: (cat, msg, data) => window.FrontendLogger.debug(cat, msg, data),
      info: (cat, msg, data) => window.FrontendLogger.info(cat, msg, data),
      warn: (cat, msg, data) => window.FrontendLogger.warn(cat, msg, data),
      error: (cat, msg, data) => window.FrontendLogger.error(cat, msg, data),
    }
  : {
      debug: () => {},
      info: (cat, msg, data) => console.log(`[${cat}] ${msg}`, data || ''),
      warn: (cat, msg, data) => console.warn(`[${cat}] ${msg}`, data || ''),
      error: (cat, msg, data) => console.error(`[${cat}] ${msg}`, data || ''),
    };

/**
 * Load balance for wallet address on the game network (testnet unless GAME_CONFIG.NETWORK is mainnet).
 * @param {{ silent?: boolean }} [opts] - If silent, do not touch LoadingManager (use after main load modal is dismissed)
 * @returns {Promise<Object>}
 */
async function loadBalance(address, opts = {}) {
  if (!window.TokenBalanceUtils || typeof window.TokenBalanceUtils.fetchMewsGate !== 'function') {
    throw new Error('Token balance utility not available');
  }

  const network =
    String(window.GAME_CONFIG?.NETWORK || '').trim().toLowerCase() === 'mainnet' ? 'mainnet' : 'testnet';
  
  GameDataState.setLoadingBalance(true);
  if (!opts.silent) {
    LoadingManager.update('Checking your balance.');
  }
  
  try {
    const result = await window.TokenBalanceUtils.fetchMewsGate(address, network);
    
    if (!result.success) {
      throw new Error(result.error || 'Balance check failed');
    }
    
    return result;
  } finally {
    GameDataState.setLoadingBalance(false);
  }
}

/**
 * Load game stats for wallet address
 * @param {string} address - Wallet address
 * @param {{ updateLoadingMessage?: boolean, forceRefresh?: boolean }} options - If updateLoadingMessage is false, do not change LoadingManager message (caller controls it). forceRefresh bypasses stats cache.
 * @returns {Promise<void>}
 */
async function loadStats(address, options = {}) {
  if (!address) {
    return;
  }
  
  GameDataState.setLoadingStats(true);
  if (options.updateLoadingMessage !== false) {
    LoadingManager.update('Loading your stats.');
  }
  
  try {
    // Call updateMenuStats if available (from game-state-manager.js)
    if (typeof updateMenuStats === 'function') {
      await updateMenuStats({ forceRefresh: options.forceRefresh === true });
    } else {
      log.warn('FLOW LOADERS', 'updateMenuStats function not available');
    }
  } catch (error) {
    log.error('FLOW LOADERS', 'Error loading stats', error);
    // Don't throw - stats loading is non-critical
  } finally {
    GameDataState.setLoadingStats(false);
  }
}

// Prefetched badge (same pattern as milestone progress). Short warm TTL; on-chain badge uses long apiRequestCache TTL.
const BADGE_PREFETCH_TTL_MS = 2 * 60 * 1000;

/**
 * Get badge API base URL (same source as BadgeService / milestone: game backend).
 * @returns {string}
 */
function getBadgeApiBase() {
  if (typeof window !== 'undefined' && window.GAME_CONFIG?.getBackendUrl) {
    return window.GAME_CONFIG.getBackendUrl('/api/badges/').replace(/\/?$/, '');
  }
  // Frontend should always talk to the game backend. Avoid BASE_BACKEND_URL (platform backend).
  return window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api');
}

/**
 * Prefetch badge for address (same way as milestone progress: single API call, store for flow/tab use).
 * Call before prefetchMilestoneProgress so badge is ready first.
 * @param {string} address - Wallet address
 */
function prefetchBadge(address) {
  if (!address) return;
  // Reuse BadgeService in-flight dedupe + PU cache (same as loadBadge / prefetchBadgeIfStale).
  if (window.BadgeService && typeof window.BadgeService.getBadge === 'function') {
    window.BadgeService.getBadge(address, { includePendingUpgrade: true })
      .then((data) => {
        const at = Date.now();
        window.__prefetchedBadge = {
          address,
          data: data && typeof data === 'object' ? data : { success: false, hasBadge: false },
          at,
        };
      })
      .catch((err) => {
        log.warn('FLOW LOADERS', 'Badge prefetch failed', err?.message);
        window.__prefetchedBadge = {
          address,
          data: { success: false, hasBadge: false, error: err?.message },
          at: Date.now(),
        };
      });
    return;
  }
  const API_BASE = getBadgeApiBase();
  const url = `${API_BASE}/badges/${address}?includePendingUpgrade=1`;
  fetch(url, { method: 'GET', headers: { 'Content-Type': 'application/json' } })
    .then((r) => (r.ok ? r.json() : r.json().catch(() => ({ success: false, error: `HTTP ${r.status}` }))))
    .then((data) => {
      const at = Date.now();
      window.__prefetchedBadge = { address, data: data && typeof data === 'object' ? data : { success: false, hasBadge: false }, at };
    })
    .catch((err) => {
      log.warn('FLOW LOADERS', 'Badge prefetch failed', err?.message);
      window.__prefetchedBadge = { address, data: { success: false, hasBadge: false, error: err?.message }, at: Date.now() };
    });
}

/**
 * Load badge for wallet address. Uses prefetched badge when valid (same pattern as milestone progress).
 * Never throws for "no badge" or API errors; returns { success, hasBadge, error? }.
 * @param {string} address - Wallet address
 * @returns {Promise<Object>}
 */
async function loadBadge(address) {
  if (!address) {
    return { success: false, hasBadge: false, error: 'No address' };
  }

  // Use prefetched badge if valid (same TTL as milestone progress)
  const prefetched = window.__prefetchedBadge;
  if (prefetched && prefetched.address === address && (Date.now() - prefetched.at) < BADGE_PREFETCH_TTL_MS && prefetched.data) {
    const d = prefetched.data;
    const ok = d && typeof d === 'object' && d.success === true;
    const has = d && typeof d === 'object' && d.hasBadge === true;
    // IMPORTANT: never let a transient prefetch failure force the UI into "no badge → mint" flow.
    // Only trust prefetched results when they're successful, or explicitly hasBadge:true.
    if (ok || has) {
      log.debug('FLOW LOADERS', 'Using prefetched badge', {
        success: Boolean(ok),
        hasBadge: Boolean(has),
        ageMs: Date.now() - prefetched.at,
      });
      return d;
    }
    log.debug('FLOW LOADERS', 'Ignoring failed prefetched badge; fetching fresh', {
      success: d && typeof d === 'object' ? d.success : undefined,
      hasBadge: d && typeof d === 'object' ? d.hasBadge : undefined,
      ageMs: Date.now() - prefetched.at,
    });
  }

  if (!window.BadgeService || !window.BadgeService.getBadge) {
    return { success: false, hasBadge: false, error: 'BadgeService not available' };
  }

  if (typeof window.isBadgeModalVisible === 'function' && window.isBadgeModalVisible()) {
    return { success: false, hasBadge: false, error: 'Badge modal visible' };
  }

  GameDataState.setLoadingBadge(true);
  LoadingManager.update('Loading your badge.');

  try {
    const badgeData = await window.BadgeService.getBadge(address, { includePendingUpgrade: true });
    return badgeData && typeof badgeData === 'object' ? badgeData : { success: false, hasBadge: false };
  } catch (err) {
    log.warn('FLOW LOADERS', 'Badge load error', err?.message);
    return { success: false, hasBadge: false, error: err?.message || 'Badge load failed' };
  } finally {
    GameDataState.setLoadingBadge(false);
  }
}

/**
 * Backwards-compatible export for legacy callers.
 * Canonical implementation lives in `StatsService` (loaded early in MENU_SCRIPTS).
 * @deprecated Prefer `window.StatsService.fetchRegistryGames`.
 */
async function fetchRegistryGames(walletAddress, opts = {}) {
  if (window.StatsService && typeof window.StatsService.fetchRegistryGames === 'function') {
    return await window.StatsService.fetchRegistryGames(walletAddress, opts);
  }
  // Should not happen if lazy-loader ordering is intact, but keep a safe default.
  log.warn('FLOW LOADERS', 'StatsService.fetchRegistryGames not available; returning 0');
  return 0;
}

/**
 * Warm game-backend caches for Hydroscope stats + reservoir (same keys as GET /api/stats/:addr and /api/reservoir/:addr).
 * Call on wallet connect before parallel menu loads so follow-up fetches hit server cache within TTL.
 * @param {string} address
 * @param {{ forceRefresh?: boolean }} [opts] - When true, server busts caches before refetch (aligned with GameDataFlow force).
 */
async function warmPlayerSessionOnBackend(address, opts = {}) {
  if (!address) return;
  const z = '0x0000000000000000000000000000000000000000000000000000000000000000';
  if (address === z || String(address).toLowerCase() === z) return;

  const base =
    (window.GAME_CONFIG?.getBackendUrl && window.GAME_CONFIG.getBackendUrl('/api/menu/').replace(/\/?$/, '')) ||
    (window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api'));

  const params = new URLSearchParams({ address });
  if (opts.forceRefresh) params.set('refresh', '1');
  const url = `${base}/menu/player-warm?${params.toString()}`;

  try {
    const r = await fetch(url, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
    });
    if (!r.ok) {
      log.debug('FLOW LOADERS', 'player-warm HTTP not ok', r.status);
      return;
    }
    await r.json().catch(() => {});
  } catch (e) {
    log.debug('FLOW LOADERS', 'player-warm failed (non-critical)', e?.message);
  }
}

// Expose globally
if (typeof window !== 'undefined') {
  window.loadBalance = loadBalance;
  window.loadStats = loadStats;
  window.loadBadge = loadBadge;
  window.prefetchBadge = prefetchBadge;
  // Keep legacy global but ensure StatsService remains the source of truth.
  // If StatsService was loaded, it already set window.fetchRegistryGames; do not override.
  if (!window.StatsService?.fetchRegistryGames && !window.fetchRegistryGames) {
    window.fetchRegistryGames = fetchRegistryGames;
  }
  window.warmPlayerSessionOnBackend = warmPlayerSessionOnBackend;
}

