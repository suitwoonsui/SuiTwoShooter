// ==========================================
// STORE UI UPDATES - UI Update Functions
// ==========================================
// Handles updating the store UI: selected items summary, balance display, and item prices

console.log('✅ [STORE UI UPDATES] Store UI updates module loaded');

/**
 * Update store UI based on current state (with badge discount)
 */
async function updateStoreUI() {
  const cartPanels = document.querySelectorAll('[data-store-cart-panel]');
  const cartPurchaseBtns = document.querySelectorAll('[data-store-cart-purchase]');

  if (!cartPanels.length) return;
  
  // Get badge discount if available
  let badgeDiscount = 0;
  try {
    const walletAddress = window.walletAPIInstance && window.walletAPIInstance.isConnected()
      ? window.walletAPIInstance.getAddress()
      : null;
    
    if (walletAddress && window.BadgeService && window.BadgeService.getBadge) {
      const badgeData = await window.BadgeService.getBadge(walletAddress);
      if (badgeData.success && badgeData.hasBadge && badgeData.badge) {
        badgeDiscount =
          typeof window.getStoreBadgeDiscountPercent === 'function'
            ? window.getStoreBadgeDiscountPercent(badgeData.badge)
            : 0;
      }
    }
  } catch (error) {
    console.warn('⚠️ [STORE UI UPDATES] Failed to get badge discount for UI update:', error);
  }
  
  // Count selected items and calculate total (with discount)
  let selectedCount = 0;
  const selectedItems = [];
  let totalUsd = 0;
  let totalUsdBeforeDiscount = 0;
  let totalListUsd = 0;
  
  // Update local state reference
  if (typeof updateStoreStateReference === 'function') {
    updateStoreStateReference();
  }
  const state = typeof getStoreState === 'function' ? getStoreState() : null;
  if (!state) return;

  const offers = state.storeOffers && typeof state.storeOffers === 'object' ? state.storeOffers : null;
  const selectedOffers = state.selectedOffers && typeof state.selectedOffers === 'object' ? state.selectedOffers : null;

  function parseAdditionalDataName(additionalData) {
    if (typeof additionalData !== 'string' || !additionalData.trim()) return '';
    try {
      const j = JSON.parse(additionalData);
      if (j && typeof j.name === 'string' && j.name.trim()) return j.name.trim();
    } catch {
      /* ignore */
    }
    return '';
  }

  function baseItemIdFromOfferId(offerId) {
    const s = String(offerId || '').trim();
    // canonical leveled key: "<itemKey>:l<level>"
    const m = s.match(/^(.+):l(\d+)$/);
    if (m && m[1]) return m[1];
    return s;
  }

  function levelFromOfferId(offerId) {
    const s = String(offerId || '').trim();
    const m = s.match(/^(.+):l(\d+)$/);
    if (!m) return null;
    const n = Number(m[2]);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function escapeCartText(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function escapeCartJs(value) {
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  }

  function findStoreItem(baseId) {
    const storeItems = Array.isArray(state.storeItems) ? state.storeItems : [];
    const needle = String(baseId || '').trim().toLowerCase();
    return storeItems.find((it) => String(it?.id || '').trim().toLowerCase() === needle) || null;
  }

  function resolveCartLine(offerId, offer) {
    const baseId = baseItemIdFromOfferId(offerId);
    const matched = findStoreItem(baseId);
    const lvl = levelFromOfferId(offerId);
    const levels = Array.isArray(matched?.levels) ? matched.levels : [];
    const showLevel = Boolean(lvl && levels.length > 1);
    const nameFromAdditional = parseAdditionalDataName(offer?.additionalData ?? offer?.additional_data ?? '');
    const name = nameFromAdditional
      || String(matched?.name || '').trim()
      || String(offer?.name || '').trim()
      || String(offer?.description || '').trim()
      || String(baseId || '').trim()
      || 'Item';
    const bundleLines = Array.isArray(matched?.bundleLineItems) ? matched.bundleLineItems.filter(Boolean) : [];
    const isBundle = matched?.category === 'bundle' || bundleLines.length > 0 || Number(offer?.offerType) === 1;
    const catalogIcon = String(matched?.icon || '').trim() || (isBundle ? '📦' : '');
    const icon = typeof storeIconForId === 'function'
      ? storeIconForId(isBundle ? '' : baseId, catalogIcon)
      : (catalogIcon || '📦');
    let effect = '';
    if (bundleLines.length) {
      effect = bundleLines.join(', ');
    } else if (levels.length) {
      const levelData = levels.find((entry) => Number(entry?.level) === (lvl || 1)) || levels[0];
      effect = String(levelData?.description || levelData?.effect || matched?.description || '').trim();
    } else {
      effect = String(matched?.description || offer?.description || '').trim();
    }
    if (effect && effect.toLowerCase() === String(name).trim().toLowerCase()) effect = '';
    return { name, showLevel, level: lvl, icon, effect };
  }

  if (!offers || !selectedOffers) return;
  for (const [offerId, quantity] of Object.entries(selectedOffers)) {
    if (!(quantity > 0)) continue;
    const offer = offers[offerId];
    if (!offer) continue;
    const resolvedUsd =
      (window.StoreOfferUtils && window.StoreOfferUtils.resolveUsdUnitPrice)
        ? window.StoreOfferUtils.resolveUsdUnitPrice({ offerId })
        : null;
    const rawCents = offer?.priceUsdCents ?? offer?.price_usd_cents;
    const cents = Number(rawCents ?? 0);
    const originalPrice =
      (resolvedUsd != null && Number.isFinite(Number(resolvedUsd)))
        ? Math.max(0, Number(resolvedUsd))
        : (Number.isFinite(cents) ? Math.max(0, cents) / 100 : 0);
    const discountedPrice = badgeDiscount > 0
      ? originalPrice * (1 - badgeDiscount / 100)
      : originalPrice;
    const listUnit = typeof storeListUsdBeforeOfferDiscount === 'function'
      ? storeListUsdBeforeOfferDiscount(originalPrice, typeof storeDiscountPctFromOffer === 'function' ? storeDiscountPctFromOffer(offer) : 0)
      : originalPrice;
    const itemTotalBeforeDiscount = originalPrice * quantity;
    const itemList = listUnit * quantity;
    const itemTotal = discountedPrice * quantity;

    totalUsdBeforeDiscount += itemTotalBeforeDiscount;
    totalListUsd += itemList;
    totalUsd += itemTotal;

    const line = resolveCartLine(offerId, offer);

    selectedItems.push({
      key: offerId,
      itemId: offerId,
      level: line.level,
      showLevel: line.showLevel,
      name: line.name,
      icon: line.icon,
      effect: line.effect,
      quantity,
      unitPrice: originalPrice,
      unitPriceDiscounted: discountedPrice,
      totalPrice: itemTotal,
      totalPriceBeforeDiscount: itemTotalBeforeDiscount
    });
    selectedCount += quantity;
  }
  
  const tokenSymbol = state.paymentToken === 'sui' ? 'SUI' : (state.paymentToken === 'usdc' ? 'USDC' : 'MEWS');
  const tokenPrices = state.tokenPrices || null;

  const listHtml = selectedCount > 0
    ? selectedItems.map((item) => {
      const lineToken = typeof convertUsdToToken === 'function'
        ? convertUsdToToken(item.totalPrice, state.paymentToken, tokenPrices)
        : { formatted: '0' };
      const levelMark = item.showLevel
        ? `<span class="store-item-level store-item-level--${Number(item.level) || 1}">L${Number(item.level) || 1}</span>`
        : '';
      const effectHtml = item.effect
        ? `<p class="cart-line-effect" title="${escapeCartText(item.effect)}">${escapeCartText(item.effect)}</p>`
        : '';
      const safeKey = escapeCartJs(item.key);
      return `<div class="selected-item cart-line" data-item-key="${escapeCartText(item.key)}">
        <div class="cart-line-plate" aria-hidden="true">
          ${levelMark}
          <span class="store-item-icon">${escapeCartText(item.icon)}</span>
        </div>
        <div class="cart-line-body">
          <div class="cart-line-name">${escapeCartText(item.name)}</div>
          <div class="cart-line-meta">×${item.quantity} · ${escapeCartText(lineToken.formatted)} ${tokenSymbol}</div>
          ${effectHtml}
        </div>
        <button type="button" class="cart-line-clear" onclick="clearOfferFromSelection('${safeKey}', event)" title="Remove from cart">×</button>
      </div>`;
    }).join('')
    : '';

  const tokenConversion = typeof convertUsdToToken === 'function'
    ? convertUsdToToken(totalUsd, state.paymentToken, tokenPrices)
    : { formatted: '0', amount: 0 };

  let totalInnerHTML = '';
  if (selectedCount > 0) {
    const usdText = typeof formatUsdPrice === 'function' ? formatUsdPrice(totalUsd) : `$${totalUsd.toFixed(2)}`;
    const discountLabel = typeof storeDiscountLabel === 'function' ? storeDiscountLabel(totalListUsd, totalUsd) : '';
    const wasUsd = discountLabel
      ? `<span class="cart-total-usd-was">${typeof formatUsdPrice === 'function' ? formatUsdPrice(totalListUsd) : `$${totalListUsd.toFixed(2)}`}</span> `
      : '';
    const note = discountLabel ? `<div class="cart-total-note">${escapeCartText(discountLabel)}</div>` : '';
    totalInnerHTML = `<div class="cart-total-token">${escapeCartText(tokenConversion.formatted)} ${tokenSymbol}</div><div class="cart-total-usd">${wasUsd}${usdText}</div>${note}`;
  }

  cartPanels.forEach((panel) => {
    const selectedList = panel.querySelector('[data-selected-items-list]');
    const totalElement = panel.querySelector('[data-store-cart-total]');
    const emptyHint = panel.querySelector('[data-store-cart-empty]');
    if (selectedList) selectedList.innerHTML = listHtml;
    if (totalElement) {
      totalElement.innerHTML = totalInnerHTML;
      totalElement.hidden = selectedCount <= 0;
    }
    if (emptyHint) emptyHint.style.display = 'none';
  });

  const checkoutSummary = document.querySelector('[data-store-checkout-summary]');
  if (checkoutSummary) checkoutSummary.dataset.count = String(selectedCount);
  if (checkoutSummary) {
    if (selectedCount > 0) {
      const noun = selectedCount === 1 ? 'item' : 'items';
      const summaryUsd = typeof formatUsdPrice === 'function' ? formatUsdPrice(totalUsd) : `$${totalUsd.toFixed(2)}`;
      checkoutSummary.textContent = `${selectedCount} ${noun} · ${tokenConversion.formatted} ${tokenSymbol} · ${summaryUsd}`;
    } else {
      checkoutSummary.textContent = '';
    }
  }
  if (selectedCount <= 0) closeStoreReceipt();
  syncStoreCheckoutBar();

  const disablePurchase = selectedCount <= 0;
  cartPurchaseBtns.forEach((btn) => {
    // Cart purchase button is only shown when the cart has lines.
    btn.style.display = disablePurchase ? 'none' : '';
    if (!state.isLoading) {
      btn.disabled = disablePurchase;
    }
  });

  if (typeof updateItemCardStates === 'function') {
    updateItemCardStates();
  }
}

/**
 * Update store balance display based on selected payment token
 */
async function updateStoreBalance() {
  const balanceDisplay = document.getElementById('storeBalanceDisplay');
  const balanceValue = document.getElementById('storeBalanceValue');
  
  if (!balanceDisplay || !balanceValue) {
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
    balanceDisplay.style.display = 'none';
    return;
  }
  
  if (typeof updateStoreStateReference === 'function') {
    updateStoreStateReference();
  }
  const state = typeof getStoreState === 'function' ? getStoreState() : null;
  if (!state) return;
  const token = String(state.paymentToken || 'mews').toLowerCase();
  balanceValue.setAttribute('data-balance-token', token);
  balanceDisplay.style.display = 'flex';
  if (!balanceValue.textContent || balanceValue.textContent === '--') {
    balanceValue.textContent = 'Loading...';
  }

  if (window.TokenBalanceUtils && typeof window.TokenBalanceUtils.paintDisplayedBalances === 'function') {
    await window.TokenBalanceUtils.paintDisplayedBalances();
    return;
  }

  try {
    console.log('💰 [STORE UI UPDATES] Updating balance for token:', token, 'address:', walletAddress);
    
    // Use consolidated token balance utility
    const network =
      String(window.GAME_CONFIG?.NETWORK || '').trim().toLowerCase() === 'mainnet' ? 'mainnet' : 'testnet';
    const balanceResult = await window.TokenBalanceUtils?.fetchTokenBalance(token, walletAddress, network);
    
    if (balanceResult && balanceResult.success) {
      // Format display based on token type
      if (token === 'mews') {
        balanceValue.textContent = `${balanceResult.formattedBalance} MEWS`;
      } else if (token === 'usdc') {
        balanceValue.textContent = `${balanceResult.formattedBalance} USDC`;
      } else if (token === 'sui') {
        balanceValue.textContent = `${balanceResult.formattedBalance} SUI`;
      }
    } else {
      const errorMsg = balanceResult?.error || 'Balance check failed';
      console.error(`❌ [STORE UI UPDATES] ${token.toUpperCase()} balance check failed:`, errorMsg);
      balanceValue.textContent = balanceResult ? 'Error' : '--';
    }
  } catch (error) {
    console.error('❌ [STORE UI UPDATES] Error updating balance:', error);
    balanceValue.textContent = 'Error';
  }
}

/**
 * Update prices in all item cards for current payment token (with badge discount)
 */
async function updateItemPrices() {
  const cards = document.querySelectorAll('.store-item-card');
  
  // Get badge discount if available
  let badgeDiscount = 0;
  try {
    const walletAddress = window.walletAPIInstance && window.walletAPIInstance.isConnected()
      ? window.walletAPIInstance.getAddress()
      : null;
    
    if (walletAddress && window.BadgeService && window.BadgeService.getBadge) {
      const badgeData = await window.BadgeService.getBadge(walletAddress);
      if (badgeData.success && badgeData.hasBadge && badgeData.badge) {
        badgeDiscount =
          typeof window.getStoreBadgeDiscountPercent === 'function'
            ? window.getStoreBadgeDiscountPercent(badgeData.badge)
            : 0;
      }
    }
  } catch (error) {
    console.warn('⚠️ [STORE UI UPDATES] Failed to get badge discount for price update:', error);
  }
  
  cards.forEach(card => {
    const itemId = card.getAttribute('data-item-id');
    const item = typeof getItemById === 'function' ? getItemById(itemId) : null;
    if (!item) return;
    
    card.querySelectorAll('.store-item-tile').forEach((tile) => {
      const level = parseInt(tile.getAttribute('data-level')) || 1;
      const levelData = typeof getItemLevelData === 'function' ? getItemLevelData(itemId, level) : null;
      if (!levelData) return;

      const resolvedUsd =
        (window.StoreOfferUtils && window.StoreOfferUtils.resolveUsdUnitPrice)
          ? window.StoreOfferUtils.resolveUsdUnitPrice({ itemId, level })
          : null;
      const shelfPrice =
        (resolvedUsd != null && Number.isFinite(Number(resolvedUsd)))
          ? Number(resolvedUsd)
          : Number(levelData.usdPrice || 0);
      const listPrice = typeof storeListUsdBeforeOfferDiscount === 'function'
        ? storeListUsdBeforeOfferDiscount(shelfPrice, item.bundleDiscountPct)
        : shelfPrice;
      const discountedPrice = badgeDiscount > 0
        ? shelfPrice * (1 - badgeDiscount / 100)
        : shelfPrice;

      if (typeof updateStoreStateReference === 'function') {
        updateStoreStateReference();
      }
      const state = typeof getStoreState === 'function' ? getStoreState() : null;
      if (!state) return;

      const tokenConversion = typeof convertUsdToToken === 'function'
        ? convertUsdToToken(discountedPrice, state.paymentToken)
        : { formatted: '0', amount: 0 };
      const tokenSymbol = state.paymentToken === 'sui' ? 'SUI' : (state.paymentToken === 'usdc' ? 'USDC' : 'MEWS');
      const priceButton = tile.querySelector('.store-item-price');
      let tokenWas = '';
      if (listPrice > discountedPrice + 0.0001 && typeof convertUsdToToken === 'function') {
        const was = convertUsdToToken(listPrice, state.paymentToken);
        tokenWas = was && was.formatted ? was.formatted : '';
      }
      if (priceButton && typeof storePriceCaptionInnerHtml === 'function') {
        priceButton.innerHTML = storePriceCaptionInnerHtml(
          `${tokenConversion.formatted} ${tokenSymbol}`,
          tokenWas,
          discountedPrice,
          listPrice
        );
      }
    });

    // Wide cards (bundles) still price their row buttons.
    const levelButtons = card.querySelectorAll('.item-level-btn, .item-single-btn');
    
    levelButtons.forEach(button => {
      const level = parseInt(button.getAttribute('data-level')) || 1;
      const levelData = typeof getItemLevelData === 'function' ? getItemLevelData(itemId, level) : null;
      
      if (levelData) {
        // Apply badge discount to price
        const resolvedUsd =
          (window.StoreOfferUtils && window.StoreOfferUtils.resolveUsdUnitPrice)
            ? window.StoreOfferUtils.resolveUsdUnitPrice({ itemId, level })
            : null;
        const originalPrice =
          (resolvedUsd != null && Number.isFinite(Number(resolvedUsd)))
            ? Number(resolvedUsd)
            : Number(levelData.usdPrice || 0);
        const discountedPrice = badgeDiscount > 0 
          ? originalPrice * (1 - badgeDiscount / 100)
          : originalPrice;
        
        // Update local state reference
        if (typeof updateStoreStateReference === 'function') {
          updateStoreStateReference();
        }
        const state = typeof getStoreState === 'function' ? getStoreState() : null;
        if (!state) return;
        
        const tokenConversion = typeof convertUsdToToken === 'function' 
          ? convertUsdToToken(discountedPrice, state.paymentToken)
          : { formatted: '0', amount: 0 };
        const tokenSymbol = state.paymentToken === 'sui' ? 'SUI' : (state.paymentToken === 'usdc' ? 'USDC' : 'MEWS');
        
        // Update price display
        const priceContainer = button.querySelector('.level-price');
        if (priceContainer) {
          const priceToken = priceContainer.querySelector('.price-token');
          const priceUsd = priceContainer.querySelector('.price-usd');
          
          if (priceToken) {
            priceToken.textContent = `${tokenConversion.formatted} ${tokenSymbol}`;
          }

          const listPrice = typeof storeListUsdBeforeOfferDiscount === 'function'
            ? storeListUsdBeforeOfferDiscount(originalPrice, item.bundleDiscountPct)
            : originalPrice;
          const discountLabel = typeof storeDiscountLabel === 'function'
            ? storeDiscountLabel(listPrice, discountedPrice)
            : '';
          if (priceUsd && discountLabel) {
            const listUsd = typeof formatUsdPrice === 'function' ? formatUsdPrice(listPrice) : `$${listPrice.toFixed(2)}`;
            const payUsd = typeof formatUsdPrice === 'function' ? formatUsdPrice(discountedPrice) : `$${discountedPrice.toFixed(2)}`;
            const safe = typeof escapeStorePriceText === 'function' ? escapeStorePriceText : (value) => String(value);
            priceUsd.innerHTML = `<span class="store-item-price-usd-was">${safe(listUsd)}</span> ${safe(payUsd)}<span class="store-item-price-save">${safe(discountLabel)}</span>`;
          } else if (priceUsd) {
            priceUsd.textContent = typeof formatUsdPrice === 'function' ? formatUsdPrice(discountedPrice) : `$${discountedPrice.toFixed(2)}`;
          }
        }
      }
    });
  });
}

function syncStoreCheckoutBar() {
  const summary = document.querySelector('[data-store-checkout-summary]');
  const purchase = document.querySelector('[data-store-checkout-purchase]');
  if (!summary && !purchase) return;
  const modal = document.getElementById('storeModal');
  let tab = modal?.dataset.storeTab || '';
  if (!tab) {
    const active = document.querySelector('#storeModal .store-tab.active');
    if (active?.id === 'storeTabItems') tab = 'items';
    else if (active?.id === 'storeTabBundles') tab = 'bundles';
  }
  const count = Number(summary?.dataset.count || 0);
  const show = (tab === 'items' || tab === 'bundles') && count > 0;
  if (summary) summary.hidden = !show;
  if (purchase) purchase.hidden = !show;
}

function openStoreReceipt() {
  const summary = document.querySelector('[data-store-checkout-summary]');
  if (!summary || Number(summary.dataset.count || 0) <= 0) return;
  const overlay = document.querySelector('[data-store-receipt]');
  if (overlay) overlay.hidden = false;
}

function closeStoreReceipt() {
  const overlay = document.querySelector('[data-store-receipt]');
  if (overlay) overlay.hidden = true;
}

// Expose globally
if (typeof window !== 'undefined') {
  window.updateStoreUI = updateStoreUI;
  window.syncStoreCheckoutBar = syncStoreCheckoutBar;
  window.openStoreReceipt = openStoreReceipt;
  window.closeStoreReceipt = closeStoreReceipt;
  window.updateStoreBalance = updateStoreBalance;
  window.updateItemPrices = updateItemPrices;
}

