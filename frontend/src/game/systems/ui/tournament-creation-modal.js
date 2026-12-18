// ==========================================
// TOURNAMENT CREATION MODAL
// Multi-step wizard for creating tournaments
// ==========================================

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

  log.info('TOURNAMENT CREATION', 'Tournament creation modal module loaded');

  // Expose loadAndRenderDefaultRewardsPreview to window for inline script access
  if (typeof window !== 'undefined') {
    window.loadAndRenderDefaultRewardsPreview = loadAndRenderDefaultRewardsPreview;
  }

// Tournament categories
// Use var to allow redeclaration when multiple scripts are loaded in the same global scope
// Check if already defined (e.g., by tournament-modal.js)
var TOURNAMENT_CATEGORIES = window.TOURNAMENT_CATEGORIES || {
  totalCoins: { name: 'Total Coins', icon: '🪙', description: 'Most coins collected' },
  longestStreak: { name: 'Longest Streak', icon: '🔥', description: 'Longest coin streak' },
  highestScore: { name: 'Highest Score', icon: '⭐', description: 'Highest game score' },
  longestDistance: { name: 'Longest Distance', icon: '📏', description: 'Farthest distance traveled' },
  mostBosses: { name: 'Most Bosses', icon: '👹', description: 'Most bosses defeated' },
  mostEnemies: { name: 'Most Enemies', icon: '💀', description: 'Most enemies defeated' },
};
// Expose to window for sharing between modules
if (typeof window !== 'undefined') {
  window.TOURNAMENT_CATEGORIES = TOURNAMENT_CATEGORIES;
}

// Available items for rewards
const AVAILABLE_ITEMS = [
  { id: 'random', name: 'Random L1 Item', levels: [1], special: false }, // Resolved at distribution time
  { id: 'orb_level', name: 'Orb Level', levels: [1, 2, 3] },
  { id: 'force_field', name: 'Force Field', levels: [1, 2, 3] },
  { id: 'extra_lives', name: 'Extra Lives', levels: [1, 2, 3] },
  { id: 'slow_time', name: 'Slow Time', levels: [1, 2, 3] },
  { id: 'coin_tractor_beam', name: 'Coin Tractor Beam', levels: [1, 2, 3] },
  { id: 'destroy_all', name: 'Destroy All Enemies', levels: [], special: true },
  { id: 'boss_kill_shot', name: 'Boss Kill Shot', levels: [], special: true },
];

// Wizard state
let wizardState = {
  currentStep: 1,
  totalSteps: 4,
  tournamentData: {
    name: '',
    category: null,
    startTime: null,
    endTime: null,
    entryFeeTickets: 1,
    rewardConfig: null, // null = default, or TournamentRewardConfig object
    startingAnteUSDCents: 0,
    startingAnteToken: 'SUI', // User-selected token for ante input/quote display
    paymentToken: 'SUI',
  },
  rewardCost: null,
  badgeDiscount: 0,
  randomItemLevel: 1, // Default level for randomized items (1, 2, or 3)
  loading: false,
  error: null,
  /** Preloaded when modal opens so Rewards step shows immediately */
  defaultRewardConfigForDisplay: null,
  /** Token prices for ante/payment conversion (sui, mews, usdc in USD) */
  prices: null,
  decimals: null,
  /** Ante input mode: 'usd' = enter dollars, 'token' = enter token amount */
  anteInputMode: 'usd',
};

/** Bumped when the wizard opens or closes so a slow badge read cannot update a newer session. */
let tournamentCreationSession = 0;
/** In-flight badge read for the open wizard. Later steps wait on this only if it has not finished. */
let badgeDiscountLoad = Promise.resolve();

/** Last time we showed the "connect wallet" alert (ms). Used to show only one reminder even if button fires multiple times. */
var _lastConnectWalletAlertAt = 0;
var _CONNECT_WALLET_ALERT_THROTTLE_MS = 2000;

/**
 * Show tournament creation modal
 */
async function showTournamentCreation() {
  log.info('TOURNAMENT CREATION', 'showTournamentCreation() called');
  
  // Check wallet connection — single reminder only (throttled so one alert even on double/triple click)
  const walletAddress = getWalletAddress();
  if (!walletAddress) {
    const now = typeof Date.now === 'function' ? Date.now() : 0;
    if (now - _lastConnectWalletAlertAt >= _CONNECT_WALLET_ALERT_THROTTLE_MS) {
      _lastConnectWalletAlertAt = now;
      alert('Please connect your wallet to create a tournament.');
    }
    return;
  }

  const session = ++tournamentCreationSession;

  // Reset wizard state
  wizardState = {
    currentStep: 1,
    totalSteps: 4,
    tournamentData: {
      name: '',
      category: null,
      startTime: null,
      endTime: null,
      entryFeeTickets: 1,
      rewardConfig: null,
      startingAnteUSDCents: 0,
      startingAnteToken: 'SUI',
      paymentToken: 'SUI',
    },
    rewardCost: null,
    badgeDiscount: 0,
    randomItemLevel: 1, // Default level for randomized items
    loading: false,
    error: null,
    defaultRewardConfigForDisplay: null,
    prices: null,
    decimals: null,
    anteInputMode: 'usd',
  };

  // Create modal first. Badge and reward lookups stay in the background so the click is visible immediately.
  const viewportContainer = document.querySelector('.viewport-container');
  if (!viewportContainer) {
    console.error('❌ [TOURNAMENT CREATION] Viewport container not found!');
    return;
  }

  // Remove existing modal if present
  const existingModal = document.getElementById('tournamentCreationModal');
  if (existingModal) {
    existingModal.remove();
  }

  const modal = document.createElement('div');
  modal.className = 'tournament-creation-modal tournament-creation-modal-visible';
  modal.setAttribute('id', 'tournamentCreationModal');

  modal.innerHTML = createModalHTML();
  viewportContainer.appendChild(modal);

  // Render initial step
  renderStep(1);

  // Attach event listeners
  attachEventListeners();

  badgeDiscountLoad = loadBadgeDiscount(walletAddress, session);
  getDefaultRewardConfigForDisplay().then((config) => {
    if (session !== tournamentCreationSession) return;
    wizardState.defaultRewardConfigForDisplay = config;
    log.info('TOURNAMENT CREATION', 'Default rewards preloaded');
  }).catch((err) => {
    log.warn('TOURNAMENT CREATION', 'Default rewards preload failed (will load on Rewards step)', err);
  });
}

// Expose to window immediately after function declaration to prevent race conditions
if (typeof window !== 'undefined') {
  window.showTournamentCreation = showTournamentCreation;
}

/**
 * Create modal HTML structure
 */
function createModalHTML() {
  return `
    <div class="tournament-creation-content">
      ${window.roomHeaderHtml({
        className: 'tournament-creation-header',
        gold: true,
        title: 'Create Tournament',
        back: { id: 'tournamentCreationLeaveBtn', label: 'Back to Tournaments', onclick: 'closeTournamentCreation()' }
      })}

      <!-- Progress Bar -->
      <div class="tournament-creation-progress">
        ${Array.from({ length: wizardState.totalSteps }, (_, i) => `
          <div class="progress-step ${i + 1 === wizardState.currentStep ? 'active' : ''} ${i + 1 < wizardState.currentStep ? 'completed is-clickable' : ''}" ${i + 1 < wizardState.currentStep ? `onclick="tournamentCreationGoToStep(${i + 1})" role="button" tabindex="0"` : ''}>
            <div class="progress-step-number">${i + 1}</div>
            <div class="progress-step-label">${getStepLabel(i + 1)}</div>
          </div>
        `).join('')}
      </div>

      <!-- Step Content -->
      <div class="tournament-creation-step-content" id="tournamentCreationStepContent">
        <!-- Step content will be rendered here -->
      </div>

      <!-- Error Message -->
      <div class="tournament-creation-error" id="tournamentCreationError" style="display: none;"></div>

      <!-- Item Selector Modal -->
      <div class="item-selector-modal" id="itemSelectorModal" style="display: none;">
        <div class="item-selector-overlay" onclick="closeItemSelector()"></div>
        <div class="item-selector-content">
          <div class="item-selector-header">
            <h3>Add Reward Item</h3>
            <button class="item-selector-close" onclick="closeItemSelector()">×</button>
          </div>
          <div class="item-selector-body">
            <div class="item-selector-field">
              <label>Item:</label>
              <select id="itemSelectorItem" class="tournament-creation-input">
                <option value="">Select an item...</option>
                ${AVAILABLE_ITEMS.map(item => `
                  <option value="${item.id}">${item.name}</option>
                `).join('')}
              </select>
            </div>
            <div class="item-selector-field">
              <label>Level:</label>
              <select id="itemSelectorLevel" class="tournament-creation-input" disabled>
                <option value="">Select item first...</option>
              </select>
            </div>
            <div class="item-selector-field">
              <label>Quantity:</label>
              <input type="number" id="itemSelectorQuantity" class="tournament-creation-input" min="1" value="1" />
            </div>
          </div>
          <div class="item-selector-footer">
            <button class="tournament-creation-btn secondary" onclick="closeItemSelector()">Cancel</button>
            <button class="tournament-creation-btn primary" onclick="confirmAddItem()" id="confirmAddItemBtn" disabled>Add Item</button>
          </div>
        </div>
      </div>

      <!-- Navigation -->
      <div class="tournament-creation-navigation">
        <button class="tournament-creation-btn secondary" id="tournamentCreationBackBtn" onclick="tournamentCreationPreviousStep()" style="display: none;">
          ← Back
        </button>
        <button class="tournament-creation-btn primary" id="tournamentCreationNextBtn" onclick="tournamentCreationNextStep()">
          Next →
        </button>
      </div>
    </div>
  `;
}

