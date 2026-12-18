// ==========================================
// STORE INVENTORY TAB - Inventory Management Tab
// ==========================================
// Displays player inventory with merge functionality.
// Which screens include this tab (vs Items/Bundles/Game Pass/Tickets) is defined in store-context-rules.js.

console.log('✅ [STORE INVENTORY TAB] Store inventory tab module loaded');

function _getStoreContextForInventoryTab() {
  if (typeof StoreService !== 'undefined' && StoreService._state) {
    return StoreService._state.context || 'main-menu';
  }
  if (typeof getStoreState === 'function') {
    const state = getStoreState();
    return state?.context || 'main-menu';
  }
  return 'main-menu';
}

const StoreInventoryTab = {
  _selected: null,
  _applyPrepRunSelectionHighlights() {
    const snap =
      typeof window !== 'undefined' && typeof window.getCurrentGameItemSelectionSnapshot === 'function'
        ? window.getCurrentGameItemSelectionSnapshot()
        : null;
    this._paintLoadoutStrip(snap);

    const root = document.querySelector('#storeInventoryTabContent [data-inventory-items-container]');
    if (!root) return;

    // Clear previous run-selection highlights
    root.querySelectorAll('.inventory-item-level-card').forEach((el) => {
      el.classList.remove('inventory-run-selected');
    });

    if (!snap || typeof snap !== 'object') return;

    for (const [itemType, levelOrBool] of Object.entries(snap)) {
      if (levelOrBool == null || levelOrBool === false) continue;
      const levelNum = levelOrBool === true ? 1 : Number(levelOrBool || 1) || 1;
      const sel = root.querySelector(
        `.inventory-item-level-card[data-inventory-select-item-type="${CSS.escape(String(itemType))}"][data-inventory-select-level="${levelNum}"]`
      );
      if (sel) sel.classList.add('inventory-run-selected');
    }
  },
  _normalizeInventoryKeys(inventory) {
    const out = {};
    const source = inventory && typeof inventory === 'object' ? inventory : {};
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== 'number' || value <= 0) continue;
      const k = String(key);
      let normalized = k;
      const m = /^(.+)_level_(\d+)$/i.exec(k);
      if (m) {
        const base = String(m[1] || '');
        const level = String(m[2] || '');
        normalized = base.includes('_') ? `${base}_${level}` : k;
      }
      out[normalized] = (out[normalized] || 0) + value;
    }
    return out;
  },
  // Store current payment token
  _currentPaymentToken: 'sui',
  
  /**
   * Render Inventory tab content
   * @param {string} walletAddress - Player's wallet address
   * @param {string} paymentToken - Payment token ('mews', 'sui', 'usdc')
   */
  async render(walletAddress, paymentToken = 'sui') {
    // Get payment token from state if not provided
    if (!paymentToken || paymentToken === 'sui') {
      if (typeof StoreService !== 'undefined' && StoreService.getPaymentToken) {
        paymentToken = StoreService.getPaymentToken();
      } else if (typeof getStoreState === 'function') {
        const state = getStoreState();
        paymentToken = state?.paymentToken || 'sui';
      }
    }
    
    // Store payment token for merge fee calculations
    this._currentPaymentToken = paymentToken;
    
    console.log('📦 [STORE INVENTORY TAB] Rendering inventory tab', { walletAddress, paymentToken });
    
    const container = document.getElementById('storeInventoryTabContent');
    if (!container) {
      console.error('❌ [STORE INVENTORY TAB] Container not found');
      return;
    }
    
    try {
      console.log('📊 [STORE INVENTORY TAB] Refreshing token prices for merge fees...');
      let tokenPrices = null;
      if (typeof StoreDataSources !== 'undefined' && StoreDataSources.ensureStoreTokenPrices) {
        tokenPrices = await StoreDataSources.ensureStoreTokenPrices();
      }
      if (!tokenPrices) {
        console.warn('⚠️ [STORE INVENTORY TAB] Failed to refresh prices');
      }
      
      // If still no prices, warn but continue
      if (!tokenPrices) {
        console.warn('⚠️ [STORE INVENTORY TAB] No prices available, merge fees may be inaccurate');
      }
      
      // Prefer shared inventory cache (15m TTL) for consistency with Store + item-selection flows.
      // Fall back to short-lived prefetched inventory, then finally fetch.
      let inventory = window.PlayerInventoryCache?.getFreshOrNull?.(walletAddress) || null;
      if (inventory) {
        console.log('📦 [STORE INVENTORY TAB] Using PlayerInventoryCache (no network)');
      }
      if (!inventory) {
        const ttlMs = window.PlayerInventoryCache?.ttlMs || 15 * 60 * 1000;
        const prefetched = window.__prefetchedInventory;
        if (prefetched && prefetched.address === walletAddress && prefetched.at && (Date.now() - prefetched.at) < ttlMs) {
          inventory = prefetched.inventory || {};
          console.log('📦 [STORE INVENTORY TAB] Using prefetched inventory');
        }
      }
      if (!inventory) {
        // When PlayerInventoryCache is available, use it; else combined menu snapshot from game backend.
        if (window.PlayerInventoryCache?.fetchPlayerInventoryAndCache) {
          await window.PlayerInventoryCache.fetchPlayerInventoryAndCache(walletAddress);
          inventory = window.PlayerInventoryCache.getFreshOrNull(walletAddress) || {};
        } else {
          const API_BASE_URL = window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api');
          const response = await fetch(`${API_BASE_URL}/inventory/${walletAddress}?contract=new`, { cache: 'no-store' });
          if (!response.ok) throw new Error(`Failed to load inventory: ${response.status} ${response.statusText}`);
          const result = await response.json();
          if (!result.success) throw new Error(result.error || 'Invalid response from server');
          inventory = result.inventory || {};
        }
      }
      inventory = this._normalizeInventoryKeys(inventory);
      await this._loadMergeRecipes();
      this._renderInventoryDisplay(container, inventory);
      
    } catch (error) {
      console.error('❌ [STORE INVENTORY TAB] Error loading inventory:', error);
      container.innerHTML = `
        <div class="store-placeholder">
          <p>❌ Error loading inventory</p>
          <p style="font-size: 0.9em; color: #888; margin-top: 10px;">
            ${error.message || 'Unknown error'}
          </p>
          <button class="menu-btn" onclick="switchStoreTab('inventory')" style="margin-top: 10px;">
            <span class="btn-icon">🔄</span> Retry
          </button>
        </div>
      `;
    }
  },
  
  /**
   * Render inventory display with items
   * @param {HTMLElement} container - Container element
   * @param {Object} inventory - Inventory data
   */
  _renderInventoryDisplay(container, inventory) {
    const storeCtx = _getStoreContextForInventoryTab();
    const isPrep =
      typeof window.isPrepLoadoutStoreContext === 'function' && window.isPrepLoadoutStoreContext(storeCtx);

    if (isPrep && typeof window.prepLoadoutOnInventoryRenderMaybeResetSession === 'function') {
      if (window.prepLoadoutOnInventoryRenderMaybeResetSession()) {
        this._selected = null;
      }
    }

    // Group items by type
    const itemsByType = this._groupItemsByType(inventory);
    
    // Check if inventory is empty
    const hasItems = Object.keys(itemsByType).length > 0;
    
    if (!hasItems) {
      container.innerHTML = `
        <div class="inventory-tab-content">
          ${isPrep ? this._renderLoadoutStrip() : ''}
          <div class="inventory-empty-state">
            <div class="inventory-empty-icon">📦</div>
            <h3 class="inventory-empty-title">Your Inventory is Empty</h3>
            <p class="inventory-empty-message">
              You don't have any items yet. Purchase items from the Buy tab to get started!
            </p>
            <button class="menu-btn primary" onclick="switchStoreTab('items')" style="margin-top: 20px;">
            <span class="btn-icon">🛒</span> Buy items
          </button>
          </div>
        </div>
      `;
      if (isPrep) this._applyPrepRunSelectionHighlights();
      return;
    }
    
    function deriveInventoryItemOrderFromOfferOrder(offerOrder, itemsByType) {
      const oo = Array.isArray(offerOrder) ? offerOrder : [];
      const presentTypes = new Set(Object.keys(itemsByType || {}));
      if (presentTypes.size === 0) return [];

      const out = [];
      const seen = new Set();
      for (const raw of oo) {
        const id = String(raw ?? '').trim().toLowerCase();
        if (!id) continue;
        const m = id.match(/^(.+):l\d+$/);
        const base = (m ? m[1] : id).trim();
        if (!base) continue;
        if (!presentTypes.has(base)) continue;
        if (seen.has(base)) continue;
        seen.add(base);
        out.push(base);
      }

      // Append remaining inventory-only items in stable order.
      const remaining = Array.from(presentTypes).filter((k) => !seen.has(k));
      remaining.sort((a, b) => String(a).localeCompare(String(b)));
      out.push(...remaining);
      return out;
    }

    // Prefer authoritative store ordering (on-chain Stockroom `catalog_order` propagated as `offerOrder`).
    // Fall back to the legacy hardcoded ordering for safety.
    const offerOrder =
      (typeof StoreService !== 'undefined' && StoreService._state && Array.isArray(StoreService._state.offerOrder))
        ? StoreService._state.offerOrder
        : (typeof getStoreState === 'function' && Array.isArray(getStoreState()?.offerOrder))
          ? getStoreState().offerOrder
          : null;

    const derivedOrder = deriveInventoryItemOrderFromOfferOrder(offerOrder, itemsByType);
    const itemOrder = derivedOrder.length
      ? derivedOrder
      : ['extra_lives', 'force_field', 'orb_level', 'coin_tractor_beam', 'slow_time', 'destroy_all', 'boss_kill_shot'];
    
    // Build HTML for each item type in consistent order
    let itemsHTML = '';
    for (const itemType of itemOrder) {
      if (itemsByType[itemType]) {
        itemsHTML += this._renderItemType(itemType, itemsByType[itemType], isPrep);
      }
    }
    
    container.innerHTML = `
      <div class="inventory-tab-content">
        ${isPrep ? this._renderLoadoutStrip() : ''}
        <div class="inventory-header">
          <h3 class="inventory-title">📦 Your Inventory</h3>
        </div>

        <div class="inventory-items-container" data-inventory-items-container data-inventory-merge-zone>
          ${itemsHTML}
        </div>
      </div>
    `;

    this._pruneInvalidInventorySelection(itemsByType, isPrep);
    this._attachInventorySelectionHandlers(itemsByType, isPrep);
    if (isPrep) {
      this._applyPrepRunSelectionHighlights();
    }
    this.closeMergeSheet();
  },

  /**
   * Drop merge/run selection if that stack no longer exists (e.g. after merge).
   * @param {boolean} isPrep
   */
  _pruneInvalidInventorySelection(itemsByType, isPrep) {
    if (!this._selected) return;
    const { itemType, level } = this._selected;
    const lvl = Number(level || 1) || 1;
    const itemData = itemsByType?.[itemType];
    const qty = itemData?.levels?.[lvl];
    if (!itemData || typeof qty !== 'number' || qty < 1) {
      this._selected = null;
      if (isPrep) {
        if (typeof window.clearPrepLoadoutGameItemSelectionForType === 'function') {
          window.clearPrepLoadoutGameItemSelectionForType(itemType);
        } else if (typeof window.clearPrepLoadoutGameItemSelection === 'function') {
          window.clearPrepLoadoutGameItemSelection();
        }
      }
    }
  },

  /**
   * Prep loadout: the plate toggles which stack is used this run.
   */
  _selectInventoryRowPrepAndMerge(itemType, levelNum) {
    const same = this._selected?.itemType === itemType && Number(this._selected?.level) === Number(levelNum);
    if (same) {
      this._selected = null;
      if (typeof window.clearPrepLoadoutGameItemSelectionForType === 'function') {
        window.clearPrepLoadoutGameItemSelectionForType(itemType);
      } else if (typeof window.clearPrepLoadoutGameItemSelection === 'function') {
        window.clearPrepLoadoutGameItemSelection();
      }
      this._applyPrepRunSelectionHighlights();
      return;
    }
    this._selected = { itemType, level: levelNum };
    if (typeof window.setPrepLoadoutGameItemSelectionFromRow === 'function') {
      window.setPrepLoadoutGameItemSelectionFromRow(itemType, levelNum);
    }
    this._applyPrepRunSelectionHighlights();
  },
  
  /**
   * Group inventory items by type
   * @param {Object} inventory - Raw inventory data
   * @returns {Object} Items grouped by type with levels
   */
  _recipes: [],
  _recipesLoadedAt: 0,

  async _loadMergeRecipes() {
    const ttlMs = 60 * 1000;
    if (this._recipesLoadedAt && Date.now() - this._recipesLoadedAt < ttlMs) return;
    const API_BASE_URL = window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api');
    try {
      const response = await fetch(`${API_BASE_URL}/inventory/merge-recipes`, { cache: 'no-store' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data?.success || !Array.isArray(data.recipes)) {
        throw new Error(data?.error || `Failed to load merge recipes (${response.status})`);
      }
      this._recipes = data.recipes;
      this._recipesLoadedAt = Date.now();
    } catch (error) {
      console.warn('⚠️ [STORE INVENTORY TAB] Merge recipes unavailable', error);
      this._recipes = [];
      this._recipesLoadedAt = 0;
    }
  },

  _splitBalanceKey(balanceKey) {
    const raw = String(balanceKey || '');
    const m = /^(.+)_([0-9]+)$/.exec(raw);
    if (!m) return { itemId: raw, level: null };
    return { itemId: m[1], level: parseInt(m[2], 10) || null };
  },

  _recipesForBalanceKey(balanceKey) {
    const key = String(balanceKey || '');
    return (this._recipes || []).filter((recipe) =>
      Array.isArray(recipe?.inputs) && recipe.inputs.some((leg) => leg?.balanceKey === key)
    );
  },

  _pricedMergePath(recipe, balanceKey) {
    const inputs = Array.isArray(recipe?.inputs) ? recipe.inputs : [];
    const outputs = Array.isArray(recipe?.outputs) ? recipe.outputs : [];
    const input = inputs.find((leg) => leg?.balanceKey === balanceKey);
    const output = outputs[0];
    if (!input || inputs.length !== 1 || outputs.length !== 1 || !output?.balanceKey) return null;
    const inn = this._splitBalanceKey(input.balanceKey);
    const out = this._splitBalanceKey(output.balanceKey);
    if (!inn.level || !out.level || inn.itemId !== out.itemId) return null;
    const hyper = inn.level === 1 && out.level === 3;
    const standard = (inn.level === 1 && out.level === 2) || (inn.level === 2 && out.level === 3);
    if (!hyper && !standard) return null;
    const qty = Number(input.qty);
    if (!Number.isInteger(qty) || qty <= 0) return null;
    return {
      recipeId: String(recipe.recipeId || ''),
      sourceLevel: inn.level,
      targetLevel: out.level,
      isHyperMerge: hyper,
      qty,
    };
  },

  _mergePathsForBalanceKey(balanceKey) {
    return this._recipesForBalanceKey(balanceKey)
      .map((recipe) => this._pricedMergePath(recipe, balanceKey))
      .filter((path) => path && path.recipeId);
  },

  _groupItemsByType(inventory) {
    const itemsByType = {};
    // Credits are the fungible play balance, not an inventory item.
    const excludedTypes = new Set(['credits']);
    
    // Item type mappings (snake_case keys from backend: extra_lives_1, force_field_2, etc.)
    const itemTypeMap = {
      'extra_lives': 'Extra Lives',
      'force_field': 'Force Field Start',
      'orb_level': 'Orb Level Start',
      'slow_time': 'Slow Time Power',
      'coin_tractor_beam': 'Coin Tractor Beam',
      'destroy_all': 'Destroy All Enemies',
      'boss_kill_shot': 'Boss Kill Shot'
    };
    
    // Parse inventory data
    // Backend format: "itemType_level" (e.g., "extra_lives_1", "force_field_2")
    // Or single items: "destroy_all", "boss_kill_shot" (no level)
    for (const [key, quantity] of Object.entries(inventory)) {
      if (quantity > 0) {
        let itemType = '';
        let level = 1;
        
        // Only treat as leveled when the key ends in _<digits>.
        // This allows non-leveled keys that contain underscores (e.g. boss_kill_shot, destroy_all).
        const m = /^(.+)_([0-9]+)$/.exec(String(key));
        if (m) {
          itemType = m[1];
          level = parseInt(m[2], 10) || 1;
        } else {
          itemType = key;
          level = 1;
        }

        if (excludedTypes.has(String(itemType).toLowerCase())) continue;
        
        // Get display name from map, or format camelCase to Title Case
        let displayName = itemTypeMap[itemType];
        if (!displayName) {
          // Convert camelCase to Title Case with spaces
          displayName = itemType
            .replace(/([A-Z])/g, ' $1') // Add space before capital letters
            .replace(/^./, str => str.toUpperCase()) // Capitalize first letter
            .trim();
        }
        
        if (!itemsByType[itemType]) {
          itemsByType[itemType] = {
            name: displayName,
            levels: {},
            balanceKeys: {}
          };
        }
        
        itemsByType[itemType].levels[level] = quantity;
        itemsByType[itemType].balanceKeys[level] = key;
      }
    }
    
    return itemsByType;
  },
  
  /**
   * Get item description for a specific level
   * @param {string} itemType - Item type key (e.g., 'extra_lives')
   * @param {number} level - Item level (1, 2, or 3)
   * @returns {string} Description text
   */
  _getItemDescription(itemType, level) {
    // Try to get from backend items via getItemById
    if (typeof getItemById === 'function') {
      const item = getItemById(itemType);
      if (item && item.levels) {
        const levelData = item.levels.find(l => l.level === level);
        if (levelData && levelData.description) {
          return levelData.description;
        }
      }
    }
    
    // Fallback descriptions if catalog not available
    const fallbackDescriptions = {
      'extra_lives': {
        1: 'Start the game with 1 extra life',
        2: 'Start the game with 2 extra lives',
        3: 'Start the game with 3 extra lives'
      },
      'force_field': {
        1: 'Start with Level 1 force field active (normally requires 5 coin streak)',
        2: 'Start with Level 2 force field active (normally requires 12 coin streak)',
        3: 'Start with Level 3 force field active (normally requires 30 coin streak)'
      },
      'orb_level': {
        1: 'Begin at Orb Level 2 (skip initial grind)',
        2: 'Begin at Orb Level 3 (stronger starting power)',
        3: 'Begin at Orb Level 4 (very strong starting power)'
      },
      'slow_time': {
        1: 'Slow time for 4 seconds (50% speed reduction)',
        2: 'Slow time for 6 seconds (50% speed reduction)',
        3: 'Slow time for 8 seconds (50% speed reduction)'
      },
      'coin_tractor_beam': {
        1: 'Pull coins from 30% of screen range for 4 seconds',
        2: 'Pull coins from 60% of screen range for 6 seconds',
        3: 'Pull coins from 90% of screen range for 8 seconds'
      },
      'destroy_all': {
        1: 'Instantly destroy all enemies on screen (one-time use per game)'
      },
      'boss_kill_shot': {
        1: 'Instantly defeat any boss regardless of remaining HP (one-time use per game)'
      }
    };
    
    if (fallbackDescriptions[itemType] && fallbackDescriptions[itemType][level]) {
      return fallbackDescriptions[itemType][level];
    }
    
    return 'Use this item during gameplay';
  },
  
  /**
   * Check if an item is single-level (no levels to upgrade)
   * @param {string} itemType - Item type key
   * @returns {boolean} True if item is single-level
   */
  _isSingleLevelItem(itemType) {
    // Single-level items that don't have multiple levels
    const singleLevelItems = ['destroy_all', 'boss_kill_shot'];
    return singleLevelItems.includes(itemType);
  },
  
  /**
   * Get merge fee for a given source level
   * @param {number} sourceLevel - Source level (1 or 2)
   * @param {boolean} isHyperMerge - If true, calculates L1→L3 direct merge fee ($1.50)
   * @returns {Object} { usd: number, formatted: string, tokenAmount: number, tokenType: string }
   */
  _getMergeFee(sourceLevel, isHyperMerge = false) {
    // Use current payment token from instance or fallback to 'sui'
    const tokenType = this._currentPaymentToken || 'sui';
    // Base fees in USD (from ITEM_MERGING_UPGRADE_SYSTEM_PLAN.md)
    const mergeFees = {
      1: 0.25,  // Level 1 → Level 2: $0.25
      2: 0.50   // Level 2 → Level 3: $0.50
    };
    
    // Hyper merge: L1→L3 direct (9 items, $1.50)
    const feeUsd = isHyperMerge ? 1.50 : (mergeFees[sourceLevel] || 0);
    
    // Get token prices from StoreService
    let tokenPrices = null;
    if (typeof StoreService !== 'undefined' && StoreService.getState) {
      const state = StoreService.getState();
      tokenPrices = state.tokenPrices;
    } else if (typeof getStoreState === 'function') {
      const state = getStoreState();
      tokenPrices = state?.tokenPrices;
    }
    
    // If prices are not available, try to get them from the backend
    // This ensures we always have fresh prices even if loadStoreItems() hasn't completed yet
    if (!tokenPrices) {
      console.warn('⚠️ [STORE INVENTORY TAB] Token prices not in state, prices may be inaccurate');
    }
    
    // Convert USD to token using store utils
    let tokenAmount = 0;
    let formatted = 'N/A';
    
    if (tokenPrices && typeof convertUsdToToken === 'function') {
      const conversion = convertUsdToToken(feeUsd, tokenType, tokenPrices);
      tokenAmount = conversion.amount || 0;
      formatted = conversion.formatted || 'N/A';
    } else {
      // Fallback: show USD if token prices not available
      formatted = `$${feeUsd.toFixed(2)}`;
    }
    
    return {
      usd: feeUsd,
      formatted: formatted,
      tokenAmount: tokenAmount,
      tokenType: tokenType
    };
  },
  
  /**
   * Render a single item type with all levels
   * @param {string} itemType - Item type key
   * @param {Object} itemData - Item data with name and levels
   * @returns {string} HTML string
   */
  _escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _loadoutTypeOrder() {
    const fallback = ['extra_lives', 'force_field', 'orb_level', 'coin_tractor_beam', 'slow_time', 'destroy_all', 'boss_kill_shot'];
    const known = new Set(fallback);
    const offerOrder =
      (typeof StoreService !== 'undefined' && StoreService._state && Array.isArray(StoreService._state.offerOrder))
        ? StoreService._state.offerOrder
        : (typeof getStoreState === 'function' && Array.isArray(getStoreState()?.offerOrder))
          ? getStoreState().offerOrder
          : [];
    const out = [];
    const seen = new Set();
    for (const raw of offerOrder) {
      let id = String(raw ?? '').trim().toLowerCase();
      const marked = id.match(/^(.+):l\d+$/);
      if (marked) id = marked[1];
      if (!known.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    for (const id of fallback) {
      if (!seen.has(id)) out.push(id);
    }
    return out;
  },

  _loadoutTypeName(itemType) {
    const item = typeof getItemById === 'function' ? getItemById(itemType) : null;
    if (item && item.name) return item.name;
    const names = {
      extra_lives: 'Extra Lives',
      force_field: 'Force Field',
      orb_level: 'Orb Level',
      slow_time: 'Slow Time',
      coin_tractor_beam: 'Coin Tractor',
      destroy_all: 'Destroy All',
      boss_kill_shot: 'Boss Kill Shot',
    };
    return names[itemType] || itemType;
  },

  _renderLoadoutStrip() {
    const slots = this._loadoutTypeOrder().map((itemType) => {
      const name = this._escapeHtml(this._loadoutTypeName(itemType));
      const icon = this._escapeHtml(this._itemIcon(itemType));
      return `
        <div class="loadout-strip-slot" role="listitem" data-loadout-type="${itemType}" title="${name}" aria-label="${name}, not selected">
          <span class="loadout-strip-icon" aria-hidden="true">${icon}</span>
          <span class="loadout-strip-level" hidden></span>
        </div>
      `;
    }).join('');
    return `<div class="loadout-strip-block"><h3 class="loadout-strip-label">Your loadout</h3><div class="loadout-strip" role="list" aria-label="Your loadout">${slots}</div></div>`;
  },

  _paintLoadoutStrip(snap) {
    const strip = document.querySelector('#storeInventoryTabContent .loadout-strip');
    if (!strip) return;
    const selection = snap && typeof snap === 'object' ? snap : {};
    strip.querySelectorAll('[data-loadout-type]').forEach((slot) => {
      const itemType = slot.getAttribute('data-loadout-type');
      const value = selection[itemType];
      const active = value != null && value !== false;
      slot.classList.toggle('loadout-strip-slot--on', active);
      const name = this._loadoutTypeName(itemType);
      const levelEl = slot.querySelector('.loadout-strip-level');
      const showLevel = active && !this._isSingleLevelItem(itemType);
      if (levelEl) {
        if (showLevel) {
          const levelNum = value === true ? 1 : Number(value) || 1;
          levelEl.textContent = String(levelNum);
          levelEl.classList.remove('store-item-level--1', 'store-item-level--2', 'store-item-level--3');
          levelEl.classList.add(`store-item-level--${levelNum}`);
          levelEl.hidden = false;
          slot.setAttribute('aria-label', `${name}, level ${levelNum}`);
        } else {
          levelEl.textContent = '';
          levelEl.hidden = true;
          slot.setAttribute('aria-label', active ? `${name}, selected` : `${name}, not selected`);
        }
      }
    });
  },

  _itemIcon(itemType) {
    const item = typeof getItemById === 'function' ? getItemById(itemType) : null;
    const catalogIcon = item && item.icon ? item.icon : '';
    if (typeof storeIconForId === 'function') return storeIconForId(itemType, catalogIcon);
    return catalogIcon || '📦';
  },

  _renderItemType(itemType, itemData, isPrep) {
    const { name, levels, balanceKeys } = itemData;
    const keys = balanceKeys || {};
    
    let levelsHTML = '';
    for (const [level, quantity] of Object.entries(levels)) {
      const levelNum = parseInt(level);
      const balanceKey = keys[level] || `${itemType}_${levelNum}`;
      const paths = this._mergePathsForBalanceKey(balanceKey);
      const ready = paths.filter((path) => quantity >= path.qty);
      const description = this._getItemDescription(itemType, levelNum);
      const showLevel = !this._isSingleLevelItem(itemType);
      const levelMark = showLevel
        ? `<span class="store-item-level store-item-level--${levelNum}">L${levelNum}</span>`
        : '';
      const safeName = this._escapeHtml(name);
      const safeDesc = this._escapeHtml(description);
      const levelLabel = showLevel ? ` level ${levelNum}` : '';
      const face = `
        ${levelMark}
        <span class="store-item-owned">×${quantity}</span>
        <span class="store-item-icon">${this._escapeHtml(this._itemIcon(itemType))}</span>
      `;
      const plateInner = isPrep
        ? `<button type="button" class="store-item-hit inventory-tile-hit" title="${safeDesc}" aria-label="${safeName}${levelLabel}, ${quantity} owned. Select for this run.">${face}</button>`
        : `<div class="inventory-tile-face" title="${safeDesc}">${face}</div>`;
      let caption = '';
      if (paths.length > 0) {
        if (ready.length) {
          caption = `<div class="store-item-caption"><button type="button" class="inventory-merge-open" data-inventory-open-merge aria-label="Merge ${safeName}${levelLabel}">Merge</button></div>`;
        } else {
          const needQty = paths.reduce((min, path) => Math.min(min, path.qty), Infinity);
          caption = `<div class="store-item-caption"><span class="inventory-merge-need">Need ${needQty}</span></div>`;
        }
      }

      levelsHTML += `
        <div class="inventory-item-level-card store-item-tile"
             data-inventory-select-item-type="${itemType}"
             data-inventory-select-level="${levelNum}">
          <div class="store-item-plate">
            ${plateInner}
          </div>
          ${caption}
        </div>
      `;
    }
    
    return `
      <div class="inventory-item-type-card">
        <h4 class="store-item-group-label">${this._escapeHtml(name)}</h4>
        <div class="inventory-item-levels store-item-tile-row">
          ${levelsHTML}
        </div>
      </div>
    `;
  },
  
  /**
   * In prep, the plate toggles the run loadout. Merge is the button under the plate.
   * @param {boolean} isPrep - When true, the plate toggles gameItemSelection.
   */
  _attachInventorySelectionHandlers(itemsByType, isPrep) {
    const root = document.querySelector('#storeInventoryTabContent [data-inventory-items-container]');
    if (!root) return;

    const openFrom = (el) => {
      const itemType = el.getAttribute('data-inventory-select-item-type');
      const levelNum = Number(el.getAttribute('data-inventory-select-level') || 1) || 1;
      this.openMergeSheet(itemType, levelNum, itemsByType);
    };

    root.querySelectorAll('[data-inventory-select-item-type][data-inventory-select-level]').forEach((el) => {
      const itemType = el.getAttribute('data-inventory-select-item-type');
      const levelNum = Number(el.getAttribute('data-inventory-select-level') || 1) || 1;
      const hit = el.querySelector('.inventory-tile-hit');
      if (hit && isPrep) {
        hit.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          this._selectInventoryRowPrepAndMerge(itemType, levelNum);
        });
      }
      const mergeBtn = el.querySelector('[data-inventory-open-merge]');
      if (mergeBtn) {
        mergeBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openFrom(el);
        });
      }
    });
  },

  closeMergeSheet() {
    const overlay = document.querySelector('[data-store-merge]');
    if (overlay) overlay.hidden = true;
    const body = document.querySelector('[data-inventory-merge-body]');
    if (body) body.innerHTML = '';
  },

  _mergePlateHtml(itemType, levelNum, count, showLevel) {
    const levelMark = showLevel
      ? `<span class="store-item-level store-item-level--${levelNum}">L${levelNum}</span>`
      : '';
    return `
      <div class="cart-line-plate merge-recipe-plate" aria-hidden="true">
        ${levelMark}
        <span class="store-item-owned">×${count}</span>
        <span class="store-item-icon">${this._escapeHtml(this._itemIcon(itemType))}</span>
      </div>
    `;
  },

  _mergeFeeLabel(path) {
    const fee = this._getMergeFee(path.sourceLevel, path.isHyperMerge);
    const formatted = String(fee?.formatted || '');
    if (!formatted || formatted.startsWith('$')) return formatted || 'N/A';
    const tokenSymbol = fee.tokenType === 'sui' ? 'SUI' : (fee.tokenType === 'usdc' ? 'USDC' : 'MEWS');
    return `${formatted} ${tokenSymbol}`;
  },

  openMergeSheet(itemType, levelNum, itemsByType) {
    const overlay = document.querySelector('[data-store-merge]');
    const body = document.querySelector('[data-inventory-merge-body]');
    const title = document.querySelector('[data-store-merge-title]');
    if (!overlay || !body) return;

    const itemData = itemsByType?.[itemType];
    const level = Number(levelNum || 1) || 1;
    const quantity = Number(itemData?.levels?.[level] || 0);
    const balanceKey = itemData?.balanceKeys?.[level] || `${itemType}_${level}`;
    const paths = this._mergePathsForBalanceKey(balanceKey)
      .slice()
      .sort((a, b) => a.targetLevel - b.targetLevel || a.qty - b.qty);
    if (!itemData || !paths.length) return;

    const name = itemData.name || itemType;
    const showLevel = !this._isSingleLevelItem(itemType);
    if (title) title.textContent = name;

    body.innerHTML = paths.map((path) => {
      const ready = quantity >= path.qty;
      const feeLabel = this._escapeHtml(this._mergeFeeLabel(path));
      const need = ready ? '' : `<div class="merge-recipe-need">Need ${path.qty} · you have ${quantity}</div>`;
      return `
        <div class="merge-recipe${ready ? '' : ' merge-recipe--short'}">
          ${this._mergePlateHtml(itemType, path.sourceLevel, path.qty, showLevel)}
          <div class="merge-recipe-arrow">
            <div class="merge-recipe-fee">${feeLabel}</div>
            <div class="merge-recipe-arrow-mark" aria-hidden="true">→</div>
            ${need}
          </div>
          ${this._mergePlateHtml(itemType, path.targetLevel, 1, true)}
          <button type="button" class="menu-btn primary inventory-merge-btn" data-merge-recipe="${this._escapeHtml(path.recipeId)}" ${ready ? '' : 'disabled'}>Merge</button>
        </div>
      `;
    }).join('');

    body.querySelectorAll('.inventory-merge-btn').forEach((btn) => {
      const recipeId = btn.getAttribute('data-merge-recipe') || '';
      const path = paths.find((entry) => entry.recipeId === recipeId);
      if (!path || quantity < path.qty) return;
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.initiateMerge(itemType, path.sourceLevel, path.isHyperMerge, path.recipeId, btn);
      });
    });

    overlay.hidden = false;
  },
  
  /**
   * Initiate merge process
   * @param {string} itemType - Item type to merge
   * @param {number} sourceLevel - Source level
   * @param {boolean} isHyperMerge - If true, performs L1→L3 direct merge (9 items), otherwise standard merge (3 items)
   */
  async initiateMerge(itemType, sourceLevel, isHyperMerge = false, recipeId = '', button = null) {
    console.log('🔗 [STORE INVENTORY TAB] Initiating merge', { itemType, sourceLevel, isHyperMerge, recipeId });
    if (!recipeId) {
      alert('This item has no merge recipe.');
      return;
    }
    
    // Get wallet address
    let walletAddress = null;
    if (typeof getWalletAddress === 'function') {
      walletAddress = getWalletAddress();
    } else if (window.walletAPIInstance && window.walletAPIInstance.isConnected()) {
      walletAddress = window.walletAPIInstance.getAddress();
    }
    
    if (!walletAddress) {
      alert('Please connect your wallet first.');
      return;
    }

    // Get payment token from store state
    let paymentToken = 'sui';
    if (typeof StoreService !== 'undefined' && StoreService.getPaymentToken) {
      paymentToken = StoreService.getPaymentToken();
    } else if (typeof getStoreState === 'function') {
      const state = getStoreState();
      paymentToken = state?.paymentToken || 'sui';
    }

    // Get badge discount
    let badgeDiscount = 0;
    try {
      if (window.BadgeService && window.BadgeService.getBadge) {
        const badgeData = await window.BadgeService.getBadge(walletAddress);
        if (badgeData.success && badgeData.hasBadge && badgeData.badge) {
          const discounts = window.BadgeService.getDiscounts 
            ? window.BadgeService.getDiscounts(badgeData.badge.tier)
            : { storeDiscount: 0 };
          badgeDiscount = discounts.storeDiscount || 0;
        }
      }
    } catch (error) {
      console.warn('Failed to get badge discount for merge', error);
    }

    // Determine target level and items needed
    const targetLevel = isHyperMerge ? 3 : (sourceLevel + 1);
    const itemsNeeded = isHyperMerge ? 9 : 3;
    const mergeFee = this._getMergeFee(sourceLevel, isHyperMerge);
    const tokenSymbol = mergeFee.tokenType === 'sui' ? 'SUI' : 
                       (mergeFee.tokenType === 'usdc' ? 'USDC' : 'MEWS');

    const mergeType = isHyperMerge ? 'Hyper Merge' : 'Merge';

    const btn = button instanceof HTMLElement ? button : null;
    const originalHTML = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="btn-icon">⏳</span> Processing...';
    }
    const resetButton = () => {
      if (!btn) return;
      btn.disabled = false;
      btn.innerHTML = originalHTML;
    };

    try {
          // Call merge API. The first signature creates this wallet's access policy when it
          // does not have one yet. The following request builds the craft.
          const API_BASE_URL = window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api');
          const mergeChain =
            (typeof window.GAME_CONFIG !== 'undefined' && window.GAME_CONFIG.NETWORK === 'mainnet')
              ? 'sui:mainnet'
              : 'sui:testnet';
          let playerPolicyDigest = '';
          let result = null;
          for (let policyAttempt = 0; policyAttempt < 8; policyAttempt += 1) {
            const response = await fetch(`${API_BASE_URL}/inventory/merge`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                playerAddress: walletAddress,
                itemType: itemType,
                sourceLevel: sourceLevel,
                targetLevel: targetLevel,
                paymentToken: paymentToken.toUpperCase(),
                isHyperMerge: isHyperMerge,
                recipeId: recipeId,
                badgeDiscount: badgeDiscount,
                ...(playerPolicyDigest ? { playerPolicyDigest } : {}),
              }),
            });

            if (!response.ok) {
              const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
              throw new Error(errorData.error || `HTTP ${response.status}: ${response.statusText}`);
            }

            result = await response.json();
            if (!result.success) {
              throw new Error(result.error || 'Failed to build merge transaction');
            }
            if (result.phase === 'await-player-policy') {
              await new Promise((resolve) => setTimeout(resolve, 1500));
              continue;
            }
            if (result.phase === 'create-player-policy' && result.transaction) {
              if (!window.walletAPIInstance || !window.walletAPIInstance.isConnected()) {
                throw new Error('Wallet not connected');
              }
              const created = await window.walletAPIInstance.signAndExecuteTransaction(result.transaction, {
                chain: mergeChain,
              });
              const createdDigest = typeof created?.digest === 'string' ? created.digest.trim() : '';
              if ((!created?.success && !createdDigest) || !createdDigest) {
                throw new Error(created?.error || 'Player access policy signing failed');
              }
              playerPolicyDigest = createdDigest;
              await new Promise((resolve) => setTimeout(resolve, 1500));
              continue;
            }
            break;
          }

          if (!result?.success || result.phase === 'create-player-policy' || result.phase === 'await-player-policy') {
            throw new Error(result?.message || result?.error || 'Player access policy was not ready. Try the merge again.');
          }
          if (!result.transaction) {
            throw new Error(result.error || 'Failed to build merge transaction');
          }

          // Sign and execute transaction
          if (!window.walletAPIInstance || !window.walletAPIInstance.isConnected()) {
            throw new Error('Wallet not connected');
          }

          const executeResult = await window.walletAPIInstance.signAndExecuteTransaction(result.transaction, {
            chain: mergeChain,
          });

          if (!executeResult?.success && !executeResult?.digest) {
            throw new Error(executeResult?.error || 'Transaction signing failed');
          }

          const digest = executeResult?.digest;
          if (typeof digest !== 'string' || !digest.trim()) {
            throw new Error(executeResult?.error || 'Transaction submitted without a digest');
          }

          // Only on-chain success counts — same pattern as store purchase (poll /api/tx/status).
          const txStatusBase = window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api');
          const network =
            (typeof window.GAME_CONFIG !== 'undefined' && window.GAME_CONFIG.SUI_NETWORK) ||
            (typeof window.GAME_CONFIG !== 'undefined' && window.GAME_CONFIG.suiNetwork) ||
            'testnet';

          let chainStatus = executeResult?.status === 'success' || executeResult?.finalStatus === 'success' ? 'success' : null;
          let chainError = null;
          let attempts = 0;
          const maxAttempts = 40;

          while (chainStatus !== 'success' && chainStatus !== 'failure' && attempts < maxAttempts) {
            await new Promise((r) => setTimeout(r, 500));
            attempts++;
            try {
              const txRes = await fetch(
                `${txStatusBase}/tx/status/${encodeURIComponent(digest)}?network=${encodeURIComponent(network)}`,
                { cache: 'no-store' }
              );
              if (!txRes.ok) continue;
              const txData = await txRes.json().catch(() => null);
              if (txData?.status === 'success' || txData?.status === 'failure') {
                chainStatus = txData.status;
                chainError = txData?.error ?? null;
              }
            } catch (_) {
              /* retry */
            }
          }

          if (chainStatus === 'success') {
            this.closeMergeSheet();
            alert(`✅ ${mergeType} successful! You now have 1x ${itemType} Level ${targetLevel}.`);
            
            // Keep inventory caches consistent (PlayerInventoryCache + store/item-selection).
            // Merge changes on-chain inventory, so invalidate + refetch in background.
            if (window.PlayerInventoryCache?.refreshAfterRewardBackground) {
              window.PlayerInventoryCache.refreshAfterRewardBackground(walletAddress);
            } else if (window.PlayerInventoryCache?.invalidate) {
              window.PlayerInventoryCache.invalidate(walletAddress);
            }

            // Refresh inventory display
            if (window.PlayerInventoryCache?.fetchPlayerInventoryAndCache) {
              // Force a network refresh so this.render() doesn't read stale cache.
              await window.PlayerInventoryCache.fetchPlayerInventoryAndCache(walletAddress, { forceRefresh: true }).catch(() => {});
            }
            await this.render(walletAddress, paymentToken);
            
            // Refresh game pass display (in case credits/tickets changed)
            if (window.GamePassDisplay) {
              await window.GamePassDisplay.refresh(walletAddress, true, true);
            }
          } else {
            const msg =
              chainStatus === 'failure'
                ? `Merge failed on-chain: ${chainError || digest}`
                : `Merge not confirmed in time (digest: ${digest}). Check your wallet or explorer before retrying.`;
            throw new Error(msg);
          }
    } catch (error) {
      console.error('Merge error:', error);
      alert(`❌ Merge failed: ${error.message || 'Unknown error'}`);
    } finally {
      resetButton();
    }
  }
};

// Expose globally
if (typeof window !== 'undefined') {
  window.StoreInventoryTab = StoreInventoryTab;
  window.closeStoreMerge = () => StoreInventoryTab.closeMergeSheet();
}

