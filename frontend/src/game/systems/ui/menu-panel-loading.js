// ==========================================
// MENU PANEL LOADING — single overlay for main-menu panels
// ==========================================
// Settings, How to Play, Leaderboard, Tournaments, Store, Sound Test share one
// loading-modal instance (distinct from LoadingManager.gameDataLoadingModal and
// game start loading).

const MENU_PANEL_LOADING_MODAL_ID = 'menuPanelLoadingModal';

const MenuPanelLoading = {
  /**
   * @param {string} message
   */
  show(message = 'Loading.') {
    if (typeof showLoadingModal === 'function') {
      showLoadingModal(message, MENU_PANEL_LOADING_MODAL_ID);
    }
  },

  hide() {
    if (typeof hideLoadingModal === 'function') {
      hideLoadingModal(MENU_PANEL_LOADING_MODAL_ID);
    }
  },

  /**
   * @param {string} message
   */
  update(message) {
    if (typeof updateLoadingModalMessage === 'function') {
      updateLoadingModalMessage(message, MENU_PANEL_LOADING_MODAL_ID);
    }
  },

  /**
   * Same stacked checklist as the store loader.
   * @param {Array<{ id: string, label: string }>} steps
   * @param {{ activeIds?: string[] }} [options]
   */
  beginSteps(steps, options) {
    if (!Array.isArray(steps) || steps.length === 0) return;
    const activeIds = options && Array.isArray(options.activeIds) && options.activeIds.length
      ? options.activeIds
      : [steps[0].id];
    this.show(steps[0].label);
    if (typeof initLoadingModalStepList === 'function') {
      initLoadingModalStepList(MENU_PANEL_LOADING_MODAL_ID, steps);
    }
    if (typeof setLoadingModalStepsActive === 'function') {
      setLoadingModalStepsActive(MENU_PANEL_LOADING_MODAL_ID, activeIds);
    } else if (typeof setLoadingModalActiveStep === 'function') {
      setLoadingModalActiveStep(MENU_PANEL_LOADING_MODAL_ID, activeIds[0]);
    }
  },

  /**
   * @param {string[]} stepIds
   */
  activateSteps(stepIds) {
    if (typeof setLoadingModalStepsActive === 'function') {
      setLoadingModalStepsActive(MENU_PANEL_LOADING_MODAL_ID, stepIds);
    }
  },

  /**
   * @param {string} stepId
   */
  goToStep(stepId) {
    if (typeof setLoadingModalActiveStep === 'function') {
      setLoadingModalActiveStep(MENU_PANEL_LOADING_MODAL_ID, stepId);
    }
  },

  /**
   * @param {string} stepId
   */
  completeStep(stepId) {
    if (typeof markLoadingModalStepDone === 'function') {
      markLoadingModalStepDone(MENU_PANEL_LOADING_MODAL_ID, stepId);
    }
  },
};

if (typeof window !== 'undefined') {
  window.MenuPanelLoading = MenuPanelLoading;
  window.MENU_PANEL_LOADING_MODAL_ID = MENU_PANEL_LOADING_MODAL_ID;
}
