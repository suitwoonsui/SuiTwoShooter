// ==========================================
// GAME DATA FLOW BADGE - Badge Handling and Display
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

function badgePlateElements() {
  return ['menuBadgeDisplay', 'storeBadgePlate']
    .map((id) => document.getElementById(id))
    .filter(Boolean);
}

function clearBadgePlates() {
  badgePlateElements().forEach((el) => {
    el.style.display = 'none';
    el.innerHTML = '';
    if (el.id === 'storeBadgePlate') el.hidden = true;
  });
}

function bindBadgePlateActions(root) {
  const offer = root.querySelector('.menu-badge-mint-offer');
  if (!offer || typeof window.showBadgeMintingModal !== 'function') return;
  const openMint = () => {
    void window.showBadgeMintingModal();
  };
  offer.addEventListener('click', openMint);
  offer.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      openMint();
    }
  });
}

/**
 * Handle pending badge upgrade (modal). Runs only when {@link flowOptions.checkBadgeUpgrade} is true
 * (wallet login or return to main menu after a game). Does not run on routine menu refreshes.
 * @param {string} walletAddress - Wallet address
 * @param {Object} badgeData - Current badge data
 * @param {{ checkBadgeUpgrade?: boolean }} [flowOptions]
 * @returns {Promise<boolean>} - True if upgrade modal was shown
 */
async function handlePendingUpgrade(walletAddress, badgeData, flowOptions = {}) {
  if (!flowOptions.checkBadgeUpgrade) {
    return false;
  }

  const finishUpgradeStep = () => {
    if (typeof LoadingManager !== 'undefined' && typeof LoadingManager.completeStep === 'function') {
      LoadingManager.completeStep('upgrade');
    }
  };
  const markUpgradeActive = () => {
    if (typeof LoadingManager !== 'undefined' && typeof LoadingManager.activateSteps === 'function') {
      LoadingManager.activateSteps(['upgrade']);
    }
  };

  try {
    // Skip upgrade check if flag is set (user just dismissed upgrade)
    if (GameDataState.shouldSkipUpgradeCheck()) {
      log.debug('FLOW BADGE', 'Skipping upgrade check - user dismissed upgrade');
      GameDataState.setSkipUpgradeCheck(false);
      return false;
    }

    let upgradeCheck = null;
    const embedded = badgeData && badgeData.pendingUpgrade;
    if (embedded && typeof embedded === 'object' && typeof embedded.success === 'boolean') {
      markUpgradeActive();
      upgradeCheck = embedded;
    } else if (badgeData && badgeData.hasBadge && window.BadgeService?.checkPendingUpgrade) {
      // No badge → no tier upgrade to check. Otherwise check as soon as the badge payload is in hand.
      markUpgradeActive();
      upgradeCheck = await window.BadgeService.checkPendingUpgrade(walletAddress);
    } else {
      return false;
    }

    if (upgradeCheck.success && upgradeCheck.hasPendingUpgrade && upgradeCheck.badgeId) {
      log.debug('FLOW BADGE', 'Pending badge upgrade detected');

      const oldTier = badgeData.badge.tier;
      const newTier = upgradeCheck.newTier || oldTier + 1;
      const newTierName = window.BadgeService.getTierName(newTier);
      const sessionId = `upgrade_${walletAddress}_${Date.now()}`;
      const presentation = {
        defer: true,
        oldTier,
        newTier,
        newTierName,
        badgeId: upgradeCheck.badgeId,
        sessionId,
        upgradeCheck,
      };

      if (typeof GameDataState !== 'undefined' && GameDataState.walletAddress === walletAddress) {
        GameDataState.setBadge({ ...badgeData, pendingUpgrade: upgradeCheck });
      }

      if (flowOptions.deferModal) {
        return presentation;
      }

      LoadingManager.hide();
      if (window.BadgeUI?.showTierUpgradeModal) {
        window.BadgeUI.showTierUpgradeModal({
          oldTier,
          newTier,
          newTierName,
          badgeId: upgradeCheck.badgeId,
          sessionId,
        });
        return true;
      }
    }
  } catch (error) {
    log.error('FLOW BADGE', 'Error checking pending upgrade', error);
  } finally {
    finishUpgradeStep();
  }

  return false;
}

/**
 * Handle case when player has no badge.
 * The plate is the later way to mint. The sign-in flow decides whether to open the modal.
 * @param {string} walletAddress - Wallet address
 * @returns {Promise<{ autoShowMintModal: boolean }>}
 */
