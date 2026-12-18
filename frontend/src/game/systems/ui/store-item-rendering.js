// ==========================================
// STORE ITEM RENDERING - Item Card Creation and Updates
// ==========================================
// Handles creating item cards and updating their visual states

console.log('✅ [STORE ITEM RENDERING] Store item rendering module loaded');

function getStoreOffersMap() {
  const state = typeof getStoreState === 'function' ? getStoreState() : null;
  return state?.storeOffers || null;
}

function toDynamicProvisionKey(raw) {
  return (window.StoreOfferUtils && window.StoreOfferUtils.toDynamicProvisionKey)
    ? window.StoreOfferUtils.toDynamicProvisionKey(raw)
    : String(raw || '')
        .trim()
        .replace(/[-\s]+/g, '_')
        .replace(/([A-Z])/g, '_$1')
        .replace(/^_+/, '')
        .toLowerCase();
}

function escapeStoreTileText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function readStoreOwnedCount(itemId, level, hasLevels) {
  let walletAddress = null;
  if (typeof getWalletAddress === 'function') {
    walletAddress = getWalletAddress();
  } else if (window.walletAPIInstance && window.walletAPIInstance.isConnected()) {
    walletAddress = window.walletAPIInstance.getAddress();
  }
  if (!walletAddress) return 0;
  const inv = window.PlayerInventoryCache?.getFreshOrNull?.(walletAddress);
  if (!inv) return 0;
  const key = hasLevels ? `${itemId}_${level}` : String(itemId);
  return Number(inv[key] || 0);
}

/**
 * Create item card element
 */
