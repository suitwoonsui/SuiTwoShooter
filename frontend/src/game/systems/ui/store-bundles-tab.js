// ==========================================
// STORE BUNDLES TAB - Stockroom Bundle Offers
// ==========================================
// Shown whenever the store surface allows the Bundles tab (see store-context-rules.js).
// Credits-only and tickets-only offers stay on the Credits and Tickets screens.

var log = (typeof window !== 'undefined' && window.FrontendLogger)
  ? {
      debug: (cat, msg, data) => window.FrontendLogger.debug(cat, msg, data),
      warn: (cat, msg, data) => window.FrontendLogger.warn(cat, msg, data),
      error: (cat, msg, data) => window.FrontendLogger.error(cat, msg, data),
    }
  : {
      debug: () => {},
      warn: (cat, msg, data) => console.warn(`[${cat}] ${msg}`, data || ''),
      error: (cat, msg, data) => console.error(`[${cat}] ${msg}`, data || ''),
    };

const StoreBundlesTab = {
  _getPaymentToken() {
    if (typeof getStoreState === 'function') {
      const state = getStoreState();
      return state?.paymentToken || 'mews';
    }
    return 'mews';
  },

  async _getBadgeDiscount() {
    try {
      const walletAddress = window.walletAPIInstance && window.walletAPIInstance.isConnected()
        ? window.walletAPIInstance.getAddress()
        : null;
      if (walletAddress && window.BadgeService && window.BadgeService.getBadge) {
        // Same as Items tab: use badge cache; do not refetch on every Bundles visit (was blocking "Loading Bundles…").
        const badgeData = await window.BadgeService.getBadge(walletAddress);
        if (badgeData?.success === true && badgeData?.hasBadge === true && badgeData?.badge) {
          if (typeof window.getStoreBadgeDiscountPercent === 'function') {
            return window.getStoreBadgeDiscountPercent(badgeData.badge);
          }
        }
      }
    } catch (_) { /* ignore */ }
    return 0;
  },

  _escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  _escapeJs(value) {
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  },

  renderBundleCard(bundle, paymentToken, freshPrices, badgeDiscount) {
    const level = bundle?.levels?.[0] || {};
    const shelfPrice = Number(level.usdPrice || 0);
    const listPrice = typeof storeListUsdBeforeOfferDiscount === 'function'
      ? storeListUsdBeforeOfferDiscount(shelfPrice, bundle?.bundleDiscountPct)
      : shelfPrice;
    const discountedPrice = shelfPrice * (1 - (badgeDiscount / 100));
    const tokenSymbol = paymentToken === 'sui' ? 'SUI' : (paymentToken === 'usdc' ? 'USDC' : 'MEWS');
    const tokenPrice = typeof convertUsdToToken === 'function'
      ? convertUsdToToken(discountedPrice, paymentToken, freshPrices).formatted
      : 'N/A';
    let wasFormatted = '';
    if (listPrice > discountedPrice + 0.0001 && typeof convertUsdToToken === 'function') {
      const was = convertUsdToToken(listPrice, paymentToken, freshPrices);
      if (was && was.formatted) wasFormatted = was.formatted;
    }

    const contents = Array.isArray(bundle?.bundleContents) ? bundle.bundleContents : [];
    const pieces = contents.map((piece) => {
      const levelNum = Number(piece?.level);
      const showLevel = Number.isFinite(levelNum) && levelNum > 0;
      const levelMark = showLevel
        ? `<span class="store-item-level store-item-level--${levelNum}">L${levelNum}</span>`
        : '';
      const qty = Number(piece?.qty) > 0 ? Number(piece.qty) : 1;
      const ticket = piece?.baseKey === 'tickets';
      return `
        <div class="store-bundle-piece${ticket ? ' store-bundle-piece--ticket' : ''}">
          ${levelMark}
          <span class="store-item-owned">×${qty}</span>
          <span class="store-item-icon${ticket ? ' store-icon--ticket' : ''}">${this._escapeHtml(piece?.icon || '📦')}</span>
        </div>
      `;
    }).join('');
    const summary = contents.map((piece) => piece?.label).filter(Boolean).join(', ')
      || level.effect
      || 'Bundle contents';
    const safeName = this._escapeHtml(bundle.name);
    const safeSummary = this._escapeHtml(summary);
    const safeId = this._escapeJs(bundle.id);
    const onClick = `selectStoreItem('${safeId}', 1)`;

    return `
      <section class="store-item-card store-item-group store-bundle-offer" data-item-id="${this._escapeHtml(bundle.id)}">
        <h3 class="store-item-group-label">${safeName}</h3>
        <div class="store-item-tile store-bundle-tile item-level-container" data-item-id="${this._escapeHtml(bundle.id)}" data-level="1">
          <div class="store-item-plate store-bundle-plate">
            <button type="button" class="store-item-hit" onclick="${onClick}" title="${safeSummary}" aria-label="${safeName}. ${safeSummary}">
              ${pieces || `<span class="store-item-icon">📦</span>`}
            </button>
          </div>
          <div class="store-item-caption">
            <button type="button" class="store-item-price" onclick="${onClick}" title="${safeSummary}">
              ${storePriceCaptionInnerHtml(
                `${tokenPrice} ${tokenSymbol}`,
                wasFormatted,
                discountedPrice,
                listPrice
              )}
            </button>
          </div>
        </div>
      </section>
    `;
  },

  async render() {
    const container = document.getElementById('storeBundlesTabContent');
    if (!container) {
      log.error('STORE BUNDLES TAB', 'Tab content container not found');
      return;
    }

    let bundleItems = [];
    if (typeof StoreDataSources !== 'undefined' && StoreDataSources.getStoreBundles) {
      bundleItems = await StoreDataSources.getStoreBundles();
    }
    console.log('[STORE BUNDLES TAB] bundles retrieval', {
      method: 'StoreDataSources.getStoreBundles()',
      source: '/api/store/catalog offers (Terminal + Stockroom)',
      retrievedCount: bundleItems.length,
      retrievedIds: bundleItems.map((b) => b?.id),
    });

    if (!bundleItems.length) {
      container.innerHTML = `
        <div class="store-placeholder" style="padding: 2rem; text-align: center; color: #aaa;">
          <h3 style="margin-bottom: 1rem;">No bundles available</h3>
          <p style="margin-bottom: 0.5rem;">No eligible stockroom bundles are available right now.</p>
        </div>
      `;
      return;
    }

    // Ensure bundle rows are available to selection/purchase lookups (getItemById/getItemLevelData).
    const state = typeof getStoreState === 'function' ? getStoreState() : null;
    const existingItems = Array.isArray(state?.storeItems) ? state.storeItems : [];
    const byId = new Map(existingItems.map((item) => [String(item?.id || ''), item]));
    for (const bundle of bundleItems) {
      byId.set(String(bundle.id), bundle);
    }
    const mergedItems = Array.from(byId.values());
    if (state) {
      state.storeItems = mergedItems;
    }
    if (typeof StoreService !== 'undefined' && StoreService._state) {
      StoreService._state.storeItems = mergedItems;
    }
    console.log('[STORE BUNDLES TAB] bundles merge into storeItems', {
      existingCountBeforeMerge: existingItems.length,
      mergedCountAfterMerge: mergedItems.length,
      mergedIdsSample: mergedItems.slice(0, 20).map((i) => i?.id),
    });

    const paymentToken = this._getPaymentToken();
    const pricesP =
      typeof StoreDataSources !== 'undefined' && StoreDataSources.ensureStoreTokenPrices
        ? StoreDataSources.ensureStoreTokenPrices()
        : Promise.resolve(null);
    const [badgeDiscount, freshPrices] = await Promise.all([this._getBadgeDiscount(), pricesP]);

    container.innerHTML = `
      <div class="store-bundles-list" id="storeBundlesItemsContainer"></div>
    `;

    const itemsContainer = document.getElementById('storeBundlesItemsContainer');
    if (!itemsContainer) return;

    itemsContainer.innerHTML = bundleItems
      .map((bundle) => this.renderBundleCard(bundle, paymentToken, freshPrices, badgeDiscount))
      .join('');

    if (typeof updateItemCardStates === 'function') {
      updateItemCardStates();
    }
  },
};

if (typeof window !== 'undefined') {
  window.StoreBundlesTab = StoreBundlesTab;
}
