// ==========================================
// STORE GAME PASS TAB - Game Pass Purchase Tab
// ==========================================
// Handles Game Pass tab content in store modal

// Use FrontendLogger if available, fallback to console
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

const StoreGamePassTab = {
  _balanceHydrateInFlightByAddress: new Map(),

  _storeContext() {
    if (typeof getStoreState === 'function') {
      const state = getStoreState();
      if (state?.context) return state.context;
    }
    if (typeof StoreService !== 'undefined' && StoreService._state) {
      return StoreService._state.context || 'main-menu';
    }
    return 'main-menu';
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

  _iconFor(id) {
    if (typeof storeIconForId === 'function') return storeIconForId(id);
    if (id === 'tickets') return '🎫';
    return '🪙';
  },

  _renderBalanceSectionHTML(gamePassStatus, includeTickets) {
    const hasStatus = !!(gamePassStatus && typeof gamePassStatus === 'object');
    const isLoading = !hasStatus;
    const credits = hasStatus ? (gamePassStatus.gamesRemaining ?? gamePassStatus.credits ?? 0) : 0;
    const tickets = hasStatus ? (gamePassStatus.ticketCount ?? 0) : 0;
    const creditText = isLoading ? '…' : credits.toLocaleString();
    const ticketText = isLoading ? '…' : tickets.toLocaleString();
    const creditIcon = this._iconFor('credits');
    const ticketIcon = this._iconFor('tickets');
    const ticketChip = includeTickets
      ? `<div class="game-pass-balance-chip game-pass-balance-chip--ticket">
          <span class="game-pass-balance-icon store-icon--ticket" aria-hidden="true">${ticketIcon}</span>
          <span id="storeTicketsBalanceTickets">${ticketText}</span>
        </div>`
      : '';
    return `
      <div class="game-pass-balance-chip">
        <span class="game-pass-balance-icon" aria-hidden="true">${creditIcon}</span>
        <span id="storeGamePassBalanceCredits">${creditText}</span>
      </div>
      ${ticketChip}
    `;
  },

  _paintBalance(gamePassStatus, includeTickets) {
    const host = document.getElementById('storeGamePassBalance');
    if (!host) return;
    host.hidden = false;
    host.innerHTML = this._renderBalanceSectionHTML(gamePassStatus, includeTickets);
  },

  _priceCaption(shelfPrice, badgeDiscount, paymentToken, freshPrices, listPrice) {
    const shelf = Number(shelfPrice) || 0;
    const list = Math.max(shelf, Number(listPrice) || 0);
    const discountedPrice = shelf * (1 - (badgeDiscount / 100));
    const tokenSymbol = paymentToken === 'sui' ? 'SUI' : (paymentToken === 'usdc' ? 'USDC' : 'MEWS');
    const tokenPrice = typeof convertUsdToToken === 'function'
      ? convertUsdToToken(discountedPrice, paymentToken, freshPrices).formatted
      : 'N/A';
    let wasFormatted = '';
    if (list > discountedPrice + 0.0001 && typeof convertUsdToToken === 'function') {
      const was = convertUsdToToken(list, paymentToken, freshPrices);
      if (was && was.formatted) wasFormatted = was.formatted;
    }
    return `
      <div class="store-item-caption">
        <span class="store-item-price">
          ${storePriceCaptionInnerHtml(
            `${tokenPrice} ${tokenSymbol}`,
            wasFormatted,
            discountedPrice,
            list
          )}
        </span>
      </div>
    `;
  },

  _unitListUsd(packs, qtyKey) {
    const rows = (Array.isArray(packs) ? packs : [])
      .filter((pack) => Number(pack?.price) > 0 && Number(pack?.[qtyKey]) > 0)
      .slice()
      .sort((a, b) => Number(a[qtyKey]) - Number(b[qtyKey]));
    const base = rows.find((pack) => pack.isSingle) || rows[0];
    if (!base) return 0;
    return Number(base.price) / Math.max(1, Number(base[qtyKey]) || 1);
  },

  _packPlateHtml(icon, qty, title, priceHtml, purchaseOnClick, tone) {
    const safeTitle = this._escapeHtml(title);
    const ticket = tone === 'ticket';
    return `
      <div class="store-item-tile store-pass-tile${ticket ? ' store-pass-tile--ticket' : ''}">
        <div class="store-item-plate" title="${safeTitle}">
          <div class="inventory-tile-face store-pass-face">
            <span class="store-item-icon${ticket ? ' store-icon--ticket' : ''}">${icon}</span>
            <span class="store-pass-amount">×${qty}</span>
          </div>
        </div>
        ${priceHtml}
        <button type="button" class="store-pass-purchase pack-purchase-btn" onclick="${purchaseOnClick}">Purchase</button>
      </div>
    `;
  },

  _hydrateBalanceIfMissing(walletAddress) {
    if (!walletAddress) return;
    if (window._preloadedGamePassStatus && window._preloadedGamePassStatus[walletAddress]) return;
    if (!window.GamePassService || typeof window.GamePassService.getGamePassStatus !== 'function') return;

    const existing = this._balanceHydrateInFlightByAddress.get(walletAddress);
    if (existing) return;

    const p = window.GamePassService.getGamePassStatus(walletAddress, false)
      .then((status) => {
        if (!window._preloadedGamePassStatus) window._preloadedGamePassStatus = {};
        window._preloadedGamePassStatus[walletAddress] = status;

        // Update balance section in-place (do not re-render whole tab).
        const creditsEl = document.getElementById('storeGamePassBalanceCredits');
        if (creditsEl) creditsEl.textContent = String((status?.gamesRemaining ?? status?.credits ?? 0).toLocaleString());
        const ticketsEl = document.getElementById('storeTicketsBalanceTickets');
        if (ticketsEl) ticketsEl.textContent = String((status?.ticketCount ?? 0).toLocaleString());
      })
      .catch(() => {})
      .finally(() => {
        this._balanceHydrateInFlightByAddress.delete(walletAddress);
      });

    this._balanceHydrateInFlightByAddress.set(walletAddress, p);
  },

  /**
   * Render Game Pass tab content
   * @param {string} walletAddress - Player's wallet address
   * @param {string} paymentToken - Payment token ('mews', 'sui', 'usdc')
   * @param {number} badgeDiscount - Badge discount percentage (0-25)
   * @param {Object} gamePassStatus - Current game pass status
   */
  async render(walletAddress, paymentToken, badgeDiscount = 0, gamePassStatus = null) {
    const container = document.getElementById('storeGamePassTabContent');
    if (!container) {
      log.error('STORE GAME PASS TAB', 'Tab content container not found');
      return;
    }

    let freshPrices = null;
    if (typeof StoreDataSources !== 'undefined' && StoreDataSources.ensureStoreTokenPrices) {
      freshPrices = await StoreDataSources.ensureStoreTokenPrices();
    }
    if (!freshPrices) {
      log.warn('STORE GAME PASS TAB', 'Token prices unavailable (StoreDataSources.ensureStoreTokenPrices / GET /prices/tokens)');
    }

    const includeTickets = this._storeContext() !== 'credits-only';
    const PACKS = await (typeof StoreDataSources !== 'undefined' && StoreDataSources.getStoreCreditPacks
      ? StoreDataSources.getStoreCreditPacks()
      : Promise.resolve(null));
    const ticketPacks = includeTickets && typeof StoreDataSources !== 'undefined' && StoreDataSources.getStoreTicketBundles
      ? await StoreDataSources.getStoreTicketBundles()
      : [];

    const cachedStatus =
      (typeof window !== 'undefined' && window._preloadedGamePassStatus && walletAddress)
        ? window._preloadedGamePassStatus[walletAddress]
        : null;
    const resolvedStatus = gamePassStatus || cachedStatus || null;
    this._paintBalance(resolvedStatus, includeTickets);
    this._hydrateBalanceIfMissing(walletAddress);

    const creditPacks = Array.isArray(PACKS) ? PACKS : [];
    if (!creditPacks.length && !ticketPacks.length) {
      container.innerHTML = `
        <div class="store-placeholder" style="padding: 2rem; text-align: center; color: #aaa;">
          <h3 style="margin-bottom: 1rem;">No packs available</h3>
          <p style="margin-bottom: 0.5rem;">The store is empty right now.</p>
        </div>
      `;
      return;
    }

    const safeToken = this._escapeJs(paymentToken);
    const discount = Number(badgeDiscount) || 0;
    const creditUnit = this._unitListUsd(creditPacks, 'games');
    const ticketUnit = this._unitListUsd(ticketPacks, 'quantity');
    const creditPlates = creditPacks.map((pack) => {
      const qty = Math.max(1, Number(pack.games || 0) || 1);
      const purchaseOnClick = pack.isSingle
        ? `StoreGamePassTab.purchaseSingleCredit(event, '${safeToken}', ${discount}); return false;`
        : `StoreGamePassTab.purchasePack(event, '${this._escapeJs(pack.offerId)}', '${safeToken}', ${discount}); return false;`;
      const title = pack.name || `${qty} credits`;
      const list = creditUnit > 0 ? creditUnit * qty : Number(pack.price || 0);
      return this._packPlateHtml(
        this._iconFor('credits'),
        qty,
        title,
        this._priceCaption(Number(pack.price || 0), discount, paymentToken, freshPrices, list),
        purchaseOnClick
      );
    }).join('');

    const ticketPlates = ticketPacks.map((pack) => {
      const qty = Math.max(1, Number(pack.quantity || 0) || 1);
      const purchaseOnClick = pack.isSingle
        ? `StoreTournamentTicketsTab.purchaseSingleTicket(event, '${safeToken}', ${discount}); return false;`
        : `StoreTournamentTicketsTab.purchaseTickets(event, '${this._escapeJs(pack.offerId)}', '${safeToken}', ${discount}); return false;`;
      const title = pack.name || `${qty} tickets`;
      const list = ticketUnit > 0 ? ticketUnit * qty : Number(pack.price || 0);
      return this._packPlateHtml(
        this._iconFor('tickets'),
        qty,
        title,
        this._priceCaption(Number(pack.price || 0), discount, paymentToken, freshPrices, list),
        purchaseOnClick,
        'ticket'
      );
    }).join('');

    const creditsSection = creditPlates
      ? `<section class="store-item-card store-item-group">
          <h3 class="store-item-group-label">Credits</h3>
          <div class="store-item-tile-row">${creditPlates}</div>
        </section>`
      : '';
    const ticketsSection = ticketPlates
      ? `<section class="store-item-card store-item-group" id="storePassTickets">
          <h3 class="store-item-group-label">Tickets</h3>
          <div class="store-item-tile-row">${ticketPlates}</div>
        </section>`
      : '';

    const divider = creditsSection && ticketsSection
      ? '<div class="store-pass-divider" role="separator"></div>'
      : '';

    container.innerHTML = `
      <div class="game-pass-tab-content">
        ${creditsSection}
        ${divider}
        ${ticketsSection}
      </div>
    `;

    if (this._focusSection === 'tickets') {
      const section = document.getElementById('storePassTickets');
      if (section && typeof section.scrollIntoView === 'function') {
        section.scrollIntoView({ block: 'start' });
      }
      this._focusSection = null;
    }
  },

  async purchaseSingleCredit(event, paymentToken, badgeDiscount) {
    if (typeof beginStorePurchaseClick === 'function') beginStorePurchaseClick(event);
    try {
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
    if (!window.GamePassService || typeof window.GamePassService.purchaseSingleCredit !== 'function') {
      alert('Game Pass service not available.');
      return;
    }
    try {
      const result = await window.GamePassService.purchaseSingleCredit(
        walletAddress,
        paymentToken.toUpperCase(),
        badgeDiscount
      );
      if (!result.success) throw new Error(result.error || 'Failed to build purchase transaction');
      if (!window.walletAPIInstance || !window.walletAPIInstance.isConnected()) throw new Error('Wallet not connected');
      const executeResult = await window.walletAPIInstance.signAndExecuteTransaction(result.transaction, {
        chain: window.GamePassService._storeChain(),
      });
      if (!executeResult.success) throw new Error(executeResult.error || 'Transaction failed');
      await window.GamePassService.completeStorePurchase(walletAddress, result.items, executeResult.digest);
      if (window.GamePassDisplay?.refreshAfterPurchase) {
        await window.GamePassDisplay.refreshAfterPurchase(walletAddress);
      } else if (window.GamePassDisplay) {
        await window.GamePassDisplay.refresh(walletAddress, true, true);
      }
      alert('✅ Purchase successful! You now have 1 credit.');
      const status = await window.GamePassService.getGamePassStatus(walletAddress, false);
      if (status.success) {
        if (!window._preloadedGamePassStatus) window._preloadedGamePassStatus = {};
        window._preloadedGamePassStatus[walletAddress] = status;
      }
      await this.render(walletAddress, paymentToken, badgeDiscount, status);
    } catch (error) {
      log.error('STORE GAME PASS TAB', 'Error purchasing single credit', error);
      alert(`Purchase failed: ${error.message || 'Unknown error'}`);
    }
    } finally {
      if (typeof endStorePurchaseClick === 'function') endStorePurchaseClick();
    }
  },

  /**
   * Purchase a credit pack
   */
  async purchasePack(event, offerId, paymentToken, badgeDiscount) {
    if (typeof beginStorePurchaseClick === 'function') beginStorePurchaseClick(event);
    const purchaseButton = event?.target?.closest?.('.pack-purchase-btn') || null;
    try {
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

    if (!window.GamePassService) {
      alert('Game Pass service not available.');
      return;
    }

      // Show loading - find button from the clicked element
      const btn = purchaseButton
        || document.querySelector(`.pack-purchase-btn[onclick*="purchasePack(event, '${String(offerId)}'"]`);
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span class="btn-icon">⏳</span> Processing...';
      }

      // Build purchase transaction
      const result = await window.GamePassService.purchaseCreditPack(
        walletAddress,
        offerId,
        paymentToken.toUpperCase(),
        badgeDiscount
      );

      if (!result.success) {
        throw new Error(result.error || 'Failed to build purchase transaction');
      }

      // Sign and execute transaction
      if (!window.walletAPIInstance || !window.walletAPIInstance.isConnected()) {
        throw new Error('Wallet not connected');
      }

      const executeResult = await window.walletAPIInstance.signAndExecuteTransaction(result.transaction, {
        chain: window.GamePassService._storeChain(),
      });

      if (executeResult.success) {
        await window.GamePassService.completeStorePurchase(walletAddress, result.items, executeResult.digest);
        if (window.GamePassDisplay?.refreshAfterPurchase) {
          await window.GamePassDisplay.refreshAfterPurchase(walletAddress);
        } else if (window.GamePassDisplay) {
          await window.GamePassDisplay.refresh(walletAddress, true, true);
        }
        alert(`✅ Purchase successful!`);
        
        const status = await window.GamePassService.getGamePassStatus(walletAddress, false);
        
        // Update cached game pass status so tab switches use fresh data
        if (status.success) {
          if (!window._preloadedGamePassStatus) {
            window._preloadedGamePassStatus = {};
          }
          window._preloadedGamePassStatus[walletAddress] = status;
        }
        
        await this.render(walletAddress, paymentToken, badgeDiscount, status);
        
        // Update store buttons after purchase (show Continue/Back options if in credits-only mode)
        if (typeof updateStoreButtons === 'function') {
          let context = 'main-menu';
          if (typeof getStoreState === 'function') {
            const state = getStoreState();
            context = state.context || 'main-menu';
          }
          updateStoreButtons('gamePass', context);
        }
        
        // If this purchase was from the end-demo modal, check if we should show continue option
        if (window._endDemoPurchaseContext && typeof window._endDemoPurchaseContext.checkCreditsAndContinue === 'function') {
          // Small delay to ensure state is updated
          setTimeout(() => {
            window._endDemoPurchaseContext.checkCreditsAndContinue();
            // Clear context after use
            delete window._endDemoPurchaseContext;
          }, 500);
        }
      } else {
        throw new Error(executeResult.error || 'Transaction failed');
      }
    } catch (error) {
      log.error('STORE GAME PASS TAB', 'Error purchasing pack', error);
      alert(`Purchase failed: ${error.message || 'Unknown error'}`);
    } finally {
      const btn = purchaseButton
        || document.querySelector(`.pack-purchase-btn[onclick*="purchasePack(event, '${String(offerId)}'"]`);
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = 'Purchase';
      }
      if (typeof endStorePurchaseClick === 'function') endStorePurchaseClick();
    }
  },

};

// Export to window
if (typeof window !== 'undefined') {
  window.StoreGamePassTab = StoreGamePassTab;
}