async function handleNoBadge(walletAddress) {
  GameDataState.markDataLoaded();

  const played = typeof window.walletHasRecordedGame === 'function'
    ? await window.walletHasRecordedGame(walletAddress)
    : false;
  const canMint = played && typeof window.showBadgeMintingModal === 'function';

  const plates = badgePlateElements();
  if (!plates.length) {
    GameDataState.setBadge(null);
    GameDataState.setBadgeDisplayVisible(false);
    if (walletAddress) GameDataState.lastLoadedAddress = walletAddress;
    return { autoShowMintModal: Boolean(canMint) };
  }

  if (canMint) {
    const mintHTML = `
      <div class="menu-badge-info menu-badge-mint-offer badge-clickable" role="button" tabindex="0" title="Mint your Standard badge">
        <h3>🎖️ Mint badge</h3>
        <div class="menu-badge-details">
          <p class="menu-badge-mint-hint">Click to mint your soulbound badge</p>
        </div>
      </div>
    `;
    plates.forEach((plate) => {
      plate.innerHTML = mintHTML;
      plate.hidden = false;
      plate.style.display = 'block';
      bindBadgePlateActions(plate);
    });
    void plates[0].offsetHeight;
    GameDataState.setBadge(null);
    GameDataState.setBadgeDisplayVisible(true);
    if (walletAddress) {
      GameDataState.lastLoadedAddress = walletAddress;
    }
    return { autoShowMintModal: true };
  }

  clearBadgePlates();
  GameDataState.setBadge(null);
  GameDataState.setBadgeDisplayVisible(false);

  if (walletAddress) {
    GameDataState.lastLoadedAddress = walletAddress;
  }
  return { autoShowMintModal: false };
}

/**
 * Display badge in UI
 * @param {Object} badgeData - Badge data from BadgeService
 * @param {{ forceRefreshStats?: boolean }} [options] - Passed through to badge renderers (reserved).
 */
async function displayBadge(badgeData, options = {}) {
  const plates = badgePlateElements();
  if (!plates.length) {
    log.warn('FLOW BADGE', 'Badge display container not found');
    return;
  }

  console.log('🧩 [FLOW BADGE] Rendering badge into badge plates', {
    hasBadge: Boolean(badgeData && badgeData.hasBadge),
    success: Boolean(badgeData && badgeData.success),
    badgeIdPrefix: badgeData && badgeData.badge && badgeData.badge.badgeId ? String(badgeData.badge.badgeId).slice(0, 12) + '…' : null,
    tier: badgeData && badgeData.badge && typeof badgeData.badge.tier === 'number' ? badgeData.badge.tier : null,
    plates: plates.map((plate) => plate.id),
  });
  
  const walletAddress = GameDataState.walletAddress || (window.walletAPIInstance?.isConnected() ? window.walletAPIInstance.getAddress() : null);
  
  // Use BadgeUI.displayBadgeInUI if available, but never let a render failure hide the badge entirely.
  try {
    for (const plate of plates) {
      if (window.BadgeUI?.displayBadgeInUI) {
        await window.BadgeUI.displayBadgeInUI(plate, badgeData, walletAddress, options);
      } else {
        await createBadgeDisplay(plate, badgeData, options);
      }
      plate.hidden = false;
      plate.style.display = 'block';
    }
  } catch (e) {
    // Always surface this, even if FrontendLogger is filtering categories.
    console.error('❌ [FLOW BADGE] displayBadge failed; falling back to createBadgeDisplay', e);
    try {
      for (const plate of plates) {
        await createBadgeDisplay(plate, badgeData, options);
        plate.hidden = false;
        plate.style.display = 'block';
      }
    } catch (e2) {
      console.error('❌ [FLOW BADGE] createBadgeDisplay fallback also failed', e2);
      return;
    }
  }

  void plates[0].offsetHeight;

  console.log('✅ [FLOW BADGE] Badge rendered', {
    plates: plates.map((plate) => plate.id),
  });
  
  GameDataState.setBadgeDisplayVisible(true);
  log.debug('FLOW BADGE', 'Badge displayed');
}

/**
 * Create badge display HTML (fallback)
 * @param {HTMLElement} badgeDisplay - Badge display container
 * @param {Object} badgeData - Badge data
 * @param {{ forceRefreshStats?: boolean }} [options] - Reserved for API compatibility with displayBadge.
 */
