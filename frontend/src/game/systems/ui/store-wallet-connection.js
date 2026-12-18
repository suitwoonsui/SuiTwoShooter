// ==========================================
// STORE WALLET CONNECTION - Wallet Connection Modal
// ==========================================
// Handles wallet connection modal for the store

console.log('✅ [STORE WALLET CONNECTION] Store wallet connection module loaded');

var _storeWalletConnectCloseTimer = null;
var _storeGateWatchTimer = null;
var _storeGateOpening = false;

function _readStoreWalletAddress() {
  if (typeof readConnectedWalletAddress === 'function') return readConnectedWalletAddress();
  try {
    const api = window.walletAPIInstance;
    if (api && typeof api.isConnected === 'function' && api.isConnected()) {
      return typeof api.getAddress === 'function' ? api.getAddress() : null;
    }
  } catch (_) {}
  return null;
}

function _watchStoreGateForWallet() {
  if (_storeGateWatchTimer) clearInterval(_storeGateWatchTimer);
  _storeGateWatchTimer = setInterval(() => {
    const store = document.getElementById('storeModal');
    const gated = store
      && store.classList.contains('store-modal--needs-wallet')
      && store.classList.contains('store-modal-visible');
    if (!gated) {
      clearInterval(_storeGateWatchTimer);
      _storeGateWatchTimer = null;
      return;
    }
    if (_readStoreWalletAddress()) {
      clearInterval(_storeGateWatchTimer);
      _storeGateWatchTimer = null;
      void handleStoreWalletConnect();
    }
  }, 200);
}

function _hideMenuUnderStoreWalletGate() {
  if (typeof MenuService !== 'undefined' && MenuService.hide) {
    MenuService.hide();
    return;
  }
  const mainMenu = document.getElementById('mainMenuOverlay');
  if (mainMenu) {
    mainMenu.classList.add('main-menu-overlay-hidden');
    mainMenu.classList.remove('main-menu-overlay-visible');
  }
}

/**
 * Show wallet connection modal for store
 */
function showStoreWalletConnectModal() {
  const viewportContainer = document.querySelector('.viewport-container');
  if (!viewportContainer) {
    console.error('❌ [STORE WALLET CONNECTION] Viewport container not found!');
    return;
  }

  _hideMenuUnderStoreWalletGate();
  if (_storeWalletConnectCloseTimer) {
    clearTimeout(_storeWalletConnectCloseTimer);
    _storeWalletConnectCloseTimer = null;
  }
  
  // Check if modal already exists
  let modal = document.getElementById('storeWalletConnectModal');
  if (modal) {
    modal.classList.add('store-wallet-connect-modal-visible');
    modal.classList.remove('store-wallet-connect-modal-hidden');
    _watchStoreGateForWallet();
    return;
  }
  
  // Create modal
  modal = document.createElement('div');
  modal.id = 'storeWalletConnectModal';
  modal.className = 'store-wallet-connect-modal store-wallet-connect-modal-visible';
  
  modal.innerHTML = `
    <div class="store-wallet-connect-content">
      <div class="store-wallet-connect-header">
        <h2>🔗 Connect Wallet</h2>
      </div>
      <div class="store-wallet-connect-body">
        <p>Please connect your wallet to access the store.</p>
        <p class="store-wallet-connect-hint">You need a connected wallet to purchase items and view your inventory.</p>
      </div>
      <div class="store-wallet-connect-actions">
        ${typeof window.renderWalletConnectionSection === 'function'
          ? window.renderWalletConnectionSection({ onConnect: 'handleStoreWalletConnect(event)' })
          : ''}
        <button class="menu-btn" onclick="cancelStoreWalletConnect()">
          <span class="btn-icon">✕</span> Cancel
        </button>
      </div>
    </div>
  `;
  
  viewportContainer.appendChild(modal);
  
  // Add backdrop click handler
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      cancelStoreWalletConnect();
    }
  });
  _watchStoreGateForWallet();
}

/**
 * Leave the connect prompt as soon as a wallet address exists and open the store.
 * Profile loading can keep running behind that. The prompt no longer covers it.
 * @param {Event} [event]
 */
async function _openStoreFromWalletGate(ctx) {
  closeStoreWalletConnectModal();
  const landing = typeof StoreService !== 'undefined' && StoreService._state
    ? StoreService._state.landing
    : null;
  if (typeof MenuPanelLoading !== 'undefined' && MenuPanelLoading.show) {
    MenuPanelLoading.show(landing === 'inventory' ? 'Opening your inventory.' : 'Opening the store.');
  }
  if (typeof showStore === 'function') {
    await showStore(ctx, false, landing);
  }
}

