// ==========================================
// LOADING MODAL SYSTEM
// ==========================================
// Reusable loading modal component for displaying "loading... please wait" messages
// Can be used throughout the game for various loading states

/**
 * Show loading modal with optional custom message
 * @param {string} message - Optional custom message (default: "Loading... Please wait")
 * @param {string} id - Optional custom modal ID (default: "loadingModal")
 * @returns {HTMLElement} The modal element
 */
function clearLoadingModalStepList(modal) {
  if (!modal) return;
  modal._loadingSteps = null;
  modal._loadingDone = null;
  modal._loadingActive = null;
  const existing = modal.querySelector('.loading-modal-steps');
  if (existing) existing.remove();
}

/**
 * @param {string} [message]
 * @param {string} [id]
 * @param {{ keepSteps?: boolean }} [options] - keepSteps leaves an existing checklist in place (game-start resume).
 */
function showLoadingModal(message = 'Loading.', id = 'loadingModal', options) {
  console.log(`⏳ [LOADING MODAL] Showing loading modal: ${message}`);
  const keepSteps = !!(options && options.keepSteps);

  // Check if modal already exists
  let modal = document.getElementById(id);
  if (modal) {
    if (!keepSteps) clearLoadingModalStepList(modal);
    const messageElement = modal.querySelector('.loading-modal-message');
    if (messageElement && message && !(keepSteps && modal._loadingSteps && modal._loadingSteps.length)) {
      messageElement.textContent = message;
    }
    modal.classList.add('loading-modal-visible');
    modal.classList.remove('loading-modal-hidden');
    return modal;
  }

  // Create modal
  modal = document.createElement('div');
  modal.className = 'loading-modal loading-modal-visible';
  modal.id = id;

  modal.innerHTML = `
    <div class="loading-modal-content">
      <div class="loading-spinner-container">
        <div class="loading-spinner"></div>
      </div>
      <div class="loading-modal-message">${message}</div>
    </div>
  `;

  // Append to viewport container or body
  const viewportContainer = document.querySelector('.viewport-container');
  if (viewportContainer) {
    viewportContainer.appendChild(modal);
  } else {
    document.body.appendChild(modal);
  }

  return modal;
}

/**
 * Hide loading modal
 * @param {string} id - Optional modal ID to hide (default: "loadingModal")
 */
function hideLoadingModal(id = 'loadingModal') {
  console.log(`✅ [LOADING MODAL] Hiding loading modal: ${id}`);

  const modal = document.getElementById(id);
  if (modal) {
    modal.classList.add('loading-modal-hidden');
    modal.classList.remove('loading-modal-visible');
  }
}

/**
 * Remove loading modal from DOM (use when you're sure it won't be needed again)
 * @param {string} id - Optional modal ID to remove (default: "loadingModal")
 */
function removeLoadingModal(id = 'loadingModal') {
  console.log(`🗑️ [LOADING MODAL] Removing loading modal from DOM: ${id}`);

  const modal = document.getElementById(id);
  if (modal) {
    modal.remove();
  }
}

/**
 * Update loading modal message
 * @param {string} message - New message to display
 * @param {string} id - Optional modal ID (default: "loadingModal")
 */
function updateLoadingModalMessage(message, id = 'loadingModal') {
  const modal = document.getElementById(id);
  if (!modal) return;
  if (modal._loadingSteps && modal._loadingSteps.length) return;
  const messageElement = modal.querySelector('.loading-modal-message');
  if (messageElement) {
    messageElement.textContent = message;
  }
}

/**
 * Build a checklist-style step list under the main message (e.g. store load phases).
 * @param {string} modalId
 * @param {Array<{ id: string, label: string }>} steps
 */
function initLoadingModalStepList(modalId, steps) {
  const modal = document.getElementById(modalId);
  if (!modal || !Array.isArray(steps) || steps.length === 0) return;

  const content = modal.querySelector('.loading-modal-content');
  if (!content) return;

  modal._loadingSteps = steps.slice();
  modal._loadingDone = new Set();
  modal._loadingActive = new Set();

  const existing = content.querySelector('.loading-modal-steps');
  if (existing) existing.remove();

  const wrap = document.createElement('div');
  wrap.className = 'loading-modal-steps';
  wrap.setAttribute('aria-label', 'Loading progress');

  const ul = document.createElement('ul');
  ul.className = 'loading-modal-step-list';

  for (const s of steps) {
    const li = document.createElement('li');
    li.className = 'loading-modal-step loading-modal-step--pending';
    li.dataset.stepId = s.id;

    const marker = document.createElement('span');
    marker.className = 'loading-modal-step-marker';
    marker.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.className = 'loading-modal-step-label';
    label.textContent = s.label;

    li.appendChild(marker);
    li.appendChild(label);
    ul.appendChild(li);
  }

  wrap.appendChild(ul);
  content.appendChild(wrap);
}

/**
 * Sequential cursor: this step is the one running, earlier steps are done, later ones have not started.
 * @param {string} modalId
 * @param {string} activeStepId
 */
