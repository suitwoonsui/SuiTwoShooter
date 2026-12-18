// Shared room title row. Each room passes a title and either a back button or its own actions.

function escapeRoomHeaderText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function roomHeaderBackButton(back) {
  if (!back) return '';
  const idAttr = back.id ? ` id="${escapeRoomHeaderText(back.id)}"` : '';
  const extraClass = back.className ? ` ${back.className}` : '';
  const onclick = back.onclick ? ` onclick="${escapeRoomHeaderText(back.onclick)}"` : '';
  return `<button type="button" class="menu-btn room-header-back${extraClass}"${idAttr}${onclick}><span class="btn-icon">←</span> ${escapeRoomHeaderText(back.label || 'Back')}</button>`;
}

function roomHeaderHtml(options) {
  const opts = options || {};
  const classes = ['room-header'];
  if (opts.gold) classes.push('room-header--gold');
  if (opts.className) classes.push(opts.className);
  const titleId = opts.titleId ? ` id="${escapeRoomHeaderText(opts.titleId)}"` : '';
  const titleClass = opts.titleClass ? `room-header-title ${opts.titleClass}` : 'room-header-title';
  const titleInner = opts.titleHtml != null ? opts.titleHtml : escapeRoomHeaderText(opts.title || '');
  const actionsClass = opts.actionsClass ? `room-header-actions ${opts.actionsClass}` : 'room-header-actions';
  const actions = opts.actionsHtml != null ? opts.actionsHtml : roomHeaderBackButton(opts.back);
  const leading = opts.leadingHtml || '';
  return `<div class="${classes.join(' ')}">${leading}<h2${titleId} class="${titleClass}">${titleInner}</h2><div class="${actionsClass}">${actions}</div></div>`;
}

window.roomHeaderHtml = roomHeaderHtml;