async function handleStoreWalletConnect(event) {
  if (event && typeof event.stopPropagation === 'function') {
    event.stopPropagation();
    if (typeof event.preventDefault === 'function') event.preventDefault();
  }
  if (_storeGateOpening) return;
  _storeGateOpening = true;
  console.log('🔗 [STORE WALLET CONNECTION] Handling wallet connection...');

  const ctx =
    typeof StoreService !== 'undefined' && StoreService._state && StoreService._state.context
      ? StoreService._state.context
      : 'main-menu';

  try {
    if (_readStoreWalletAddress()) {
      await _openStoreFromWalletGate(ctx);
      return;
    }

    let connectResult = null;
    const connectPromise = (async () => {
      if (typeof WalletService !== 'undefined' && WalletService.connect) {
        connectResult = await WalletService.connect();
      } else if (typeof handleConnectWallet === 'function') {
        await handleConnectWallet();
        connectResult = { success: !!_readStoreWalletAddress(), error: null };
      } else {
        connectResult = { success: false, error: 'Wallet connection not available' };
      }
      return connectResult;
    })();

    const started = Date.now();
    while (Date.now() - started < 35000) {
      if (_readStoreWalletAddress()) {
        await _openStoreFromWalletGate(ctx);
        return;
      }
      if (connectResult) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const result = connectResult || await connectPromise;
    if (result && result.success) {
      await _openStoreFromWalletGate(ctx);
      return;
    }
    if (result && result.error && result.error !== 'Connection already in progress' && result.error !== 'User cancelled wallet connection') {
      if (typeof showToast === 'function') showToast(result.error, 'error');
      else alert(result.error);
    }
  } catch (error) {
    console.error('❌ [STORE WALLET CONNECTION] Wallet connection failed:', error);
    const errorMsg = error.message || 'Failed to connect wallet';
    if (typeof showToast === 'function') showToast(errorMsg, 'error');
    else alert(errorMsg);
  } finally {
    _storeGateOpening = false;
  }
}

/**
 * Cancel wallet connection — close modal and return to prior UI (main menu when opened from menu).
 * MenuService.showPanel('store') hides the main menu before showStore(); without this, Cancel left a blank screen.
 */
function cancelStoreWalletConnect() {
  closeStoreWalletConnectModal();
  if (typeof MenuPanelLoading !== 'undefined' && MenuPanelLoading.hide) {
    MenuPanelLoading.hide();
  }
  const ctx =
    typeof StoreService !== 'undefined' && StoreService._state && StoreService._state.context
      ? StoreService._state.context
      : 'main-menu';
  if (ctx === 'credits-only') {
    return;
  }
  if (typeof window.isPrepLoadoutStoreContext === 'function' && window.isPrepLoadoutStoreContext(ctx)) {
    if (ctx === 'tournament-entry') {
      if (typeof cancelTournamentEntryStore === 'function') {
        cancelTournamentEntryStore();
      } else if (typeof hideStore === 'function') {
        hideStore({ returnToTournaments: true });
      }
    } else {
      if (typeof MenuService !== 'undefined' && MenuService.show) {
        void MenuService.show({ fromMenuPanel: true });
      } else {
        const mainMenu = document.getElementById('mainMenuOverlay');
        if (mainMenu) {
          mainMenu.classList.add('main-menu-overlay-visible');
          mainMenu.classList.remove('main-menu-overlay-hidden');
        }
      }
    }
    return;
  }
  if (typeof MenuService !== 'undefined' && MenuService.show) {
    void MenuService.show({ fromMenuPanel: true });
  } else {
    const mainMenu = document.getElementById('mainMenuOverlay');
    if (mainMenu) {
      mainMenu.classList.add('main-menu-overlay-visible');
      mainMenu.classList.remove('main-menu-overlay-hidden');
    }
  }
}

/**
 * Close wallet connection modal
 */
function closeStoreWalletConnectModal() {
  const modal = document.getElementById('storeWalletConnectModal');
  if (modal) {
    modal.classList.remove('store-wallet-connect-modal-visible');
    modal.classList.add('store-wallet-connect-modal-hidden');
    if (_storeWalletConnectCloseTimer) clearTimeout(_storeWalletConnectCloseTimer);
    // Remove from DOM after animation
    _storeWalletConnectCloseTimer = setTimeout(() => {
      _storeWalletConnectCloseTimer = null;
      if (modal.classList.contains('store-wallet-connect-modal-visible')) return;
      modal.remove();
    }, 300);
  }
}

// Expose globally
if (typeof window !== 'undefined') {
  window.showStoreWalletConnectModal = showStoreWalletConnectModal;
  window.watchStoreWalletGate = _watchStoreGateForWallet;
  window.handleStoreWalletConnect = handleStoreWalletConnect;
  window.cancelStoreWalletConnect = cancelStoreWalletConnect;
  window.closeStoreWalletConnectModal = closeStoreWalletConnectModal;
}