/**
 * Get step label
 */
function getStepLabel(step) {
  const labels = {
    1: 'Setup',
    2: 'Schedule',
    3: 'Rewards',
    4: 'Review',
  };
  return labels[step] || `Step ${step}`;
}

/**
 * Render current step
 */
function renderStep(step) {
  wizardState.currentStep = step;
  const stepContent = document.getElementById('tournamentCreationStepContent');
  if (!stepContent) return;

  // Update progress bar
  updateProgressBar();

  // Update navigation buttons
  updateNavigationButtons();

  // Render step content
  switch (step) {
    case 1:
      stepContent.innerHTML = renderStepSetup();
      break;
    case 2:
      ensureScheduleDefaults();
      stepContent.innerHTML = renderStepSchedule();
      break;
    case 3:
      stepContent.innerHTML = renderStepRewardsAndAnte();
      setTimeout(() => {
        loadAndRenderDefaultRewardsPreview();
      }, 100);
      break;
    case 4:
      stepContent.innerHTML = renderStep7Review();
      break;
    default:
      stepContent.innerHTML = '<p>Unknown step</p>';
  }

  // Re-attach event listeners for this step
  attachStepEventListeners(step);
}

function formatDateTimeLocal(date) {
  if (!date) return '';
  const d = new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hours = String(d.getHours()).padStart(2, '0');
  const minutes = String(d.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function ensureScheduleDefaults() {
  const now = Date.now();
  if (!wizardState.tournamentData.startTime) {
    wizardState.tournamentData.startTime = now + 24 * 60 * 60 * 1000;
  }
  if (!wizardState.tournamentData.endTime) {
    wizardState.tournamentData.endTime = wizardState.tournamentData.startTime + 7 * 24 * 60 * 60 * 1000;
  }
}

/**
 * Step 1: Name and category
 */
function renderStepSetup() {
  const categories = Object.entries(TOURNAMENT_CATEGORIES);
  return `
    <div class="tournament-creation-step">
      <h3>Tournament setup</h3>
      <p>Name the tournament and choose what players compete for.</p>
      <label for="tournamentNameInput">Name</label>
      <input
        type="text"
        id="tournamentNameInput"
        class="tournament-creation-input"
        placeholder="e.g., Weekly High Score Challenge"
        value="${wizardState.tournamentData.name}"
        maxlength="100"
      />
      <p class="tournament-creation-hint">Maximum 100 characters</p>
      <div class="tournament-creation-category-grid">
        ${categories.map(([key, cat]) => `
          <div
            class="tournament-creation-category-card ${wizardState.tournamentData.category === key ? 'selected' : ''}"
            data-category="${key}"
            onclick="selectTournamentCategory('${key}')"
          >
            <div class="category-icon">${cat.icon}</div>
            <div class="category-name">${cat.name}</div>
            <div class="category-description">${cat.description}</div>
          </div>
        `).join('')}
      </div>
    </div>
  `;
}

/**
 * Step 2: Schedule and entry fee
 */
function renderStepSchedule() {
  const now = new Date();
  return `
    <div class="tournament-creation-step">
      <h3>When and how to enter</h3>
      <p>Set the window and how many tickets a player spends to enter.</p>
      <div class="tournament-creation-schedule">
        <div class="schedule-field">
          <label for="tournamentStartTimeInput">Start</label>
          <input
            type="datetime-local"
            id="tournamentStartTimeInput"
            class="tournament-creation-input"
            value="${formatDateTimeLocal(wizardState.tournamentData.startTime)}"
            min="${formatDateTimeLocal(now)}"
          />
        </div>
        <div class="schedule-field">
          <label for="tournamentEndTimeInput">End</label>
          <input
            type="datetime-local"
            id="tournamentEndTimeInput"
            class="tournament-creation-input"
            value="${formatDateTimeLocal(wizardState.tournamentData.endTime)}"
            min="${formatDateTimeLocal(wizardState.tournamentData.startTime || now)}"
            max="${formatDateTimeLocal((wizardState.tournamentData.startTime || now.getTime()) + (30 * 24 * 60 * 60 * 1000))}"
          />
        </div>
      </div>
      <label for="tournamentEntryFeeInput">Entry fee</label>
      <input
        type="number"
        id="tournamentEntryFeeInput"
        class="tournament-creation-input"
        min="1"
        value="${wizardState.tournamentData.entryFeeTickets}"
      />
      <p class="tournament-creation-hint">Starts in the future, ends after it starts, and runs for at most 30 days. Players spend this many tickets to enter.</p>
    </div>
  `;
}

/**
 * Step 5: Rewards Configuration
 */
function renderStep5Rewards() {
  // Default mode: rewardConfig exists but was initialized from defaults (editable)
  // Custom mode: rewardConfig exists and was manually configured
  // We track this with a flag, but for now, if rewardConfig exists, it's editable
  const useDefault = wizardState.tournamentData.rewardConfig === null || 
                     (wizardState.tournamentData.rewardConfig && 
                      wizardState.tournamentData.rewardConfig._isDefault !== false);
  
  return `
    <div class="tournament-creation-section">
      <h3>Rewards</h3>
      <p>Choose the admin list, or build your own. The preview under Default is the list players will see.</p>
      
      <div class="tournament-creation-reward-choice">
        <div class="reward-choice-card ${useDefault ? 'selected' : ''}" onclick="selectDefaultRewards()">
          <h4>Default rewards</h4>
          <p>Uses the admin reward list. No extra reward cost.</p>
        </div>
        
        <div class="reward-choice-card ${!useDefault ? 'selected' : ''}" onclick="selectCustomRewards()">
          <h4>Custom rewards</h4>
          <p>You set the items and the MEWS split. Custom rewards add a cost.</p>
        </div>
      </div>

      ${useDefault ? `
        <div id="defaultRewardsPreview" style="margin-top: 20px; padding: 1rem; background: rgba(0, 0, 0, 0.3); border-radius: 8px; border: 1px solid rgba(255, 255, 255, 0.1);">
          <h4 style="margin-top: 0; color: #d4af37;">Default Rewards Preview</h4>
          <p style="color: #ccc; font-size: 0.9em; margin-bottom: 1rem;">
            These are the default rewards configured by administrators. You cannot edit them.
          </p>
          <div class="default-rewards-content" id="defaultRewardsContent">
            ${wizardState.defaultRewardConfigForDisplay
              ? renderItemRewardsByRank(wizardState.defaultRewardConfigForDisplay.itemRewards, wizardState.defaultRewardConfigForDisplay.rewardDepth, true)
              : '<div style="color: #ccc; text-align: center; padding: 1rem;">Loading default rewards...</div>'}
          </div>
        </div>
      ` : `
        <div id="customRewardsConfig" style="display: block; margin-top: 20px;">
          ${renderCustomRewardsConfig(false)}
        </div>
      `}
    </div>
  `;
}

/**
 * Get items that have 3 levels (exclude special items)
 */
function getRandomizableItems() {
  return AVAILABLE_ITEMS
    .filter(item => item.levels && item.levels.length === 3)
    .map(item => item.id);
}

/**
 * Generate default reward config structure for display
 * Fetches from admin-configured defaults or uses system defaults
 */
async function getDefaultRewardConfigForDisplay() {
  try {
    // Try to fetch admin-configured defaults (from game backend).
    const rawBase =
      (window.GameApi && typeof window.GameApi.getBaseUrl === 'function'
        ? window.GameApi.getBaseUrl()
        : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001'));

    // Frontend must call the game backend, which exposes API routes under `/api/...`.
    // Normalize so we always hit `/api/admin/...` (not `/admin/...`).
    const base = String(rawBase || '').replace(/\/+$/, '');
    const apiBase = /\/api$/i.test(base) ? base : `${base}/api`;
    const response = await fetch(`${apiBase}/admin/tournaments/default-sustain-config`);
    
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.config) {
        return data.config;
      }
    }
  } catch (error) {
    log.warn('TOURNAMENT CREATION', 'Failed to fetch admin-configured defaults, using system defaults', error);
  }
  
  // Fall back to system defaults
  // Use the documented default reward structure
  // "random" is resolved at distribution time, not at display time
  const itemRewards = {
    1: [
      { itemId: 'destroy_all', quantity: 1 },
      { itemId: 'boss_kill_shot', quantity: 1 },
      { itemId: 'random', level: 1, quantity: 1 },
    ],
    2: [
      { itemId: 'boss_kill_shot', quantity: 1 },
      { itemId: 'random', level: 1, quantity: 1 },
    ],
    3: [
      { itemId: 'destroy_all', quantity: 1 },
      { itemId: 'random', level: 1, quantity: 1 },
    ],
    4: [{ itemId: 'random', level: 1, quantity: 1 }],
    5: [{ itemId: 'random', level: 1, quantity: 1 }],
    6: [{ itemId: 'random', level: 1, quantity: 1 }],
    7: [{ itemId: 'random', level: 1, quantity: 1 }],
    8: [{ itemId: 'random', level: 1, quantity: 1 }],
    9: [{ itemId: 'random', level: 1, quantity: 1 }],
    10: [{ itemId: 'random', level: 1, quantity: 1 }],
  };
  
  return {
    rewardDepth: 10,
    poolDepth: 3,
    poolDistribution: [50, 30, 20],
    poolSource: 0,
    itemRewards
  };
}

/**
 * Render custom rewards configuration
 * @param isDefaultMode - If true, this is default rewards mode (read-only for users)
 */
function renderCustomRewardsConfig(isDefaultMode = false) {
  // Default mode should not show this - it shows preview instead
  // This is only for custom rewards
  const config = wizardState.tournamentData.rewardConfig || {
    rewardDepth: 10,
    poolDepth: 3,
    poolDistribution: [50, 30, 20],
    poolSource: 0,
    itemRewards: {},
  };
  const poolSum = (config.poolDistribution || []).reduce((sum, pct) => sum + Number(pct || 0), 0);

  return `
    <div class="custom-rewards-config">
      <div class="reward-config-section">
        <label>Reward Depth (how many players get items)</label>
        <input 
          type="number" 
          id="rewardDepthInput" 
          class="tournament-creation-input" 
          min="1" 
          max="255"
          value="${config.rewardDepth}"
          onchange="updateRewardDepth(this.value)"
        />
      </div>

      <div class="reward-config-section">
        <label>Pool Depth (how many players get MEWS tokens)</label>
        <input 
          type="number" 
          id="poolDepthInput" 
          class="tournament-creation-input" 
          min="1" 
          max="255"
          value="${config.poolDepth}"
          onchange="updatePoolDepth(this.value)"
        />
      </div>

      <div class="reward-config-section">
        <label>MEWS split by place</label>
        <div id="poolDistributionInputs" class="pool-dist-list">
          ${config.poolDistribution.map((pct, idx) => `
            <label class="pool-dist-field">
              <span>${poolPlaceLabel(idx)}</span>
              <input
                type="number"
                class="tournament-creation-input pool-dist-input"
                min="0"
                max="100"
                value="${pct}"
                data-rank="${idx + 1}"
                oninput="updatePoolDistribution(${idx + 1}, this.value)"
              />
            </label>
          `).join('')}
        </div>
        <p id="poolDistributionSum" class="tournament-creation-hint${poolSum === 100 ? '' : ' is-invalid'}">Total ${poolSum}%. Must equal 100%.</p>
      </div>

      <div class="reward-config-section">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem;">
          <label>Item Rewards (per rank)</label>
          <div style="display: flex; gap: 0.5rem; align-items: center;">
            <label style="font-size: 0.875rem; color: #ccc;">Random Level:</label>
            <select 
              id="randomItemLevelSelect" 
              class="tournament-creation-input" 
              style="padding: 0.25rem 0.5rem; font-size: 0.875rem; width: auto;"
            >
              <option value="1" ${wizardState.randomItemLevel === 1 ? 'selected' : ''}>Level 1</option>
              <option value="2" ${wizardState.randomItemLevel === 2 ? 'selected' : ''}>Level 2</option>
              <option value="3" ${wizardState.randomItemLevel === 3 ? 'selected' : ''}>Level 3</option>
            </select>
            <button 
              type="button" 
              class="randomize-items-btn" 
              onclick="randomizeAllItems()"
              style="padding: 0.25rem 0.75rem; font-size: 0.875rem; background: #4a5568; color: #fff; border: 1px solid #718096; border-radius: 4px; cursor: pointer;"
            >
              🎲 Randomize All Items
            </button>
          </div>
        </div>
        <div id="itemRewardsConfig">
          ${renderItemRewardsByRank(config.itemRewards || {}, config.rewardDepth)}
        </div>
      </div>

      ${wizardState.rewardCost ? `
        <div class="reward-cost-display">
          <h4>Reward Cost</h4>
          <p>Base Cost: $${wizardState.rewardCost.baseCost.toFixed(2)}</p>
          <p>Special Items: $${wizardState.rewardCost.specialItemCost.toFixed(2)}</p>
          <p>Level 2+: $${wizardState.rewardCost.level2PlusCost.toFixed(2)}</p>
          <p><strong>Total: $${wizardState.rewardCost.totalCost.toFixed(2)}</strong></p>
          <p>Discount: ${wizardState.rewardCost.discountApplied}% base + ${wizardState.rewardCost.badgeDiscountApplied}% badge</p>
        </div>
      ` : ''}
    </div>
  `;
}

/**
 * Render default rewards preview
 * Note: This is async but called from template string, so we'll use a placeholder
 * and update it after render
 */
function renderDefaultRewardsPreview() {
  // Return placeholder - will be updated by async function
  return '<div class="default-rewards-loading">Loading default rewards...</div>';
}

/**
 * Load and render default rewards preview (async).
 * Uses preloaded config from wizardState.defaultRewardConfigForDisplay when available.
 */
async function loadAndRenderDefaultRewardsPreview() {
  const previewDiv = document.getElementById('defaultRewardsPreview');
  if (!previewDiv) return;
  
  const configDiv = previewDiv.querySelector('.default-rewards-content');
  if (!configDiv) return;
  
  if (wizardState.defaultRewardConfigForDisplay) {
    configDiv.innerHTML = renderItemRewardsByRank(
      wizardState.defaultRewardConfigForDisplay.itemRewards,
      wizardState.defaultRewardConfigForDisplay.rewardDepth,
      true
    );
    return;
  }
  
  try {
    const defaultConfig = await getDefaultRewardConfigForDisplay();
    wizardState.defaultRewardConfigForDisplay = defaultConfig;
    configDiv.innerHTML = renderItemRewardsByRank(defaultConfig.itemRewards, defaultConfig.rewardDepth, true);
  } catch (error) {
    log.error('TOURNAMENT CREATION', 'Failed to load default rewards preview', error);
    configDiv.innerHTML = '<div style="color: #ff6b6b;">Failed to load default rewards preview</div>';
  }
}

/**
 * Render item rewards by rank
 */
function renderItemRewardsByRank(itemRewards, rewardDepth, isReadOnly = false) {
  let html = '';
  for (let rank = 1; rank <= rewardDepth; rank++) {
    const items = itemRewards[rank] || [];
    html += `
      <div class="rank-rewards" data-rank="${rank}">
        <h5>Rank ${rank} Rewards</h5>
        <div class="rank-items">
          ${items.map((item, idx) => `
            <span class="item-tag">
              ${getItemDisplayName(item.itemId)} L${item.level} x${item.quantity}
              ${!isReadOnly ? `<button onclick="removeItemFromRank(${rank}, ${idx})">×</button>` : ''}
            </span>
          `).join('')}
          ${!isReadOnly ? `
            <button class="add-item-btn" onclick="showItemSelector(${rank})">+ Add Item</button>
            <button class="add-random-item-btn" onclick="addRandomItemToRank(${rank})" style="margin-left: 0.5rem; padding: 0.25rem 0.5rem; font-size: 0.875rem; background: #4a5568; color: #fff; border: 1px solid #718096; border-radius: 4px; cursor: pointer;">
              🎲 Add Random Item
            </button>
          ` : ''}
        </div>
      </div>
    `;
  }
  return html;
}

/**
 * Get item display name
 */
function getItemDisplayName(itemId) {
  const item = AVAILABLE_ITEMS.find(i => i.id === itemId);
  return item ? item.name : itemId;
}

/**
 * Fetch token prices for ante/payment conversion
 */
async function fetchTournamentPrices() {
  if (wizardState.prices && wizardState.decimals) return;
  try {
    // Always use the game backend as the API surface; it proxies platform calls as needed.
    const API_BASE_URL = window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api');
    const res = await fetch(`${API_BASE_URL}/prices/tokens`);
    const data = await res.json();
    if (data.success && data.prices) {
      wizardState.prices = data.prices;
      wizardState.decimals = data.decimals || { SUI: 9, MEWS: 6, USDC: 6 };
    }
  } catch (e) {
    log.warn('TOURNAMENT CREATION', 'Failed to fetch prices', e);
  }
}

/**
 * Convert USD cents to human token amount for display
 */
function usdCentsToTokenHuman(usdCents, token) {
  if (!wizardState.prices || !wizardState.decimals) return null;
  const price = token === 'SUI' ? wizardState.prices.sui : token === 'MEWS' ? wizardState.prices.mews : wizardState.prices.usdc;
  const dec = wizardState.decimals[token] || 9;
  if (!price || price <= 0) return null;
  const human = (usdCents / 100) / price;
  return human;
}

/**
 * Convert human token amount to USD cents
 */
function tokenHumanToUsdCents(tokenHuman, token) {
  if (!wizardState.prices || !wizardState.decimals) return 0;
  const price = token === 'SUI' ? wizardState.prices.sui : token === 'MEWS' ? wizardState.prices.mews : wizardState.prices.usdc;
  if (!price || price <= 0) return 0;
  return Math.round(tokenHuman * price * 100);
}

/**
 * Format token amount for display
 */
function formatTokenDisplay(human, token) {
  if (human == null || human === 0) return '0';
  const dec = token === 'SUI' ? 6 : token === 'USDC' ? 2 : 4;
  return Number(human).toFixed(dec);
}

/**
 * Step 6: Starting Ante
 */
function poolPlaceLabel(index) {
  const n = index + 1;
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

function runningTotalParts() {
  const creationFee = 5;
  const ante = (wizardState.tournamentData.startingAnteUSDCents || 0) / 100;
  const reward = isCustomRewards() && wizardState.rewardCost ? Number(wizardState.rewardCost.totalCost) || 0 : 0;
  return { creationFee, ante, reward, total: creationFee + ante + reward };
}

function renderRunningTotal() {
  const parts = runningTotalParts();
  return `
    <div class="tournament-running-total" id="tournamentRunningTotal">
      <span>Creation fee $${parts.creationFee.toFixed(2)}</span>
      <span>Ante $${parts.ante.toFixed(2)}</span>
      <span>Rewards $${parts.reward.toFixed(2)}</span>
      <strong>Total $${parts.total.toFixed(2)}</strong>
    </div>
  `;
}

function paintRunningTotal() {
  const el = document.getElementById('tournamentRunningTotal');
  if (!el) return;
  const holder = document.createElement('div');
  holder.innerHTML = renderRunningTotal();
  el.replaceWith(holder.firstElementChild);
}

function renderStepRewardsAndAnte() {
  return `
    <div class="tournament-creation-step">
      ${renderStep6Ante()}
      ${renderStep5Rewards()}
      ${renderRunningTotal()}
    </div>
  `;
}

function renderRewardsStep() {
  readAnteFromDom();
  renderStep(3);
}

function renderStep6Ante() {
  const anteCents = wizardState.tournamentData.startingAnteUSDCents || 0;
  const anteUSD = anteCents / 100;
  const anteToken = wizardState.tournamentData.startingAnteToken || 'SUI';
  const mode = wizardState.anteInputMode || 'usd';
  const tokenHuman = usdCentsToTokenHuman(anteCents, anteToken);
  const tokenDisplay = tokenHuman != null ? formatTokenDisplay(tokenHuman, anteToken) : '—';
  return `
    <div class="tournament-creation-section">
      <h3>Starting prize pool</h3>
      <p>Optional. The token here quotes the amount. The deposit to the prize vault is always MEWS. The $5 creation fee is paid on the last step, in the token you choose there.</p>
      <div class="tournament-creation-ante-row">
        <div class="tournament-creation-ante-amount-field">
          <label class="tournament-creation-ante-label">Enter amount in</label>
          <div class="tournament-creation-ante-mode" style="display: flex; gap: 0.5rem; margin-bottom: 0.5rem;">
            <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; color: #ccc;">
              <input type="radio" name="anteMode" value="usd" ${mode === 'usd' ? 'checked' : ''} />
              <span>$ USD</span>
            </label>
            <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; color: #ccc;">
              <input type="radio" name="anteMode" value="token" ${mode === 'token' ? 'checked' : ''} />
              <span>Token amount</span>
            </label>
          </div>
          ${mode === 'usd' ? `
            <input type="number" id="tournamentAnteInput" class="tournament-creation-input" min="0" step="0.01" placeholder="0.00" value="${anteUSD > 0 ? anteUSD.toFixed(2) : ''}" aria-label="Ante in US dollars" />
          ` : `
            <input type="number" id="tournamentAnteTokenInput" class="tournament-creation-input" min="0" step="0.000001" placeholder="0" value="${tokenHuman > 0 ? String(tokenHuman) : ''}" aria-label="Ante in token amount" />
          `}
        </div>
        <div class="tournament-creation-ante-token-field">
          <label for="tournamentAnteTokenSelect" class="tournament-creation-ante-label">Quote in</label>
          <select id="tournamentAnteTokenSelect" class="tournament-creation-input tournament-creation-ante-token-select" aria-label="Token used to quote ante value">
            <option value="SUI" ${anteToken === 'SUI' ? 'selected' : ''}>SUI</option>
            <option value="MEWS" ${anteToken === 'MEWS' ? 'selected' : ''}>MEWS</option>
            <option value="USDC" ${anteToken === 'USDC' ? 'selected' : ''}>USDC</option>
          </select>
        </div>
      </div>
      <p class="tournament-creation-hint" id="anteConversionLine">${mode === 'usd'
        ? (anteCents > 0 && tokenDisplay !== '—' ? `≈ ${tokenDisplay} ${anteToken}. Deposited to the prize vault as MEWS.` : 'Deposited to the prize vault as MEWS.')
        : (anteCents > 0 ? `≈ $${anteUSD.toFixed(2)} USD. Deposited to the prize vault as MEWS.` : 'Deposited to the prize vault as MEWS.')}</p>
    </div>
  `;
}

/**
 * Format payment line with USD and token conversion for display
 */
function formatPaymentLineUsdAndToken(usdCents, token) {
  const usd = (usdCents / 100).toFixed(2);
  if (!wizardState.prices || !token) return `$${usd}`;
  const human = usdCentsToTokenHuman(usdCents, token);
  if (human == null) return `$${usd}`;
  return `$${usd} (≈ ${formatTokenDisplay(human, token)} ${token})`;
}

/**
 * Whether user selected custom rewards (reward cost applies). Default rewards have no cost.
 */
function isCustomRewards() {
  const r = wizardState.tournamentData.rewardConfig;
  return r != null && r._isDefault === false;
}

function renderRewardSummary() {
  if (!isCustomRewards()) {
    const cfg = wizardState.defaultRewardConfigForDisplay;
    const depth = cfg && cfg.rewardDepth ? cfg.rewardDepth : 10;
    const split = cfg && Array.isArray(cfg.poolDistribution) && cfg.poolDistribution.length
      ? ` MEWS split ${cfg.poolDistribution.join('/')}.`
      : '';
    return `Default rewards. Items for the top ${depth}.${split} No reward cost.`;
  }
  const config = wizardState.tournamentData.rewardConfig;
  const split = Array.isArray(config.poolDistribution) ? config.poolDistribution.join('/') : '';
  return `Custom rewards. Items for the top ${config.rewardDepth}. MEWS for the top ${config.poolDepth}${split ? ` (${split})` : ''}.`;
}

function readAnteFromDom() {
  const anteTokenSelect = document.getElementById('tournamentAnteTokenSelect');
  const anteInput = document.getElementById('tournamentAnteInput');
  const anteTokenInput = document.getElementById('tournamentAnteTokenInput');
  if (!anteTokenSelect && !anteInput && !anteTokenInput) return;
  if (anteTokenSelect) wizardState.tournamentData.startingAnteToken = anteTokenSelect.value || 'SUI';
  const token = wizardState.tournamentData.startingAnteToken || 'SUI';
  if (anteInput) {
    wizardState.tournamentData.startingAnteUSDCents = Math.round((parseFloat(anteInput.value) || 0) * 100);
  } else if (anteTokenInput) {
    wizardState.tournamentData.startingAnteUSDCents = tokenHumanToUsdCents(parseFloat(anteTokenInput.value) || 0, token);
  }
}

function paintAnteQuote() {
  readAnteFromDom();
  const line = document.getElementById('anteConversionLine');
  const cents = wizardState.tournamentData.startingAnteUSDCents || 0;
  const token = wizardState.tournamentData.startingAnteToken || 'SUI';
  const usd = cents / 100;
  if (line) {
    if ((wizardState.anteInputMode || 'usd') === 'token') {
      line.textContent = cents > 0
        ? `≈ $${usd.toFixed(2)} USD. Deposited to the prize vault as MEWS.`
        : 'Deposited to the prize vault as MEWS.';
    } else {
      const human = usdCentsToTokenHuman(cents, token);
      const tokenDisplay = human != null ? formatTokenDisplay(human, token) : null;
      line.textContent = cents > 0 && tokenDisplay
        ? `≈ ${tokenDisplay} ${token}. Deposited to the prize vault as MEWS.`
        : 'Deposited to the prize vault as MEWS.';
    }
  }
  paintRunningTotal();
}

/**
 * Step 7: Review & Payment
 */
function renderStep7Review() {
  const totalPayment = calculateTotalPayment();
  const category = TOURNAMENT_CATEGORIES[wizardState.tournamentData.category];
  const creationFeeCents = 500; // $5.00
  const anteCents = wizardState.tournamentData.startingAnteUSDCents || 0;
  const paymentToken = wizardState.tournamentData.paymentToken || 'SUI';
  const anteToken = 'MEWS';
  const creationFeeLine = formatPaymentLineUsdAndToken(creationFeeCents, paymentToken);
  const anteLine = anteCents > 0 ? formatPaymentLineUsdAndToken(anteCents, anteToken) : '$0.00';
  const customRewards = isCustomRewards();
  const rewardCostCents = customRewards && wizardState.rewardCost ? Math.round(wizardState.rewardCost.totalCost * 100) : 0;
  const rewardCostLine = rewardCostCents > 0 ? formatPaymentLineUsdAndToken(rewardCostCents, paymentToken) : null;
  const antePaidInFeeToken = paymentToken === 'MEWS';
  const paymentInTokenCents = creationFeeCents + rewardCostCents + (antePaidInFeeToken ? anteCents : 0);
  const paymentInTokenHuman = wizardState.prices && paymentInTokenCents > 0 ? usdCentsToTokenHuman(paymentInTokenCents, paymentToken) : null;
  const paymentInTokenDisplay = paymentInTokenHuman != null ? formatTokenDisplay(paymentInTokenHuman, paymentToken) : null;
  
  return `
    <div class="tournament-creation-step">
      <h3>Review & Payment</h3>
      
      <div class="review-section">
        <h4>Tournament Details</h4>
        <p><strong>Name:</strong> ${wizardState.tournamentData.name}</p>
        <p><strong>Category:</strong> ${category ? category.icon + ' ' + category.name : 'N/A'}</p>
        <p><strong>Start:</strong> ${formatDateTime(wizardState.tournamentData.startTime)}</p>
        <p><strong>End:</strong> ${formatDateTime(wizardState.tournamentData.endTime)}</p>
        <p><strong>Entry Fee:</strong> ${wizardState.tournamentData.entryFeeTickets} ticket(s)</p>
        <p><strong>Starting Ante:</strong> ${anteCents > 0 ? formatPaymentLineUsdAndToken(anteCents, anteToken) : '$0.00'}</p>
        <p><strong>Rewards:</strong> ${renderRewardSummary()}</p>
      </div>

      <div class="review-section">
        <h4>Payment Summary</h4>
        <p>Creation Fee: ${creationFeeLine} <span style="color: #888;">(pay in selected token below)</span></p>
        <p>Starting Ante: ${anteLine} <span style="color: #888;">(deposited to vault as MEWS)</span></p>
        ${rewardCostLine != null ? `<p>Reward Cost (custom): ${rewardCostLine}</p>` : '<p>Reward Cost: $0.00 <span style="color: #888;">(default rewards — no cost)</span></p>'}
        <p><strong>Total: $${totalPayment.toFixed(2)}</strong></p>
      </div>

      <div class="review-section">
        <label>Creation fee &amp; rewards payment token</label>
        <select id="paymentTokenSelect" class="tournament-creation-input">
          <option value="SUI" ${paymentToken === 'SUI' ? 'selected' : ''}>SUI</option>
          <option value="MEWS" ${paymentToken === 'MEWS' ? 'selected' : ''}>MEWS</option>
          <option value="USDC" ${paymentToken === 'USDC' ? 'selected' : ''}>USDC</option>
        </select>
        ${paymentInTokenDisplay != null ? `
          <p class="tournament-creation-hint" style="margin-top: 0.5rem; color: #d4af37;">
            You will pay: <strong>${paymentInTokenDisplay} ${paymentToken}</strong> ($${(paymentInTokenCents / 100).toFixed(2)} USD) for the creation fee${rewardCostCents > 0 ? ' and custom rewards' : ''}${antePaidInFeeToken && anteCents > 0 ? ' and the ante' : ''}.${anteCents > 0 && !antePaidInFeeToken ? ` The same approval also sends the ante: <strong>${anteLine}</strong>.` : ''}
          </p>
        ` : `
          <p class="tournament-creation-hint" style="margin-top: 0.25rem;">Token used to pay the creation fee${customRewards && rewardCostCents > 0 ? ' and custom reward cost' : ''}. Ante is always funded to the vault in MEWS.</p>
        `}
        <div id="paymentTokenBalance" class="payment-token-balance" style="margin-top: 0.5em; font-size: 0.9em; color: #d4af37;">
          <span class="balance-loading" style="display: none;">Loading balance...</span>
          <span class="balance-amount" style="display: none;"></span>
          <span class="balance-error" style="display: none; color: #ff6b6b;"></span>
        </div>
      </div>
    </div>
  `;
}

/**
 * Calculate total payment (creation fee + ante + custom reward cost only; default rewards = $0)
 */
function calculateTotalPayment() {
  const creationFee = 5.00;
  const startingAnte = wizardState.tournamentData.startingAnteUSDCents / 100;
  const rewardCost = isCustomRewards() && wizardState.rewardCost ? wizardState.rewardCost.totalCost : 0;
  return creationFee + startingAnte + rewardCost;
}

/**
 * Format date/time for display
 */
function formatDateTime(timestamp) {
  if (!timestamp) return 'Not set';
  const date = new Date(timestamp);
  return date.toLocaleString();
}

/**
 * Update progress bar
 */
function updateProgressBar() {
  const steps = document.querySelectorAll('.tournament-creation-progress .progress-step');
  steps.forEach((step, idx) => {
    const stepNum = idx + 1;
    step.classList.remove('active', 'completed', 'is-clickable');
    step.onclick = null;
    step.removeAttribute('role');
    step.removeAttribute('tabindex');
    if (stepNum === wizardState.currentStep) {
      step.classList.add('active');
    } else if (stepNum < wizardState.currentStep) {
      step.classList.add('completed', 'is-clickable');
      step.setAttribute('role', 'button');
      step.tabIndex = 0;
      step.onclick = () => window.tournamentCreationGoToStep(stepNum);
    }
  });
}

/**
 * Update navigation buttons
 */
function updateNavigationButtons() {
  const backBtn = document.getElementById('tournamentCreationBackBtn');
  const nextBtn = document.getElementById('tournamentCreationNextBtn');

  if (backBtn) {
    backBtn.style.display = wizardState.currentStep > 1 ? 'block' : 'none';
  }

  if (nextBtn) {
    if (wizardState.currentStep === wizardState.totalSteps) {
      nextBtn.textContent = 'Pay & Create Tournament';
      nextBtn.onclick = handleCreateTournament;
    } else {
      nextBtn.textContent = 'Next →';
      nextBtn.onclick = tournamentCreationNextStep;
    }
  }
}

/**
 * Attach event listeners
 */
function attachEventListeners() {
  // Close button
  const closeBtn = document.getElementById('tournamentCreationLeaveBtn');
  if (closeBtn) {
    closeBtn.addEventListener('click', closeTournamentCreation);
  }
}

/**
 * Attach step-specific event listeners
 */
function attachStepEventListeners(step) {
  switch (step) {
    case 1: {
      const nameInput = document.getElementById('tournamentNameInput');
      if (nameInput) {
        nameInput.addEventListener('input', (e) => {
          wizardState.tournamentData.name = e.target.value;
        });
      }
      break;
    }
    case 2: {
      const startInput = document.getElementById('tournamentStartTimeInput');
      const endInput = document.getElementById('tournamentEndTimeInput');
      const entryFeeInput = document.getElementById('tournamentEntryFeeInput');
      if (startInput) {
        startInput.addEventListener('change', (e) => {
          const startMs = new Date(e.target.value).getTime();
          wizardState.tournamentData.startTime = startMs;
          if (endInput && Number.isFinite(startMs)) {
            const maxEnd = startMs + 30 * 24 * 60 * 60 * 1000;
            endInput.min = formatDateTimeLocal(startMs);
            endInput.max = formatDateTimeLocal(maxEnd);
            if (wizardState.tournamentData.endTime > maxEnd) {
              wizardState.tournamentData.endTime = maxEnd;
              endInput.value = formatDateTimeLocal(maxEnd);
            }
          }
        });
      }
      if (endInput) {
        endInput.addEventListener('change', (e) => {
          wizardState.tournamentData.endTime = new Date(e.target.value).getTime();
        });
      }
      if (entryFeeInput) {
        entryFeeInput.addEventListener('change', (e) => {
          wizardState.tournamentData.entryFeeTickets = parseInt(e.target.value, 10) || 1;
        });
      }
      break;
    }
    case 3: {
      const hadPrices = !!(wizardState.prices && wizardState.decimals);
      fetchTournamentPrices().then(() => {
        if (wizardState.currentStep === 3 && !hadPrices) renderStep(3);
      });
      document.querySelectorAll('input[name="anteMode"]').forEach((radio) => {
        radio.addEventListener('change', (e) => {
          readAnteFromDom();
          wizardState.anteInputMode = e.target.value;
          renderStep(3);
        });
      });
      const anteInputUsd = document.getElementById('tournamentAnteInput');
      if (anteInputUsd) {
        anteInputUsd.addEventListener('input', paintAnteQuote);
      }
      const anteInputToken = document.getElementById('tournamentAnteTokenInput');
      if (anteInputToken) {
        anteInputToken.addEventListener('input', paintAnteQuote);
      }
      const anteTokenSelect = document.getElementById('tournamentAnteTokenSelect');
      if (anteTokenSelect) {
        anteTokenSelect.addEventListener('change', (e) => {
          readAnteFromDom();
          wizardState.tournamentData.startingAnteToken = e.target.value;
          renderStep(3);
        });
      }
      break;
    }
    case 4: {
      const hadPricesReview = !!(wizardState.prices && wizardState.decimals);
      fetchTournamentPrices().then(() => {
        if (wizardState.currentStep === 4 && !hadPricesReview) renderStep(4);
      });
      const paymentTokenSelect = document.getElementById('paymentTokenSelect');
      if (paymentTokenSelect) {
        updatePaymentTokenBalance(wizardState.tournamentData.paymentToken);
        paymentTokenSelect.addEventListener('change', (e) => {
          wizardState.tournamentData.paymentToken = e.target.value;
          updatePaymentTokenBalance(e.target.value);
          renderStep(4);
        });
      }
      break;
    }
  }
}

/**
 * Update payment token balance display
 * Uses testnet for balance checks (same as payments)
 */
async function updatePaymentTokenBalance(paymentToken) {
  const balanceContainer = document.getElementById('paymentTokenBalance');
  if (!balanceContainer) return;
  
  const loadingEl = balanceContainer.querySelector('.balance-loading');
  const amountEl = balanceContainer.querySelector('.balance-amount');
  const errorEl = balanceContainer.querySelector('.balance-error');
  const token = String(paymentToken || 'MEWS').toLowerCase();
  balanceContainer.setAttribute('data-balance-token', token);
  
  const walletAddress = getWalletAddress();
  if (!walletAddress) {
    if (loadingEl) loadingEl.style.display = 'none';
    if (amountEl) amountEl.style.display = 'none';
    if (errorEl) {
      errorEl.textContent = 'Wallet not connected';
      errorEl.style.display = 'block';
    }
    return;
  }

  if (window.TokenBalanceUtils && typeof window.TokenBalanceUtils.paintDisplayedBalances === 'function') {
    if (loadingEl && (!amountEl || amountEl.style.display === 'none')) loadingEl.style.display = 'block';
    await window.TokenBalanceUtils.paintDisplayedBalances();
    return;
  }
  
  // Hide all states
  if (loadingEl) loadingEl.style.display = 'none';
  if (amountEl) amountEl.style.display = 'none';
  if (errorEl) errorEl.style.display = 'none';
  if (loadingEl) loadingEl.style.display = 'block';
  
  try {
    // Balance reads go through the game backend (platform Sonar). The wallet bundle's
    // public fullnode call is blocked in the browser and surfaces as "Failed to fetch".
    const network = 'testnet';
    const tokenKey = String(paymentToken || '').toLowerCase();
    let balanceResult = null;
    if (window.TokenBalanceUtils && typeof window.TokenBalanceUtils.fetchTokenBalance === 'function') {
      balanceResult = await window.TokenBalanceUtils.fetchTokenBalance(tokenKey, walletAddress, network);
    } else if (paymentToken === 'SUI' && window.walletAPIInstance && typeof window.walletAPIInstance.checkSUIBalance === 'function') {
      balanceResult = await window.walletAPIInstance.checkSUIBalance(walletAddress, network);
    } else if (paymentToken === 'MEWS' && window.walletAPIInstance && typeof window.walletAPIInstance.checkMEWSBalance === 'function') {
      balanceResult = await window.walletAPIInstance.checkMEWSBalance(walletAddress, network);
    } else if (paymentToken === 'USDC' && window.walletAPIInstance && typeof window.walletAPIInstance.checkUSDCBalance === 'function') {
      balanceResult = await window.walletAPIInstance.checkUSDCBalance(walletAddress, network);
    }
    
    // Hide loading
    if (loadingEl) loadingEl.style.display = 'none';
    
    if (balanceResult && balanceResult.success) {
      // Format balance for display
      let formattedBalance = '0';
      if (paymentToken === 'SUI') {
        formattedBalance = balanceResult.balanceInSUI !== undefined 
          ? balanceResult.balanceInSUI.toFixed(4)
          : (balanceResult.formattedBalance || '0');
      } else if (paymentToken === 'MEWS') {
        formattedBalance = balanceResult.formattedBalance || '0';
      } else if (paymentToken === 'USDC') {
        formattedBalance = balanceResult.formattedBalance || '0';
      }
      
      if (amountEl) {
        amountEl.textContent = `Balance: ${formattedBalance} ${paymentToken}`;
        amountEl.style.display = 'block';
      }
    } else {
      const errorMsg = balanceResult?.error || 'Failed to load balance';
      if (errorEl) {
        errorEl.textContent = errorMsg;
        errorEl.style.display = 'block';
      }
    }
  } catch (error) {
    // Hide loading
    if (loadingEl) loadingEl.style.display = 'none';
    
    if (errorEl) {
      errorEl.textContent = `Error: ${error.message || 'Unknown error'}`;
      errorEl.style.display = 'block';
    }
    log.error('TOURNAMENT CREATION', 'Error loading payment token balance', error);
  }
}

/**
 * Load badge discount
 */
async function loadBadgeDiscount(walletAddress, session) {
  try {
    const API_BASE_URL = window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api');
    const response = await fetch(`${API_BASE_URL}/badges/${walletAddress}`);
    if (session !== tournamentCreationSession) return;
    if (response.ok) {
      const data = await response.json();
      if (session !== tournamentCreationSession) return;
      if (data.success && data.badge) {
        // Get discount from badge tier
        const tier = data.badge.tier || 'none';
        const discounts = {
          none: 0,
          bronze: 5,
          silver: 10,
          gold: 15,
          platinum: 20,
          legendary: 25,
        };
        wizardState.badgeDiscount = discounts[tier] || 0;
        log.info('TOURNAMENT CREATION', 'Badge discount loaded', { tier, discount: wizardState.badgeDiscount });
      }
    }
  } catch (error) {
    log.error('TOURNAMENT CREATION', 'Failed to load badge discount', error);
  }
}

/**
 * Calculate reward cost
 */
async function calculateRewardCost() {
  if (!wizardState.tournamentData.rewardConfig) {
    wizardState.rewardCost = null;
    return;
  }
  await badgeDiscountLoad;

  try {
    const API_BASE_URL = window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api');
    const walletAddress = getWalletAddress();
    
    const response = await fetch(`${API_BASE_URL}/tournaments/calculate-reward-cost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rewardConfig: wizardState.tournamentData.rewardConfig,
        playerAddress: walletAddress,
        badgeDiscount: wizardState.badgeDiscount,
      }),
    });

    if (response.ok) {
      const data = await response.json();
      if (data.success && data.cost) {
        wizardState.rewardCost = data.cost;
        log.info('TOURNAMENT CREATION', 'Reward cost calculated', wizardState.rewardCost);
        paintRunningTotal();
      }
    }
  } catch (error) {
    log.error('TOURNAMENT CREATION', 'Failed to calculate reward cost', error);
  }
}

/**
 * Get wallet address
 */
function getWalletAddress() {
  if (typeof window !== 'undefined' && window.walletAddress) {
    return window.walletAddress;
  }
  if (typeof window !== 'undefined' && window.WalletService && window.WalletService.getAddress) {
    return window.WalletService.getAddress();
  }
  return null;
}

/**
 * Navigation functions (exposed globally)
 */
window.tournamentCreationNextStep = async function() {
  saveCurrentStepData();
  if (!validateCurrentStep()) {
    return;
  }

  if (wizardState.currentStep === 3 && isCustomRewards()) {
    await calculateRewardCost();
  }

  if (wizardState.currentStep < wizardState.totalSteps) {
    renderStep(wizardState.currentStep + 1);
  }
};

window.tournamentCreationGoToStep = function(step) {
  const target = Number(step);
  if (!Number.isFinite(target) || target < 1 || target >= wizardState.currentStep) return;
  saveCurrentStepData();
  renderStep(target);
};

/**
 * Save data from current step before navigation
 */
function saveCurrentStepData() {
  if (wizardState.currentStep === 2) {
    const startInput = document.getElementById('tournamentStartTimeInput');
    const endInput = document.getElementById('tournamentEndTimeInput');
    const feeInput = document.getElementById('tournamentEntryFeeInput');
    if (startInput && startInput.value) {
      wizardState.tournamentData.startTime = new Date(startInput.value).getTime();
    }
    if (endInput && endInput.value) {
      wizardState.tournamentData.endTime = new Date(endInput.value).getTime();
    }
    if (feeInput) {
      wizardState.tournamentData.entryFeeTickets = parseInt(feeInput.value, 10) || 1;
    }
  }
  if (wizardState.currentStep === 3) {
    readAnteFromDom();
  }
}

window.tournamentCreationPreviousStep = function() {
  // Save current step data before going back
  saveCurrentStepData();
  
  if (wizardState.currentStep > 1) {
    renderStep(wizardState.currentStep - 1);
  }
};

/**
 * Validate current step
 */
function validateCurrentStep() {
  const data = wizardState.tournamentData;
  
  switch (wizardState.currentStep) {
    case 1:
      if (!data.name || data.name.trim().length === 0) {
        showError('Please enter a tournament name');
        return false;
      }
      if (data.name.length > 100) {
        showError('Tournament name must be 100 characters or less');
        return false;
      }
      if (!data.category) {
        showError('Please select a tournament category');
        return false;
      }
      break;
    case 2:
      if (!data.startTime || !data.endTime) {
        showError('Please set both start and end times');
        return false;
      }
      if (data.endTime <= data.startTime) {
        showError('End time must be after start time');
        return false;
      }
      if (data.startTime <= Date.now()) {
        showError('Start time must be in the future');
        return false;
      }
      if (data.endTime - data.startTime > 30 * 24 * 60 * 60 * 1000) {
        showError('A tournament can run for at most 30 days');
        return false;
      }
      if (!data.entryFeeTickets || data.entryFeeTickets < 1) {
        showError('Entry fee must be at least 1 ticket');
        return false;
      }
      break;
    case 3:
      if (data.startingAnteUSDCents < 0) {
        showError('Starting ante cannot be negative');
        return false;
      }
      if (isCustomRewards()) {
        const split = data.rewardConfig.poolDistribution || [];
        const sum = split.reduce((total, pct) => total + Number(pct || 0), 0);
        if (sum !== 100) {
          showError(`MEWS split must total 100%. It is ${sum}%.`);
          return false;
        }
      }
      break;
    case 4:
      break;
  }

  hideError();
  return true;
}

/**
 * Show error message
 */
function showError(message) {
  wizardState.error = message;
  const errorDiv = document.getElementById('tournamentCreationError');
  if (errorDiv) {
    errorDiv.textContent = message;
    errorDiv.style.display = 'block';
  }
}

/**
 * Hide error message
 */
function hideError() {
  wizardState.error = null;
  const errorDiv = document.getElementById('tournamentCreationError');
  if (errorDiv) {
    errorDiv.style.display = 'none';
  }
}

/**
 * Select category
 */
window.selectTournamentCategory = function(category) {
  wizardState.tournamentData.category = category;
  document.querySelectorAll('.tournament-creation-category-card').forEach((card) => {
    card.classList.toggle('selected', card.getAttribute('data-category') === category);
  });
};

/**
 * Select default rewards
 */
window.selectDefaultRewards = function() {
  // Set rewardConfig to null to indicate default rewards (not editable by users)
  wizardState.tournamentData.rewardConfig = null;
  wizardState.rewardCost = null;
  renderRewardsStep();
  
  // Load and render default rewards preview after a short delay to ensure DOM is ready
  setTimeout(() => {
    loadAndRenderDefaultRewardsPreview();
  }, 100);
};

/**
 * Select custom rewards
 */
window.selectCustomRewards = function() {
  if (!wizardState.tournamentData.rewardConfig) {
    wizardState.tournamentData.rewardConfig = {
      rewardDepth: 10,
      poolDepth: 3,
      poolDistribution: [50, 30, 20],
      poolSource: 0,
      itemRewards: {},
      _isDefault: false, // Mark as custom
    };
  } else {
    // Mark existing config as custom (no longer default)
    wizardState.tournamentData.rewardConfig._isDefault = false;
  }
  renderRewardsStep();
};

/**
 * Update reward depth
 */
window.updateRewardDepth = function(depth) {
  if (!wizardState.tournamentData.rewardConfig) return;
  wizardState.tournamentData.rewardConfig.rewardDepth = parseInt(depth) || 10;
  renderRewardsStep();
};

/**
 * Update pool depth
 */
window.updatePoolDepth = function(depth) {
  if (!wizardState.tournamentData.rewardConfig) return;
  const newDepth = parseInt(depth) || 3;
  wizardState.tournamentData.rewardConfig.poolDepth = newDepth;
  
  // Adjust pool distribution array
  const currentDist = wizardState.tournamentData.rewardConfig.poolDistribution || [];
  if (newDepth > currentDist.length) {
    // Add default percentages
    const defaultPct = Math.floor(100 / newDepth);
    const remainder = 100 - (defaultPct * newDepth);
    wizardState.tournamentData.rewardConfig.poolDistribution = Array.from({ length: newDepth }, (_, i) => 
      i === 0 ? defaultPct + remainder : defaultPct
    );
  } else if (newDepth < currentDist.length) {
    // Remove excess
    wizardState.tournamentData.rewardConfig.poolDistribution = currentDist.slice(0, newDepth);
    // Re-normalize to 100%
    const sum = wizardState.tournamentData.rewardConfig.poolDistribution.reduce((a, b) => a + b, 0);
    wizardState.tournamentData.rewardConfig.poolDistribution = wizardState.tournamentData.rewardConfig.poolDistribution.map(p => 
      Math.round((p / sum) * 100)
    );
  }
  
  renderRewardsStep();
};

/**
 * Update pool distribution
 */
window.updatePoolDistribution = function(rank, value) {
  if (!wizardState.tournamentData.rewardConfig) return;
  const idx = rank - 1;
  wizardState.tournamentData.rewardConfig.poolDistribution[idx] = parseInt(value) || 0;
  renderRewardsStep();
};

// Store current rank for item selector
let currentItemSelectorRank = null;

/**
 * Show item selector modal
 */
window.showItemSelector = function(rank) {
  currentItemSelectorRank = rank;
  const modal = document.getElementById('itemSelectorModal');
  if (!modal) return;
  
  // Reset form
  const itemSelect = document.getElementById('itemSelectorItem');
  const levelSelect = document.getElementById('itemSelectorLevel');
  const quantityInput = document.getElementById('itemSelectorQuantity');
  const confirmBtn = document.getElementById('confirmAddItemBtn');
  
  if (itemSelect) itemSelect.value = '';
  if (levelSelect) {
    levelSelect.innerHTML = '<option value="">Select item first...</option>';
    levelSelect.disabled = true;
  }
  if (quantityInput) quantityInput.value = '1';
  if (confirmBtn) confirmBtn.disabled = true;
  
  // Show modal
  modal.style.display = 'flex';
  
  // Attach event listeners
  if (itemSelect) {
    itemSelect.onchange = function() {
      updateLevelOptions();
      updateConfirmButton();
    };
  }
  if (levelSelect) {
    levelSelect.onchange = updateConfirmButton;
  }
  if (quantityInput) {
    quantityInput.oninput = updateConfirmButton;
  }
};

/**
 * Update level options based on selected item
 */
function updateLevelOptions() {
  const itemSelect = document.getElementById('itemSelectorItem');
  const levelSelect = document.getElementById('itemSelectorLevel');
  
  if (!itemSelect || !levelSelect) return;
  
  const selectedItemId = itemSelect.value;
  if (!selectedItemId) {
    levelSelect.innerHTML = '<option value="">Select item first...</option>';
    levelSelect.disabled = true;
    return;
  }
  
  const item = AVAILABLE_ITEMS.find(i => i.id === selectedItemId);
  if (!item) {
    levelSelect.innerHTML = '<option value="">Select item first...</option>';
    levelSelect.disabled = true;
    return;
  }
  
  // Populate level options
  levelSelect.innerHTML = item.levels.map(level => 
    `<option value="${level}">Level ${level}</option>`
  ).join('');
  levelSelect.disabled = false;
}

/**
 * Update confirm button state
 */
function updateConfirmButton() {
  const itemSelect = document.getElementById('itemSelectorItem');
  const levelSelect = document.getElementById('itemSelectorLevel');
  const quantityInput = document.getElementById('itemSelectorQuantity');
  const confirmBtn = document.getElementById('confirmAddItemBtn');
  
  if (!confirmBtn) return;
  
  const hasItem = itemSelect && itemSelect.value;
  const hasLevel = levelSelect && levelSelect.value && !levelSelect.disabled;
  const hasQuantity = quantityInput && quantityInput.value && parseInt(quantityInput.value) > 0;
  
  confirmBtn.disabled = !(hasItem && hasLevel && hasQuantity);
}

/**
 * Close item selector modal
 */
window.closeItemSelector = function() {
  const modal = document.getElementById('itemSelectorModal');
  if (modal) {
    modal.style.display = 'none';
  }
  currentItemSelectorRank = null;
};

/**
 * Confirm and add item
 */
window.confirmAddItem = function() {
  if (currentItemSelectorRank === null) return;
  
  const itemSelect = document.getElementById('itemSelectorItem');
  const levelSelect = document.getElementById('itemSelectorLevel');
  const quantityInput = document.getElementById('itemSelectorQuantity');
  
  if (!itemSelect || !levelSelect || !quantityInput) return;
  
  const itemId = itemSelect.value;
  const level = parseInt(levelSelect.value);
  const quantity = parseInt(quantityInput.value);
  
  if (!itemId || !level || !quantity || quantity < 1) return;
  
  if (!wizardState.tournamentData.rewardConfig) return;
  if (!wizardState.tournamentData.rewardConfig.itemRewards) {
    wizardState.tournamentData.rewardConfig.itemRewards = {};
  }
  if (!wizardState.tournamentData.rewardConfig.itemRewards[currentItemSelectorRank]) {
    wizardState.tournamentData.rewardConfig.itemRewards[currentItemSelectorRank] = [];
  }
  
  wizardState.tournamentData.rewardConfig.itemRewards[currentItemSelectorRank].push({
    itemId,
    level,
    quantity,
  });
  
  closeItemSelector();
  renderRewardsStep();
  calculateRewardCost();
};

/**
 * Remove item from rank
 */
window.removeItemFromRank = function(rank, index) {
  if (!wizardState.tournamentData.rewardConfig || !wizardState.tournamentData.rewardConfig.itemRewards) return;
  if (wizardState.tournamentData.rewardConfig.itemRewards[rank]) {
    wizardState.tournamentData.rewardConfig.itemRewards[rank].splice(index, 1);
    renderRewardsStep();
    calculateRewardCost();
  }
};

/**
 * Add a random item to a specific rank
 */
window.addRandomItemToRank = function(rank) {
  if (!wizardState.tournamentData.rewardConfig) return;
  
  // Get the selected level from the dropdown
  const levelSelect = document.getElementById('randomItemLevelSelect');
  const selectedLevel = levelSelect ? parseInt(levelSelect.value) : wizardState.randomItemLevel || 1;
  
  // Update wizard state with selected level
  wizardState.randomItemLevel = selectedLevel;
  
  // Get items that have 3 levels (exclude special items)
  const randomItems = getRandomizableItems();
  const randomItem = randomItems[Math.floor(Math.random() * randomItems.length)];
  
  // Initialize itemRewards if needed
  if (!wizardState.tournamentData.rewardConfig.itemRewards) {
    wizardState.tournamentData.rewardConfig.itemRewards = {};
  }
  if (!wizardState.tournamentData.rewardConfig.itemRewards[rank]) {
    wizardState.tournamentData.rewardConfig.itemRewards[rank] = [];
  }
  
  // Add the random item
  wizardState.tournamentData.rewardConfig.itemRewards[rank].push({
    itemId: randomItem,
    level: selectedLevel,
    quantity: 1,
  });
  
  renderRewardsStep();
  calculateRewardCost();
};

/**
 * Randomize all items in custom rewards
 */
window.randomizeAllItems = function() {
  if (!wizardState.tournamentData.rewardConfig) return;
  
  // Get the selected level from the dropdown
  const levelSelect = document.getElementById('randomItemLevelSelect');
  const selectedLevel = levelSelect ? parseInt(levelSelect.value) : wizardState.randomItemLevel || 1;
  
  // Update wizard state with selected level
  wizardState.randomItemLevel = selectedLevel;
  
  // Get items that have 3 levels (exclude special items)
  const randomItems = getRandomizableItems();
  const getRandomItem = () => randomItems[Math.floor(Math.random() * randomItems.length)];
  
  const rewardDepth = wizardState.tournamentData.rewardConfig.rewardDepth || 10;
  const itemRewards = {};
  
  // Generate random items for each rank (all ranks get random items only)
  for (let rank = 1; rank <= rewardDepth; rank++) {
    // All ranks get random items at the selected level
    itemRewards[rank] = [
      { itemId: getRandomItem(), level: selectedLevel, quantity: 1 }
    ];
  }
  
  wizardState.tournamentData.rewardConfig.itemRewards = itemRewards;
  renderRewardsStep();
  calculateRewardCost();
};

/**
 * Handle tournament creation
 */
async function handleCreateTournament() {
  if (!validateCurrentStep()) {
    return;
  }
  const scheduleSpan = wizardState.tournamentData.endTime - wizardState.tournamentData.startTime;
  if (!(scheduleSpan > 0) || scheduleSpan > 30 * 24 * 60 * 60 * 1000) {
    showError('A tournament can run for at most 30 days');
    return;
  }

  const nextBtn = document.getElementById('tournamentCreationNextBtn');
  const originalText = nextBtn ? nextBtn.textContent : 'Pay & Create Tournament';
  if (nextBtn) {
    nextBtn.textContent = 'Processing…';
    nextBtn.classList.add('tournament-creation-btn-loading');
    nextBtn.disabled = true;
  }

  wizardState.loading = true;
  hideError();

  try {
    await badgeDiscountLoad;
    const API_BASE_URL = window.GameApi ? window.GameApi.getBaseUrl() : (window.GAME_CONFIG?.GAME_BACKEND_URL || window.GAME_CONFIG?.API_BASE_URL || 'http://localhost:3001/api');
    const walletAddress = getWalletAddress();

    if (!walletAddress) {
      showError('Please connect your wallet');
      wizardState.loading = false;
      return;
    }

    // Calculate final reward cost if needed
    if (wizardState.tournamentData.rewardConfig && !wizardState.rewardCost) {
      await calculateRewardCost();
    }

    // Build tournament creation request
    // NOTE: Backend uses its configured network (testnet) for payments, just like the store
    // No need to pass network - backend will use testnet MEWS for balance checks
    const requestBody = {
      name: wizardState.tournamentData.name,
      category: wizardState.tournamentData.category,
      startTime: wizardState.tournamentData.startTime,
      endTime: wizardState.tournamentData.endTime,
      entryFeeTickets: wizardState.tournamentData.entryFeeTickets,
      rewardConfig: wizardState.tournamentData.rewardConfig,
      startingAnteUSDCents: wizardState.tournamentData.startingAnteUSDCents,
      startingAnteToken: 'MEWS',
      paymentToken: wizardState.tournamentData.paymentToken,
      playerAddress: walletAddress,
      badgeDiscount: wizardState.badgeDiscount,
    };

    log.info('TOURNAMENT CREATION', 'Creating tournament', requestBody);

    // Step 1: Build player payment via backend (player approves creation + ante + custom rewards)
    const buildPaymentBody = {
      playerAddress: walletAddress,
      paymentToken: wizardState.tournamentData.paymentToken,
      startingAnteUSDCents: wizardState.tournamentData.startingAnteUSDCents || 0,
      rewardConfig: wizardState.tournamentData.rewardConfig || null,
      badgeDiscount: wizardState.badgeDiscount,
    };

    log.info('TOURNAMENT CREATION', 'Building payment', buildPaymentBody);

    const buildPaymentResponse = await fetch(`${API_BASE_URL}/tournaments/build-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPaymentBody),
    });

    if (!buildPaymentResponse.ok) {
      const errorData = await buildPaymentResponse.json().catch(() => ({}));
      throw new Error(errorData.error || `Failed to build tournament payment: ${buildPaymentResponse.status}`);
    }

    const buildPaymentData = await buildPaymentResponse.json();
    if (!buildPaymentData.success) {
      throw new Error(buildPaymentData.error || 'Failed to build tournament payment');
    }

    // If payment is required, ask player to sign and execute the transaction
    const paymentTransactions = Array.isArray(buildPaymentData.transactionsBase64) && buildPaymentData.transactionsBase64.length
      ? buildPaymentData.transactionsBase64
      : (buildPaymentData.transactionBytesBase64 ? [buildPaymentData.transactionBytesBase64] : []);
    if (buildPaymentData.requiresPayment && paymentTransactions.length) {
      log.info('TOURNAMENT CREATION', 'Signing payment transaction', {
        paymentToken: buildPaymentData.paymentToken,
        payment: buildPaymentData.payment,
        legs: buildPaymentData.paymentLegs,
        count: paymentTransactions.length,
      });
      for (let i = 0; i < paymentTransactions.length; i++) {
        try {
          await signAndExecuteTransaction(paymentTransactions[i]);
        } catch (signError) {
          const leg = Array.isArray(buildPaymentData.paymentLegs) ? buildPaymentData.paymentLegs[i] : null;
          const which = leg ? `${leg.purpose} in ${leg.token}` : `payment ${i + 1}`;
          if (i > 0) {
            throw new Error(`An earlier payment was sent, but ${which} failed: ${signError.message || signError}`);
          }
          throw new Error(`${which} failed: ${signError.message || signError}`);
        }
      }
    } else {
      log.info('TOURNAMENT CREATION', 'No payment required for tournament creation', {
        payment: buildPaymentData.payment,
      });
    }

    // Step 2: Call backend create route (admin signs via Channel; no further player signing)
    const response = await fetch(`${API_BASE_URL}/tournaments/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.error || `Failed to create tournament: ${response.status}`);
    }

    const data = await response.json();

    if (!data.success || !data.digest) {
      throw new Error(data.error || 'Failed to create tournament');
    }

    log.info('TOURNAMENT CREATION', 'Tournament created via channel', { digest: data.digest });

    // Reload tournament list the same way as preload (invalidate cache + load)
    if (typeof window !== 'undefined' && typeof window.reloadTournamentLists === 'function') {
      window.__prefetchedTournaments = null;
      window.__prefetchedMyTournaments = null;
      setTimeout(() => {
        window.reloadTournamentLists();
      }, 1500);
    }

    wizardState.creationSuccess = true;
    showSuccessMessage(data);

  } catch (error) {
    log.error('TOURNAMENT CREATION', 'Failed to create tournament', error);
    showError(error.message || 'Failed to create tournament');
  } finally {
    wizardState.loading = false;
    if (nextBtn) {
      nextBtn.textContent = originalText;
      nextBtn.classList.remove('tournament-creation-btn-loading');
      nextBtn.disabled = false;
    }
  }
}

/**
 * Sign and execute transaction
 */
async function signAndExecuteTransaction(transactionBytes, gasEstimate) {
  // Use walletAPIInstance (same pattern as store purchase flow)
  if (typeof window !== 'undefined' && window.walletAPIInstance && window.walletAPIInstance.signAndExecuteTransaction) {
    log.info('TOURNAMENT CREATION', 'Signing transaction with walletAPIInstance');
    const result = await window.walletAPIInstance.signAndExecuteTransaction(transactionBytes);
    
    if (result && result.digest) {
      log.info('TOURNAMENT CREATION', 'Transaction signed successfully', { digest: result.digest });
      return result;
    } else {
      throw new Error('Transaction failed: ' + (result?.error || 'Unknown error'));
    }
  }
  
  // Fallback: use WalletService if available
  if (typeof window !== 'undefined' && window.WalletService && window.WalletService.signAndExecuteTransaction) {
    log.info('TOURNAMENT CREATION', 'Signing transaction with WalletService');
    return await window.WalletService.signAndExecuteTransaction(transactionBytes, gasEstimate);
  }
  
  // Fallback: use Sui wallet adapter if available
  if (typeof window !== 'undefined' && window.suiWallet) {
    log.info('TOURNAMENT CREATION', 'Signing transaction with suiWallet');
    const txBytes = Uint8Array.from(atob(transactionBytes), c => c.charCodeAt(0));
    const result = await window.suiWallet.signAndExecuteTransaction({
      transaction: txBytes,
      options: {
        showEffects: true,
        showEvents: true,
      },
    });
    return result;
  }

  throw new Error('Wallet service not available. Please connect your wallet.');
}

/**
 * Show success message
 */
function showSuccessMessage(data) {
  const stepContent = document.getElementById('tournamentCreationStepContent');
  if (stepContent) {
    const digestLine = data.digest
      ? `<p><strong>Transaction:</strong> <code class="tournament-creation-digest">${data.digest.slice(0, 16)}...</code></p>`
      : '';
    stepContent.innerHTML = `
      <div class="tournament-creation-success">
        <h3>✅ Tournament Created!</h3>
        <p>Your tournament has been created successfully!</p>
        <p><strong>Name:</strong> ${wizardState.tournamentData.name}</p>
        <p><strong>Total Paid:</strong> $${data.payment?.totalUSD?.toFixed(2) || '0.00'}</p>
        ${digestLine}
        <div class="tournament-creation-success-actions">
          <button class="tournament-creation-btn primary" onclick="closeTournamentCreation()">Close</button>
        </div>
      </div>
    `;
  }

  // Hide navigation buttons
  const nextBtn = document.getElementById('tournamentCreationNextBtn');
  const backBtn = document.getElementById('tournamentCreationBackBtn');
  if (nextBtn) nextBtn.style.display = 'none';
  if (backBtn) backBtn.style.display = 'none';
}

/**
 * Close tournament creation modal
 */
window.closeTournamentCreation = function() {
  tournamentCreationSession += 1;
  if (wizardState.creationSuccess && typeof window.reloadTournamentLists === 'function') {
    window.__prefetchedTournaments = null;
    window.__prefetchedMyTournaments = null;
    window.reloadTournamentLists();
    wizardState.creationSuccess = false;
  }
  const modal = document.getElementById('tournamentCreationModal');
  if (modal) {
    modal.remove();
  }
};

// Export for use in other modules (also set immediately after function declaration to prevent race conditions)
if (typeof window !== 'undefined') {
  // Function is already assigned above, but ensure it's set here too for consistency
  if (!window.showTournamentCreation) {
    window.showTournamentCreation = showTournamentCreation;
  }
  window.TournamentCreationModal = {
    show: showTournamentCreation,
    close: closeTournamentCreation,
  };
}

