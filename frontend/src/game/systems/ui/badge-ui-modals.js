// ==========================================
// BADGE UI MODALS - Modal Creation and Display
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

log.info('BADGE UI MODALS', 'Badge UI modals module loaded');

var BADGE_TIER_OFFERS = [
  { name: 'Standard', games: 1, store: 0, gameplay: 0 },
  { name: 'Common', games: 5, store: 5, gameplay: 0 },
  { name: 'Uncommon', games: 15, store: 10, gameplay: 5 },
  { name: 'Rare', games: 35, store: 15, gameplay: 10 },
  { name: 'Epic', games: 75, store: 20, gameplay: 15 },
  { name: 'Legendary', games: 150, store: 25, gameplay: 20 },
];

var BADGE_MINT_BUTTON_LABEL = 'Mint badge · $0.10 in SUI';
var BADGE_UPGRADE_BUTTON_LABEL = 'Upgrade badge · $0.10 in SUI';

function badgeOfferPercents(tier, discounts) {
  if (discounts && typeof discounts === 'object') {
    return {
      store: Number(discounts.store) || 0,
      gameplay: Number(discounts.gameplay) || 0,
    };
  }
  return BADGE_TIER_OFFERS[tier] || { store: 0, gameplay: 0 };
}

function badgeRewardLine(store, gameplay) {
  const rewards = [];
  if (store > 0) rewards.push(`${store}% off the store`);
  if (gameplay > 0) rewards.push(`${gameplay}% off game starts`);
  return rewards.join(' and ');
}

function badgeNextReward(tier) {
  const next = BADGE_TIER_OFFERS[(Number(tier) || 0) + 1];
  if (!next) return '';
  const reward = badgeRewardLine(next.store, next.gameplay);
  return reward
    ? `Play ${next.games} games to reach ${next.name}: ${reward}.`
    : `Play ${next.games} games to reach ${next.name}.`;
}

function badgeMintHeadline(reason) {
  return reason === 'first-game' ? 'Your first game is done.' : 'Mint your badge';
}

function bindBadgeOverlayDismiss(modal, onDismiss) {
  if (!modal || modal.dataset.dismissBound === '1') return;
  modal.dataset.dismissBound = '1';
  modal.addEventListener('click', (event) => {
    if (event.target !== modal) return;
    onDismiss(event);
  });
}

/**
 * Show badge minting modal (after first game)
 * @param {Object} badgePreview - Badge preview data (optional)
 */