function setLoadingModalActiveStep(modalId, activeStepId) {
  const modal = document.getElementById(modalId);
  if (!modal || !modal._loadingSteps || !activeStepId) return;

  const order = modal._loadingSteps.map((x) => x.id);
  const activeIdx = order.indexOf(activeStepId);
  if (activeIdx < 0) return;

  modal._loadingDone = new Set(order.slice(0, activeIdx));
  modal._loadingActive = new Set([activeStepId]);
  applyLoadingModalStepVisuals(modal);
}

/**
 * Mark steps that are actually in flight. Several can be active at once.
 * Does not mark other steps done. Steps already finished stay finished.
 * @param {string} modalId
 * @param {string[]} stepIds
 */
function setLoadingModalStepsActive(modalId, stepIds) {
  const modal = document.getElementById(modalId);
  if (!modal || !modal._loadingSteps || !Array.isArray(stepIds)) return;

  const known = new Set(modal._loadingSteps.map((step) => step.id));
  if (!modal._loadingDone) modal._loadingDone = new Set();
  if (!modal._loadingActive) modal._loadingActive = new Set();

  for (const stepId of stepIds) {
    if (!known.has(stepId) || modal._loadingDone.has(stepId)) continue;
    modal._loadingActive.add(stepId);
  }
  applyLoadingModalStepVisuals(modal);
}

/**
 * Mark one step finished without changing which other steps are still running.
 * @param {string} modalId
 * @param {string} stepId
 */
function markLoadingModalStepDone(modalId, stepId) {
  const modal = document.getElementById(modalId);
  if (!modal || !modal._loadingSteps || !stepId) return;
  if (!modal._loadingSteps.some((step) => step.id === stepId)) return;

  if (!modal._loadingDone) modal._loadingDone = new Set();
  modal._loadingDone.add(stepId);
  if (modal._loadingActive) modal._loadingActive.delete(stepId);
  applyLoadingModalStepVisuals(modal);
}

function loadingHeadlineFromLabels(labels) {
  const clean = labels.map((label) => String(label || '').trim()).filter(Boolean);
  if (clean.length === 0) return '';
  if (clean.length === 1) return clean[0];
  const bodies = clean.map((label) => label.replace(/\.$/, ''));
  const lowered = bodies.map((body, index) => (
    index === 0 ? body : body.charAt(0).toLowerCase() + body.slice(1)
  ));
  if (lowered.length === 2) return `${lowered[0]}, and ${lowered[1]}.`;
  return `${lowered.slice(0, -1).join(', ')}, and ${lowered[lowered.length - 1]}.`;
}

function applyLoadingModalStepVisuals(modal) {
  const done = modal._loadingDone || new Set();
  const active = modal._loadingActive || new Set();
  const activeLabels = [];
  let lastDoneLabel = '';

  modal.querySelectorAll('.loading-modal-step').forEach((li) => {
    const id = li.dataset.stepId;
    const labelEl = li.querySelector('.loading-modal-step-label');
    const label = labelEl ? labelEl.textContent : '';
    li.classList.remove('loading-modal-step--pending', 'loading-modal-step--active', 'loading-modal-step--done');
    if (done.has(id)) {
      li.classList.add('loading-modal-step--done');
      if (label) lastDoneLabel = label;
      return;
    }
    if (active.has(id)) {
      li.classList.add('loading-modal-step--active');
      if (label) activeLabels.push(label);
      return;
    }
    li.classList.add('loading-modal-step--pending');
  });

  const messageEl = modal.querySelector('.loading-modal-message');
  const headline = loadingHeadlineFromLabels(activeLabels) || lastDoneLabel;
  if (messageEl && headline) messageEl.textContent = headline;
}

/** Short step list when re-opening an already-built store (inventory + balance + UI). */
function initStoreRefreshLoadingStepList() {
  const id = typeof window !== 'undefined' && window.MENU_PANEL_LOADING_MODAL_ID
    ? window.MENU_PANEL_LOADING_MODAL_ID
    : 'menuPanelLoadingModal';
  initLoadingModalStepList(id, [
    { id: 'refresh-inventory', label: 'Loading inventory.' },
    { id: 'refresh-balance', label: 'Loading wallet balance.' },
    { id: 'refresh-ui', label: 'Updating prices.' },
  ]);
  setLoadingModalActiveStep(id, 'refresh-inventory');
}

// Expose functions globally for use throughout the game
if (typeof window !== 'undefined') {
  window.showLoadingModal = showLoadingModal;
  window.hideLoadingModal = hideLoadingModal;
  window.removeLoadingModal = removeLoadingModal;
  window.updateLoadingModalMessage = updateLoadingModalMessage;
  window.initLoadingModalStepList = initLoadingModalStepList;
  window.setLoadingModalActiveStep = setLoadingModalActiveStep;
  window.setLoadingModalStepsActive = setLoadingModalStepsActive;
  window.markLoadingModalStepDone = markLoadingModalStepDone;
  window.initStoreRefreshLoadingStepList = initStoreRefreshLoadingStepList;
}