async function createItemCard(item) {
  const card = document.createElement('section');
  card.className = 'store-item-card store-item-group';
  card.setAttribute('data-item-id', item.id);
  
  // Get badge discount if available
  let badgeDiscount = 0;
  try {
    const walletAddress = window.walletAPIInstance && window.walletAPIInstance.isConnected()
      ? window.walletAPIInstance.getAddress()
      : null;
    
    if (walletAddress && window.BadgeService && window.BadgeService.getBadge) {
      const badgeData = await window.BadgeService.getBadge(walletAddress);
      console.log('🔍 [STORE ITEM RENDERING] Badge check result:', {
        success: badgeData?.success,
        hasBadge: badgeData?.hasBadge,
        badgeExists: !!badgeData?.badge,
        tier: badgeData?.badge?.tier,
        badgeId: badgeData?.badge?.badgeId,
        fullResponse: badgeData
      });
      
      if (
        badgeData &&
        badgeData.success === true &&
        badgeData.hasBadge === true &&
        badgeData.badge &&
        typeof window.getStoreBadgeDiscountPercent === 'function'
      ) {
        badgeDiscount = window.getStoreBadgeDiscountPercent(badgeData.badge);
        console.log('✅ [STORE ITEM RENDERING] Badge discount found:', badgeDiscount, '% (tier', badgeData.badge.tier, ')');
      } else {
        console.log('✅ [STORE ITEM RENDERING] No badge discount - hasBadge:', badgeData?.hasBadge, 'badge:', !!badgeData?.badge, 'tier:', badgeData?.badge?.tier);
      }
    }
  } catch (error) {
    console.warn('⚠️ [STORE ITEM RENDERING] Failed to get badge discount for item card:', error);
    // Ensure discount is 0 on error
    badgeDiscount = 0;
  }
  
  const levels = Array.isArray(item?.levels) ? item.levels : [];
  const hasLevels = levels.length > 0;
  
  // Build level buttons HTML
  let levelsHTML = '';
  const renderLevels = hasLevels ? levels : (function buildBaseLevel() {
    // For no-level items, price may live only in the offers map (Stockroom item listing base offerId = "<itemId>").
    const id = String(item?.id || '').trim();
    const dyn = toDynamicProvisionKey(id);
    const resolvedOfferId =
      (window.StoreOfferUtils && window.StoreOfferUtils.resolveOfferIdForItemLevel)
        ? window.StoreOfferUtils.resolveOfferIdForItemLevel(id, 1)
        : null;
    const offerUsd =
      (window.StoreOfferUtils && window.StoreOfferUtils.resolveUsdUnitPrice)
        ? window.StoreOfferUtils.resolveUsdUnitPrice({ itemId: id, level: 1 })
        : null;
    const directUsd =
      (item?.usdPrice != null && Number(item.usdPrice) >= 0)
        ? Number(item.usdPrice)
        : ((item?.priceUsdCents != null && Number(item.priceUsdCents) >= 0)
          ? Number(item.priceUsdCents) / 100
          : null);
    return [{
    level: 1,
    effect: item?.effect || item?.description || '',
    usdPrice:
      (directUsd != null ? directUsd : (offerUsd != null ? offerUsd : 0)),
    prices: item?.prices,
    }];
  })();

  renderLevels.forEach(levelData => {
    const level = levelData.level || 1;
    const quantity = typeof getItemQuantity === 'function' ? getItemQuantity(item.id, level) : 0;
    const hasQuantity = quantity > 0;
    
    // Apply badge discount to price
    const originalPrice = Number(levelData.usdPrice || 0);
    const discountedPrice = badgeDiscount > 0 
      ? originalPrice * (1 - badgeDiscount / 100)
      : originalPrice;
    
    // Use discounted price for token conversion
    const usdPrice = discountedPrice;
    
    // Get payment token from state
    let paymentToken = 'mews';
    if (typeof getStoreState === 'function') {
      const state = getStoreState();
      paymentToken = state.paymentToken || 'mews';
    } else if (typeof StoreService !== 'undefined' && StoreService.getState) {
      const state = StoreService.getState();
      paymentToken = state.paymentToken || 'mews';
    }
    
    // Always recalculate using fresh prices from state to ensure consistency with purchase API
    // This ensures the displayed price matches what the wallet will show
    let tokenPriceDisplay = '';
    const tokenSymbol = paymentToken === 'sui' ? 'SUI' : (paymentToken === 'usdc' ? 'USDC' : 'MEWS');
    
    // Get fresh prices from state (same ones used by purchase API)
    let freshPrices = null;
    if (typeof getStoreState === 'function') {
      const state = getStoreState();
      freshPrices = state?.tokenPrices;
    } else if (typeof StoreService !== 'undefined' && StoreService.getState) {
      const state = StoreService.getState();
      freshPrices = state?.tokenPrices;
    }
    
    if (freshPrices && typeof convertUsdToToken === 'function') {
      // Always recalculate using fresh prices to match purchase API
      const tokenConversion = convertUsdToToken(usdPrice, paymentToken, freshPrices);
      tokenPriceDisplay = tokenConversion.formatted;
      // Log full calculation details
      const calculation = usdPrice / freshPrices[paymentToken];
      console.log('💰 [STORE ITEM RENDERING] Price calculation for display', {
        itemId: item.id,
        level,
        usdPrice,
        paymentToken,
        tokenPrice: freshPrices[paymentToken],
        rawCalculation: calculation,
        calculatedAmount: tokenConversion.amount,
        displayAmount: tokenPriceDisplay,
        formattedDetails: {
          calculation: `${usdPrice} / ${freshPrices[paymentToken]} = ${calculation}`,
          expectedResult: `${calculation} ${paymentToken.toUpperCase()}`,
        },
      });
    } else if (levelData.prices && levelData.prices[paymentToken] && levelData.prices[paymentToken].display) {
      // Fallback to backend-provided price if fresh prices not available
      tokenPriceDisplay = levelData.prices[paymentToken].display;
      console.warn('⚠️ [STORE ITEM RENDERING] Using backend-provided price (fresh prices not available)', {
        itemId: item.id,
        level,
        paymentToken,
        backendDisplay: tokenPriceDisplay,
        backendAmount: levelData.prices[paymentToken].amount,
        usdPrice,
      });
    } else {
      // Last resort: calculate without prices
      if (typeof convertUsdToToken === 'function') {
        const tokenConversion = convertUsdToToken(usdPrice, paymentToken);
        tokenPriceDisplay = tokenConversion.formatted;
      } else {
        tokenPriceDisplay = 'N/A';
      }
    }
    
    const selectedClass = hasQuantity ? 'selected' : '';
    
    const offerId =
      (window.StoreOfferUtils && window.StoreOfferUtils.resolveOfferIdForItemLevel)
        ? window.StoreOfferUtils.resolveOfferIdForItemLevel(item.id, level)
        : null;
    const isLevelLessSingle = !hasLevels; // item has no levels array in Provisions
    const safeOfferId = String(offerId || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const safeItemId = String(item.id || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const onClick =
      (isLevelLessSingle && offerId)
        ? `selectStoreOffer('${safeOfferId}')`
        : `selectStoreItem('${safeItemId}', ${level})`;

    let wasFormatted = '';
    if (badgeDiscount > 0 && typeof convertUsdToToken === 'function') {
      const wasConversion = convertUsdToToken(originalPrice, paymentToken, freshPrices || undefined);
      if (wasConversion && wasConversion.formatted) wasFormatted = wasConversion.formatted;
    }

    const owned = readStoreOwnedCount(item.id, level, hasLevels);
    const effectTitle = escapeStoreTileText(levelData.effect || item.description || item.name || '');
    const levelMark = hasLevels
      ? `<span class="store-item-level store-item-level--${level}">L${level}</span>`
      : '';
    const ownedMark = owned > 0
      ? `<span class="store-item-owned">×${owned}</span>`
      : `<span class="store-item-owned" hidden></span>`;
    const stepperHtml = hasQuantity ? storeTileStepperHtml(safeItemId, level, quantity) : '';

    levelsHTML += `
      <div class="store-item-tile item-level-container ${selectedClass}" data-item-id="${escapeStoreTileText(item.id)}" data-level="${level}">
        <div class="store-item-plate ${selectedClass}" data-item-id="${escapeStoreTileText(item.id)}" data-level="${level}">
          <button type="button" class="store-item-hit" onclick="${onClick}" title="${effectTitle}">
            ${levelMark}
            ${ownedMark}
            <span class="store-item-icon">${escapeStoreTileText(typeof storeIconForId === 'function' ? storeIconForId(item.id, item.icon) : (item.icon || '📦'))}</span>
          </button>
          ${stepperHtml}
        </div>
        <div class="store-item-caption">
          <button type="button" class="store-item-price" onclick="${onClick}" title="${effectTitle}">
            ${storePriceCaptionInnerHtml(
              `${tokenPriceDisplay} ${tokenSymbol}`,
              wasFormatted,
              usdPrice,
              originalPrice
            )}
          </button>
        </div>
      </div>
    `;
  });
  
  card.innerHTML = `
    <h3 class="store-item-group-label">${escapeStoreTileText(item.name)}</h3>
    <div class="store-item-tile-row">
      ${levelsHTML}
    </div>
  `;
  
  return card;
}

/**
 * Update visual states of item cards (selected/disabled)
 */
function storeTileStepperHtml(safeItemId, level, quantity) {
  return `
    <div class="item-quantity-controls store-item-stepper">
      <button type="button" class="quantity-btn quantity-decrease" onclick="removeItemFromSelection('${safeItemId}', ${level}, event)" title="Decrease quantity">−</button>
      <span class="quantity-display">${quantity}</span>
      <button type="button" class="quantity-btn quantity-increase" onclick="addItemToSelection('${safeItemId}', ${level}, event)" title="Increase quantity">+</button>
    </div>
  `;
}

function syncStoreTileQuantity(container, itemId, level, quantity) {
  const plate = container.querySelector('.store-item-plate');
  const priceBtn = container.querySelector('.store-item-price');
  const hasQuantity = quantity > 0;
  container.classList.toggle('selected', hasQuantity);
  if (plate) plate.classList.toggle('selected', hasQuantity);
  if (priceBtn) priceBtn.hidden = false;

  const caption = container.querySelector('.store-item-caption');
  const stray = caption ? caption.querySelector('.item-quantity-controls') : null;
  if (stray) stray.remove();
  if (!plate) return;

  let controls = plate.querySelector('.item-quantity-controls');
  if (hasQuantity) {
    const safeItemId = String(itemId || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    if (!controls) {
      plate.insertAdjacentHTML('beforeend', storeTileStepperHtml(safeItemId, level, quantity));
    } else {
      const quantityDisplay = controls.querySelector('.quantity-display');
      if (quantityDisplay) quantityDisplay.textContent = String(quantity);
    }
    return;
  }

  if (controls) controls.remove();
}

function updateItemCardStates() {
  const cards = document.querySelectorAll('.store-item-card');
  
  cards.forEach(card => {
    const itemId = card.getAttribute('data-item-id');
    const item = typeof getItemById === 'function' ? getItemById(itemId) : null;
    if (!item) return;

    const isTileGroup = card.classList.contains('store-item-group');
    const levelContainers = card.querySelectorAll('.item-level-container');
    let hasAnySelection = false;
    
    levelContainers.forEach(container => {
      const level = parseInt(container.getAttribute('data-level')) || 1;
      const quantity = typeof getItemQuantity === 'function' ? getItemQuantity(itemId, level) : 0;
      const hasQuantity = quantity > 0;
      if (hasQuantity) hasAnySelection = true;

      if (isTileGroup || container.classList.contains('store-item-tile')) {
        syncStoreTileQuantity(container, itemId, level, quantity);
        return;
      }
      
      const button = container.querySelector('.item-level-btn, .item-single-btn');
      const quantityControls = container.querySelector('.item-quantity-controls');
      if (!button) return;
      
      if (hasQuantity) {
        button.classList.add('selected');
        container.classList.add('selected');
        
        if (!quantityControls) {
          const levelData = typeof getItemLevelData === 'function' ? getItemLevelData(itemId, level) : null;
          if (levelData) {
            const controlsHTML = `
              <div class="item-quantity-controls">
                <button class="quantity-btn quantity-decrease" onclick="removeItemFromSelection('${itemId}', ${level}, event)" title="Decrease quantity">−</button>
                <span class="quantity-display">${quantity}</span>
                <button class="quantity-btn quantity-increase" onclick="addItemToSelection('${itemId}', ${level})" title="Increase quantity">+</button>
              </div>
            `;
            container.insertAdjacentHTML('beforeend', controlsHTML);
          }
        } else {
          const quantityDisplay = quantityControls.querySelector('.quantity-display');
          if (quantityDisplay) {
            quantityDisplay.textContent = quantity;
          }
        }
      } else {
        button.classList.remove('selected');
        container.classList.remove('selected');
        if (quantityControls) quantityControls.remove();
      }
      
      button.classList.remove('disabled');
    });

    if (isTileGroup) {
      card.classList.remove('selected');
      return;
    }
    
    if (hasAnySelection) {
      card.classList.add('selected');
    } else {
      card.classList.remove('selected');
    }
    
    levelContainers.forEach(container => {
      if (container.classList.contains('store-item-tile')) return;
      const level = parseInt(container.getAttribute('data-level')) || 1;
      const quantity = typeof getItemQuantity === 'function' ? getItemQuantity(itemId, level) : 0;
      const hasQuantity = quantity > 0;
      
      const levelButtonWrapper = container.querySelector('.level-button-wrapper');
      const existingClearBtn = container.querySelector('.level-clear-btn');
      
      if (hasQuantity && !existingClearBtn && levelButtonWrapper) {
        const clearBtnHTML = `<button class="level-clear-btn" onclick="clearLevelSelection('${itemId}', ${level}, event)" title="Clear this level">✕</button>`;
        levelButtonWrapper.insertAdjacentHTML('beforeend', clearBtnHTML);
      } else if (!hasQuantity && existingClearBtn) {
        existingClearBtn.remove();
      }
    });
  });
}

// Expose globally
if (typeof window !== 'undefined') {
  window.createItemCard = createItemCard;
  window.updateItemCardStates = updateItemCardStates;
}