async function showBadgeMintingModal(badgePreview = null, options = null) {
    log.debug('BADGE MODALS', 'Showing badge minting modal');
  const reason = options && options.reason === 'first-game' ? 'first-game' : 'menu';
  if (reason !== 'first-game') {
    const address = (typeof GameDataState !== 'undefined' && GameDataState.walletAddress)
      || (window.walletAPIInstance && window.walletAPIInstance.isConnected && window.walletAPIInstance.isConnected()
        ? window.walletAPIInstance.getAddress()
        : null);
    const played = typeof window.walletHasRecordedGame === 'function'
      ? await window.walletHasRecordedGame(address)
      : false;
    if (!played) {
      log.debug('BADGE MODALS', 'Mint hidden until a game is recorded', { address });
      return;
    }
  }
  const headline = badgeMintHeadline(reason);
  
  // Notify flow controller
  if (typeof GameDataFlow !== 'undefined' && GameDataFlow && typeof GameDataFlow.onBadgeModalShown === 'function') {
    GameDataFlow.onBadgeModalShown();
  } else if (typeof window !== 'undefined' && typeof window.onBadgeModalShown === 'function') {
    window.onBadgeModalShown();
  }

  // Check if modal already exists
  let modal = document.getElementById('badgeMintingModal');
  if (modal) {
    const title = modal.querySelector('#badgeMintTitle');
    if (title) title.textContent = headline;
    modal.classList.add('badge-modal-visible');
    modal.classList.remove('badge-modal-hidden');
    if (window.BadgeUIService) {
      window.BadgeUIService.setModalVisible('minting', true);
    }
    return;
  }

  // Create modal
  modal = document.createElement('div');
  modal.className = 'badge-modal badge-modal-visible';
  modal.id = 'badgeMintingModal';

  // Get tier name
  const tierName = window.BadgeService ? window.BadgeService.getTierName(0) : 'Standard';
  
  // Construct badge image URL for Standard tier (tier 0) - served from frontend origin
  const badgeBase = window.GAME_CONFIG?.BADGE_IMAGE_BASE_URL || window.location?.origin || '';
  const badgeImageUrl = typeof window.constructBadgeImageUrl === 'function'
    ? window.constructBadgeImageUrl(0)
    : badgeBase ? `${badgeBase.replace(/\/api\/?$/, '')}/Badges/Standard.webp` : '';

  modal.innerHTML = `
    <div class="badge-modal-content">
      <div class="badge-modal-header">
        <h2 id="badgeMintTitle">${headline}</h2>
      </div>
      <div class="badge-modal-body">
        <div class="badge-offer">
          <div class="badge-offer-preview">
            ${badgePreview && badgePreview.imageData
              ? `<img src="data:image/webp;base64,${typeof window.arrayBufferToBase64 === 'function' ? window.arrayBufferToBase64(badgePreview.imageData) : ''}" alt="${tierName} badge" class="badge-preview-image" />`
              : `<img src="${badgeImageUrl}" alt="${tierName} badge" class="badge-preview-image" onerror="this.onerror=null; this.style.display='none'; this.nextElementSibling.style.display='block';" />
                 <div class="badge-preview-placeholder" style="display: none;">🎖️</div>`
            }
            <p class="badge-tier-name">${tierName}</p>
          </div>
          <div class="badge-offer-copy">
            <p class="badge-offer-soul">Soulbound. It stays in this wallet.</p>
            <p class="badge-next-reward">${badgeNextReward(0)}</p>
            <p class="badge-offer-quiet">Standard has no discount yet.</p>
          </div>
        </div>
      </div>
      <div class="badge-modal-actions">
        <button id="badgeMintBtn" class="badge-btn badge-btn-primary">${BADGE_MINT_BUTTON_LABEL}</button>
        <p class="badge-cost-note">Plus network gas, about $0.01.</p>
        <button type="button" id="badgeMaybeLaterBtn" class="badge-later">Maybe later</button>
      </div>
    </div>
  `;

  // Append to viewport container
  const viewportContainer = document.querySelector('.viewport-container');
  if (viewportContainer) {
    viewportContainer.appendChild(modal);
  } else {
    document.body.appendChild(modal);
  }

  // Add event listeners
  if (typeof window.handleBadgeMint === 'function') {
    document.getElementById('badgeMintBtn').addEventListener('click', window.handleBadgeMint);
  }
  if (typeof window.handleBadgeMaybeLater === 'function') {
    document.getElementById('badgeMaybeLaterBtn').addEventListener('click', window.handleBadgeMaybeLater);
    bindBadgeOverlayDismiss(modal, () => window.handleBadgeMaybeLater());
  }
  
  if (window.BadgeUIService) {
    window.BadgeUIService.setModalVisible('minting', true);
  }
}

/**
 * Show tier upgrade notification modal
 * @param {Object} upgradeData - Upgrade data {oldTier, newTier, newTierName, imageData, transactionData, onUpgradeComplete}
 */
