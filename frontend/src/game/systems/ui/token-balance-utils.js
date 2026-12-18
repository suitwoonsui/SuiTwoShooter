// ==========================================
// TOKEN BALANCE UTILS - Consolidated Token Balance Fetching
// ==========================================
// Browser → game backend GET /api/wallet/token-balance → platform Sonar (gRPC).
// Do not call graphql.sui.io or public JSON-RPC from the client.

console.log('✅ [TOKEN BALANCE UTILS] Token balance utilities module loaded');

const TOKEN_BALANCE_CACHE_TTL_MS = 2 * 60 * 1000;
const BALANCE_REFRESH_MS = 15 * 1000;
const _tokenBalanceCache = new Map(); // key -> { at, data }
const _tokenBalanceInFlight = new Map(); // key -> Promise
let _balanceTimer = null;
let _balanceQueue = Promise.resolve();
let _balanceSnapshot = null;
let _balanceSnapshotAt = 0;
let _balanceAddress = '';

function prefetchTokenBalancesIfStale(walletAddress, network = 'testnet', tokens) {
  const addr = String(walletAddress || '').trim();
  if (!addr) return;
  const wanted = Array.isArray(tokens) && tokens.length
    ? tokens.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
    : ['sui', 'mews'];
  for (const t of wanted) {
    void fetchTokenBalance(t, addr, network).catch(() => {});
  }
}

function gameApiBase() {
  if (window.GameApi?.getBaseUrl) return window.GameApi.getBaseUrl();
  const cfg = window.GAME_CONFIG || {};
  return cfg.GAME_BACKEND_URL || cfg.API_BASE_URL || 'http://localhost:3001/api';
}

function getUsdcTokenTypeId(network = 'testnet') {
  if (window.GAME_CONFIG?.CONTRACTS?.usdcTokenTypeId) {
    return window.GAME_CONFIG.CONTRACTS.usdcTokenTypeId;
  }
  if (window.CONTRACT_CONFIG?.[network]?.usdcTokenTypeId) {
    return window.CONTRACT_CONFIG[network].usdcTokenTypeId;
  }
  if (network === 'testnet') {
    return '0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC';
  }
  return null;
}