async function createBadgeDisplay(badgeDisplay, badgeData, options = {}) {
  void options;
  const { badge } = badgeData;
  const tierName = window.BadgeService.getTierName(badge.tier);
  const discounts = badge && badge.discounts && typeof badge.discounts === 'object' ? badge.discounts : { store: 0, gameplay: 0 };
  
  // Get image source
  let imageSrc = null;
  if (badge.imageUrl && (badge.imageUrl.startsWith('http://') || badge.imageUrl.startsWith('https://'))) {
    imageSrc = badge.imageUrl;
  } else {
    const tierNames = ['Standard', 'Common', 'Uncommon', 'Rare', 'Epic', 'Legendary'];
    const tierNameForUrl = tierNames[badge.tier] || 'Standard';
    // Badge images are served from the frontend origin (same app)
    const badgeBase = window.GAME_CONFIG?.BADGE_IMAGE_BASE_URL || (typeof window !== 'undefined' && window.location?.origin) || '';
    const baseUrl = badgeBase.replace(/\/api\/?$/, '');
    imageSrc = baseUrl ? `${baseUrl}/Badges/${tierNameForUrl}.webp` : null;
  }
  
  const fallbackUrl = imageSrc;

  const walletAddress = GameDataState.walletAddress || (window.walletAPIInstance?.isConnected() ? window.walletAPIInstance.getAddress() : null);
  const emb = badgeData.pendingUpgrade;
  const hasEmbeddedPending = emb && typeof emb === 'object' && typeof emb.success === 'boolean';

  let hasPendingUpgrade = false;
  let upgradeData = null;
  if (hasEmbeddedPending && emb.success && emb.hasPendingUpgrade && emb.badgeId && walletAddress) {
    hasPendingUpgrade = true;
    const oldTier = badge.tier;
    const newTier = emb.newTier != null ? emb.newTier : oldTier + 1;
    const newTierName = window.BadgeService.getTierName(newTier);
    upgradeData = {
      oldTier,
      newTier,
      newTierName,
      badgeId: emb.badgeId,
      sessionId: `upgrade_${walletAddress}_${Date.now()}`,
    };
  }

  const badgeHTML = `
    <div class="menu-badge-info ${hasPendingUpgrade ? 'badge-has-upgrade badge-clickable' : ''}" ${hasPendingUpgrade ? `title="Click to upgrade your badge to ${upgradeData.newTierName}"` : ''}>
      <h3>🎖️ Your ${tierName} Badge</h3>
      ${(() => {
        if (!imageSrc) {
          return '<div class="menu-badge-image-wrapper"><div class="menu-badge-placeholder">🎖️</div></div>';
        }
        const imgTag = `<img src="${imageSrc}" alt="Badge" class="menu-badge-image" onerror="this.onerror=null; this.src='${fallbackUrl}';" />`;
        return typeof window.wrapBadgeImageWithUpgrade === 'function'
          ? window.wrapBadgeImageWithUpgrade(imgTag, hasPendingUpgrade, 'menu-badge-image-wrapper', 'menu-badge-image')
          : `<div class="menu-badge-image-wrapper">${imgTag}</div>`;
      })()}
      <div class="menu-badge-details">
        ${discounts.store > 0 ? `<p>Store: ${discounts.store}% off</p>` : ''}
        ${discounts.gameplay > 0 ? `<p>Gameplay: ${discounts.gameplay}% off</p>` : ''}
      </div>
    </div>
  `;
  
  badgeDisplay.innerHTML = badgeHTML;
  badgeDisplay.style.display = 'block';
  void badgeDisplay.offsetHeight; // Force reflow

  if (hasPendingUpgrade && upgradeData) {
    const badgeContainer = badgeDisplay.querySelector('.menu-badge-info');
    if (badgeContainer) {
      badgeContainer.style.cursor = 'pointer';
      badgeContainer.addEventListener('click', async () => {
        log.debug('FLOW BADGE', 'Badge display clicked for upgrade', upgradeData);
        if (window.BadgeUI && window.BadgeUI.showTierUpgradeModal) {
          window.BadgeUI.showTierUpgradeModal({
            oldTier: upgradeData.oldTier,
            newTier: upgradeData.newTier,
            newTierName: upgradeData.newTierName,
            badgeId: upgradeData.badgeId,
            sessionId: upgradeData.sessionId,
            onUpgradeComplete: async (upgraded) => {
              if (upgraded) {
                await new Promise(resolve => setTimeout(resolve, 500));
              }
              if (walletAddress && typeof window.loadMenuBadgeDisplay === 'function') {
                await window.loadMenuBadgeDisplay(walletAddress);
              } else if (walletAddress && typeof GameDataFlow !== 'undefined' && GameDataFlow.load) {
                await GameDataFlow.load(walletAddress, { skipBalance: true });
              }
            },
          });
        }
      });
    }
  }
}

/**
 * Show badge display (if already loaded)
 */
function showBadgeDisplay() {
  let any = false;
  badgePlateElements().forEach((plate) => {
    if (plate.innerHTML.trim() !== '') {
      plate.hidden = false;
      plate.style.display = 'block';
      any = true;
    }
  });
  if (any) GameDataState.setBadgeDisplayVisible(true);
}

async function repaintBadgePlates() {
  const data = typeof GameDataState !== 'undefined' ? GameDataState.badge : null;
  if (data && data.hasBadge) {
    await displayBadge(data);
    return;
  }
  const menu = document.getElementById('menuBadgeDisplay');
  const store = document.getElementById('storeBadgePlate');
  if (!store) return;
  const visible = menu && menu.style.display !== 'none' && menu.innerHTML.trim();
  if (!visible) {
    store.hidden = true;
    store.style.display = 'none';
    store.innerHTML = '';
    return;
  }
  store.innerHTML = menu.innerHTML;
  store.hidden = false;
  store.style.display = 'block';
  bindBadgePlateActions(store);
}

// Expose globally
if (typeof window !== 'undefined') {
  window.handlePendingUpgrade = handlePendingUpgrade;
  window.handleNoBadge = handleNoBadge;
  window.displayBadge = displayBadge;
  window.createBadgeDisplay = createBadgeDisplay;
  window.showBadgeDisplay = showBadgeDisplay;
  window.clearBadgePlates = clearBadgePlates;
  window.repaintBadgePlates = repaintBadgePlates;
}