async function showTierUpgradeModal(upgradeData) {
    log.debug('BADGE MODALS', 'Showing tier upgrade modal', upgradeData);
  
  // Notify flow controller
  if (typeof GameDataFlow !== 'undefined' && GameDataFlow && typeof GameDataFlow.onBadgeModalShown === 'function') {
    GameDataFlow.onBadgeModalShown();
  } else if (typeof window !== 'undefined' && typeof window.onBadgeModalShown === 'function') {
    window.onBadgeModalShown();
  }

  // Destructure onUpgradeComplete early so it's available in both paths
  const { onUpgradeComplete } = upgradeData || {};

  // Check if modal already exists
  let modal = document.getElementById('badgeUpgradeModal');
  if (modal) {
    // Modal exists - remove it so we can recreate with new context/content
    log.debug('BADGE MODALS', 'Removing existing modal to recreate with new context');
    modal.remove();
  }

  // Create modal
  modal = document.createElement('div');
  modal.className = 'badge-modal badge-modal-visible';
  modal.id = 'badgeUpgradeModal';

  // Destructure all properties including context
  const { oldTier, newTier, newTierName, imageData, transactionData, badgeId, sessionId, context } = upgradeData || {};
  log.debug('BADGE MODALS', 'Modal context:', context, 'upgradeData:', upgradeData);
  const oldTierName = window.BadgeService ? window.BadgeService.getTierName(oldTier) : 'Unknown';
  const discounts =
    upgradeData && upgradeData.discounts && typeof upgradeData.discounts === 'object'
      ? upgradeData.discounts
      : { store: 0, gameplay: 0 };
  // Need transaction if we have badgeId, newTier, and sessionId (new flow) or transactionData (old flow)
  const needsTransaction = !!(badgeId && newTier !== undefined && sessionId) || !!transactionData;
  
  // Different messages based on context
  const isStoreContext = context === 'store';
  const offer = badgeOfferPercents(newTier, discounts);
  const rewardLine = badgeRewardLine(offer.store, offer.gameplay);
  const headerTitle = isStoreContext ? 'Upgrade your badge' : `Your badge can reach ${newTierName}.`;
  const laterLabel = isStoreContext ? 'Continue to store' : 'Maybe later';
  const previewMarkup = (() => {
    if (imageData) {
      return `<img src="data:image/webp;base64,${typeof window.arrayBufferToBase64 === 'function' ? window.arrayBufferToBase64(imageData) : ''}" alt="${newTierName} badge" class="badge-preview-image" />`;
    }
    const badgeBase = window.GAME_CONFIG?.BADGE_IMAGE_BASE_URL || window.location?.origin || '';
    const baseUrl = badgeBase.replace(/\/api\/?$/, '');
    const imageUrl = typeof window.constructBadgeImageUrl === 'function'
      ? window.constructBadgeImageUrl(newTier)
      : baseUrl ? `${baseUrl}/Badges/${newTierName}.webp` : '';
    const fallbackUrl = typeof window.constructBadgeImageUrl === 'function'
      ? window.constructBadgeImageUrl(0)
      : baseUrl ? `${baseUrl}/Badges/Standard.webp` : '';
    return `<img src="${imageUrl}" alt="${newTierName} badge" class="badge-preview-image" onerror="this.onerror=null; this.src='${fallbackUrl}';" />`;
  })();

  modal.innerHTML = `
    <div class="badge-modal-content">
      <div class="badge-modal-header">
        <h2>${headerTitle}</h2>
      </div>
      <div class="badge-modal-body">
        <div class="badge-offer">
          <div class="badge-offer-preview">
            ${previewMarkup}
            <p class="badge-tier-name">${newTierName}</p>
          </div>
          <div class="badge-offer-copy">
            <p class="badge-offer-soul">${oldTierName} to ${newTierName}.</p>
            ${rewardLine
              ? `<p class="badge-next-reward">${rewardLine}.</p>`
              : `<p class="badge-offer-quiet">No discount at this tier yet.</p>`}
          </div>
        </div>
      </div>
      <div class="badge-modal-actions">
        ${needsTransaction ? `
          <button id="badgeUpgradeBtn" class="badge-btn badge-btn-primary">${BADGE_UPGRADE_BUTTON_LABEL}</button>
          <p class="badge-cost-note">Plus network gas, about $0.01.</p>
          <button type="button" id="badgeUpgradeLaterBtn" class="badge-later">${laterLabel}</button>
        ` : `
          <button type="button" id="badgeUpgradeCloseBtn" class="badge-later">Close</button>
        `}
      </div>
    </div>
  `;

  // Append to viewport container
  const viewportContainer = document.querySelector('.viewport-container');
  if (viewportContainer) {
    viewportContainer.appendChild(modal);
  } else {
    document.body.appendChild(modal);
  }

  const declineUpgrade = (event) => {
    if (event) {
      event.stopPropagation();
      event.preventDefault();
    }
    if (typeof GameDataState !== 'undefined' && GameDataState.setSkipUpgradeCheck) {
      GameDataState.setSkipUpgradeCheck(true);
    }
    hideBadgeModal('badgeUpgradeModal');
    setTimeout(() => {
      if (onUpgradeComplete && typeof onUpgradeComplete === 'function') {
        onUpgradeComplete(false);
      }
    }, 100);
  };

  if (needsTransaction) {
    document.getElementById('badgeUpgradeBtn').addEventListener('click', () => {
      if (badgeId && newTier !== undefined && sessionId) {
        if (typeof window.handleBadgeUpgrade === 'function') {
          window.handleBadgeUpgrade({ badgeId, newTier, sessionId }, onUpgradeComplete);
        }
      } else if (transactionData) {
        if (typeof window.handleBadgeUpgrade === 'function') {
          window.handleBadgeUpgrade(transactionData, onUpgradeComplete);
        }
      } else {
        log.error('❌ [BADGE MODALS] Missing upgrade data:', { badgeId, newTier, sessionId, transactionData });
        if (typeof window.showUpgradeError === 'function') {
          window.showUpgradeError('Missing upgrade data. Please try again.');
        }
      }
    });
    document.getElementById('badgeUpgradeLaterBtn').addEventListener('click', declineUpgrade);
    bindBadgeOverlayDismiss(modal, declineUpgrade);
  } else {
    document.getElementById('badgeUpgradeCloseBtn').addEventListener('click', declineUpgrade);
    bindBadgeOverlayDismiss(modal, declineUpgrade);
  }
  
  if (window.BadgeUIService) {
    window.BadgeUIService.setModalVisible('upgrade', true);
  }
}

