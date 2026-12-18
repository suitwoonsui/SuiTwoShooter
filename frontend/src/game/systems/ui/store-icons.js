// ==========================================
// STORE ICONS - One id, one mark
// ==========================================
// Credits and tickets are fixed ids. A catalog row cannot give them a second glyph.
// Item ids use the catalog icon, then the fallback for that id.

const STORE_FIXED_ICONS = {
  credits: '🪙',
  tickets: '🎫',
};

const STORE_ITEM_ICON_FALLBACKS = {
  extra_lives: '❤️',
  force_field: '🛡️',
  orb_level: '🔮',
  slow_time: '⏱️',
  coin_tractor_beam: '🧲',
  destroy_all: '💥',
  boss_kill_shot: '🎯',
};

function storeIconId(id) {
  const raw = String(id || '').trim().toLowerCase();
  if (!raw) return '';
  return raw.split(':')[0];
}

/**
 * @param {string} id - Balance key or item id (`credits`, `tickets`, `extra_lives`, `extra_lives:l2`)
 * @param {string} [catalogIcon] - Icon from the item catalog. Ignored for credits and tickets.
 * @returns {string}
 */
function storeIconForId(id, catalogIcon) {
  const key = storeIconId(id);
  if (STORE_FIXED_ICONS[key]) return STORE_FIXED_ICONS[key];
  const fromCatalog = typeof catalogIcon === 'string' ? catalogIcon.trim() : '';
  if (fromCatalog) return fromCatalog;
  return STORE_ITEM_ICON_FALLBACKS[key] || '📦';
}

const StoreIcons = {
  iconForId: storeIconForId,
  credits: STORE_FIXED_ICONS.credits,
  tickets: STORE_FIXED_ICONS.tickets,
};

if (typeof window !== 'undefined') {
  window.StoreIcons = StoreIcons;
}