function readMinTokenBalanceRaw() {
  try {
    const raw = window.__prefetchedGameConfig?.response?.config?.minTokenBalance;
    if (raw == null || raw === '') return 0n;
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

async function fetchTokenBalanceFromGame(token, walletAddress, network) {
  const base = String(gameApiBase() || '').replace(/\/+$/, '');
  const url = `${base}/wallet/token-balance?token=${encodeURIComponent(token)}&address=${encodeURIComponent(walletAddress)}&network=${encodeURIComponent(network)}`;
  const response = await fetch(url, { method: 'GET', headers: { 'Content-Type': 'application/json' } });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.success) {
    throw new Error(payload?.error || `Token balance HTTP ${response.status}`);
  }
  return payload;
}

async function fetchUsdcBalance(walletAddress, network = 'testnet') {
  try {
    return await fetchTokenBalanceFromGame('usdc', walletAddress, network);
  } catch (error) {
    console.error('❌ [TOKEN BALANCE UTILS] Error fetching USDC balance:', error);
    return {
      success: false,
      balance: 0,
      formattedBalance: '0.00',
      rawBalance: '0',
      error: error.message || 'Unknown error',
    };
  }
}

async function fetchMewsBalance(walletAddress, network = 'testnet') {
  try {
    return await fetchTokenBalanceFromGame('mews', walletAddress, network);
  } catch (error) {
    console.error('❌ [TOKEN BALANCE UTILS] Error fetching MEWS balance:', error);
    return {
      success: false,
      balance: 0,
      formattedBalance: '0',
      rawBalance: '0',
      error: error.message || 'Unknown error',
    };
  }
}

async function fetchSuiBalance(walletAddress, network = 'testnet') {
  try {
    return await fetchTokenBalanceFromGame('sui', walletAddress, network);
  } catch (error) {
    console.error('❌ [TOKEN BALANCE UTILS] Error fetching SUI balance:', error);
    return {
      success: false,
      balance: 0,
      formattedBalance: '0',
      rawBalance: '0',
      error: error.message || 'Unknown error',
    };
  }
}

async function fetchMewsGate(address, network = 'mainnet') {
  const net = network === 'mainnet' ? 'mainnet' : 'testnet';
  const result = await fetchTokenBalance('mews', address, net);
  if (!result?.success) {
    return {
      success: false,
      balance: '0',
      formattedBalance: '0',
      hasMinimumBalance: false,
      error: result?.error || 'Failed to check MEWS balance',
    };
  }
  const minRaw = readMinTokenBalanceRaw();
  const balanceHuman = Number(result.balance) || 0;
  const minHuman = Number(minRaw) / 1_000_000;
  const hasMinimumBalance = minRaw <= 0n || balanceHuman + 1e-9 >= minHuman;
  return {
    success: true,
    balance: result.rawBalance || '0',
    formattedBalance: result.formattedBalance,
    hasMinimumBalance,
    minimumRequired: minRaw.toString(),
  };
}

async function fetchTokenBalance(tokenType, walletAddress, network = 'testnet') {
  const normalizedType = tokenType.toLowerCase();
  const addr = String(walletAddress || '').trim();
  const net = String(network || 'testnet').trim().toLowerCase();
  const cacheKey = `${normalizedType}:${net}:${addr.toLowerCase()}`;
  const now = Date.now();

  const cached = _tokenBalanceCache.get(cacheKey);
  if (cached && cached.at && (now - cached.at) < TOKEN_BALANCE_CACHE_TTL_MS) {
    return cached.data;
  }

  const inflight = _tokenBalanceInFlight.get(cacheKey);
  if (inflight) return inflight;

  const p = (async () => {
    let result;
    if (normalizedType === 'sui') {
      result = await fetchSuiBalance(addr, net);
    } else if (normalizedType === 'mews') {
      result = await fetchMewsBalance(addr, net);
    } else if (normalizedType === 'usdc') {
      result = await fetchUsdcBalance(addr, net);
    } else {
      result = {
        success: false,
        balance: 0,
        formattedBalance: '0',
        error: `Unknown token type: ${tokenType}`,
      };
    }
    if (result?.success) {
      _tokenBalanceCache.set(cacheKey, { at: Date.now(), data: result });
    }
    return result;
  })().finally(() => {
    _tokenBalanceInFlight.delete(cacheKey);
  });

  _tokenBalanceInFlight.set(cacheKey, p);
  return p;
}

function invalidateTokenBalanceCache(walletAddress, network = 'testnet', tokenTypes = ['sui', 'mews', 'usdc']) {
  const addr = String(walletAddress || '').trim().toLowerCase();
  const net = String(network || 'testnet').trim().toLowerCase();
  if (!addr) return;
  const types = Array.isArray(tokenTypes) && tokenTypes.length ? tokenTypes : ['sui', 'mews', 'usdc'];
  for (const t of types) {
    const key = `${String(t).toLowerCase()}:${net}:${addr}`;
    _tokenBalanceCache.delete(key);
    if (_balanceSnapshot && _balanceAddress === addr) delete _balanceSnapshot[String(t).toLowerCase()];
  }
}

function gameBalanceNetwork() {
  return String(window.GAME_CONFIG?.NETWORK || '').trim().toLowerCase() === 'mainnet' ? 'mainnet' : 'testnet';
}

function connectedBalanceAddress() {
  try {
    if (window.walletAPIInstance && typeof window.walletAPIInstance.isConnected === 'function'
      && window.walletAPIInstance.isConnected() && typeof window.walletAPIInstance.getAddress === 'function') {
      return String(window.walletAPIInstance.getAddress() || '').trim();
    }
  } catch (_) {}
  if (typeof window.getWalletAddress === 'function') {
    return String(window.getWalletAddress() || '').trim();
  }
  return '';
}

function balanceLine(token, result) {
  const amount = result && result.formattedBalance != null && result.formattedBalance !== ''
    ? result.formattedBalance
    : '0';
  return `${amount} ${String(token || '').toUpperCase()}`;
}

function displayedBalanceTokens() {
  const tokens = new Set();
  if (document.getElementById('mewsBalance')) tokens.add('mews');
  const storeValue = document.getElementById('storeBalanceValue');
  if (storeValue) {
    const marked = storeValue.getAttribute('data-balance-token');
    let token = marked ? String(marked).toLowerCase() : '';
    if (!token) {
      try {
        const state = typeof getStoreState === 'function' ? getStoreState() : null;
        token = state && state.paymentToken ? String(state.paymentToken).toLowerCase() : 'mews';
      } catch (_) {
        token = 'mews';
      }
    }
    tokens.add(token);
  }
  const tourney = document.getElementById('paymentTokenBalance');
  const tourneyToken = tourney && tourney.getAttribute('data-balance-token');
  if (tourneyToken) tokens.add(String(tourneyToken).toLowerCase());
  if (!tokens.size) tokens.add('mews');
  return [...tokens];
}

async function fetchBalanceSnapshot(address, tokens) {
  const network = gameBalanceNetwork();
  const results = await Promise.all(tokens.map(async (token) => {
    try {
      const result = token === 'mews'
        ? await fetchMewsGate(address, network)
        : await fetchTokenBalance(token, address, network);
      return [token, result];
    } catch (err) {
      return [token, { success: false, error: err && err.message ? err.message : 'Balance check failed' }];
    }
  }));
  if (!_balanceSnapshot || _balanceAddress !== address.toLowerCase()) {
    _balanceSnapshot = {};
    _balanceAddress = address.toLowerCase();
  }
  for (const [token, result] of results) {
    if (result && result.success) _balanceSnapshot[token] = result;
  }
  _balanceSnapshotAt = Date.now();
  return _balanceSnapshot;
}

function applyBalanceSnapshot(snapshot) {
  const mews = snapshot && snapshot.mews;
  if (mews && mews.success && window.WalletService && typeof window.WalletService.updateBalanceUI === 'function') {
    const shown = mews.formattedBalance != null && mews.formattedBalance !== '' ? mews.formattedBalance : '0';
    window.WalletService.updateBalanceUI(shown, mews.hasMinimumBalance);
    if (typeof GameDataState !== 'undefined' && typeof GameDataState.setBalance === 'function') {
      GameDataState.setBalance(mews);
    }
  }

  const storeValue = document.getElementById('storeBalanceValue');
  const storeDisplay = document.getElementById('storeBalanceDisplay');
  if (storeValue && storeDisplay && snapshot) {
    const token = String(storeValue.getAttribute('data-balance-token') || 'mews').toLowerCase();
    const result = snapshot[token];
    if (result && result.success) {
      storeDisplay.style.display = 'flex';
      storeValue.textContent = balanceLine(token, result);
    }
  }

  const tourney = document.getElementById('paymentTokenBalance');
  if (tourney && snapshot) {
    const token = String(tourney.getAttribute('data-balance-token') || '').toLowerCase();
    const result = token ? snapshot[token] : null;
    const loadingEl = tourney.querySelector('.balance-loading');
    const amountEl = tourney.querySelector('.balance-amount');
    const errorEl = tourney.querySelector('.balance-error');
    if (loadingEl) loadingEl.style.display = 'none';
    if (result && result.success && amountEl) {
      if (errorEl) errorEl.style.display = 'none';
      amountEl.textContent = `Balance: ${balanceLine(token, result)}`;
      amountEl.style.display = 'block';
    }
  }
}

async function paintDisplayedBalances(options = {}) {
  const address = connectedBalanceAddress();
  if (!address) return null;
  const tokens = displayedBalanceTokens();
  const sameWallet = _balanceAddress === address.toLowerCase();
  const young = sameWallet && (Date.now() - _balanceSnapshotAt) < BALANCE_REFRESH_MS;
  const missing = tokens.filter((token) => !_balanceSnapshot || !_balanceSnapshot[token] || !_balanceSnapshot[token].success);
  if (options.fresh || !young) {
    if (options.fresh) invalidateTokenBalanceCache(address, gameBalanceNetwork(), tokens);
    await fetchBalanceSnapshot(address, tokens);
  } else if (missing.length) {
    await fetchBalanceSnapshot(address, missing);
  }
  applyBalanceSnapshot(_balanceSnapshot);
  return _balanceSnapshot;
}

function refreshDisplayedBalances(options = {}) {
  const job = _balanceQueue.then(() => paintDisplayedBalances(options));
  _balanceQueue = job.catch(() => {});
  return job;
}

function startDisplayedBalanceRefresh(address) {
  const resolved = String(address || connectedBalanceAddress() || '').trim().toLowerCase();
  if (!resolved) return;
  if (_balanceTimer && _balanceAddress === resolved) return;
  stopDisplayedBalanceRefresh();
  _balanceAddress = resolved;
  void refreshDisplayedBalances({ fresh: true });
  _balanceTimer = setInterval(() => {
    void refreshDisplayedBalances({ fresh: true });
  }, BALANCE_REFRESH_MS);
}

function stopDisplayedBalanceRefresh() {
  if (_balanceTimer) clearInterval(_balanceTimer);
  _balanceTimer = null;
  _balanceSnapshot = null;
  _balanceSnapshotAt = 0;
  _balanceAddress = '';
}

if (typeof window !== 'undefined') {
  window.TokenBalanceUtils = {
    fetchSuiBalance,
    fetchMewsBalance,
    fetchUsdcBalance,
    fetchTokenBalance,
    fetchMewsGate,
    prefetchTokenBalancesIfStale,
    invalidateTokenBalanceCache,
    getUsdcTokenTypeId,
    paintDisplayedBalances: refreshDisplayedBalances,
    refreshDisplayedBalances,
    startDisplayedBalanceRefresh,
    stopDisplayedBalanceRefresh,
  };
}