/**
 * Hide badge modal
 * @param {string} modalId - Modal ID to hide
 */
function hideBadgeModal(modalId) {
  const modal = document.getElementById(modalId);
  if (modal) {
    modal.classList.remove('badge-modal-visible');
    modal.classList.add('badge-modal-hidden');
    
    // Update service state
    if (window.BadgeUIService) {
      if (modalId === 'badgeMintingModal') {
        window.BadgeUIService.setModalVisible('minting', false);
      } else if (modalId === 'badgeUpgradeModal') {
        window.BadgeUIService.setModalVisible('upgrade', false);
      }
    }
    
    // Notify flow controller (support both legacy `GameDataFlow` and refactored globals)
    if (typeof GameDataFlow !== 'undefined' && GameDataFlow && typeof GameDataFlow.onBadgeModalHidden === 'function') {
      GameDataFlow.onBadgeModalHidden();
    } else if (typeof window !== 'undefined' && typeof window.onBadgeModalHidden === 'function') {
      window.onBadgeModalHidden();
    }
    
    // Track minting modal closure - mark data as loaded so game can proceed
    if (modalId === 'badgeMintingModal') {
      if (typeof GameDataState !== 'undefined') {
        // Mark data as loaded so game can proceed
        if (!GameDataState.dataLoaded) {
          GameDataState.markDataLoaded();
          log.debug('✅ [BADGE MODALS] Minting modal closed - data marked as loaded');
        }
      }
    }
    
    // GameDataFlow may load after modals (lazy-loader ordering / wallet bundle timing).
    // Not having it here should never block gameplay.
  }
}

// Expose globally
if (typeof window !== 'undefined') {
  window.showBadgeMintingModal = showBadgeMintingModal;
  window.showTierUpgradeModal = showTierUpgradeModal;
  window.hideBadgeModal = hideBadgeModal;
  
  // Also expose via BadgeUI for backward compatibility
  if (!window.BadgeUI) {
    window.BadgeUI = {};
  }
  window.BadgeUI.showBadgeMintingModal = showBadgeMintingModal;
  window.BadgeUI.showTierUpgradeModal = showTierUpgradeModal;
  window.BadgeUI.hideBadgeModal = hideBadgeModal;
}

