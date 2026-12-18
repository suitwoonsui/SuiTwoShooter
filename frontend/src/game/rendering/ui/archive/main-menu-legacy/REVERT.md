# Main menu legacy snapshot (2026-10-28)

The live menu is the Play + Tournaments layout. This folder is the previous look.

## Put the old menu back

1. Replace the `#mainMenuOverlay` block in `apps/shooter-game/frontend/index.html` with `main-menu.html`.
2. Remove this line from `apps/shooter-game/frontend/src/game/systems/device/css-loader.js`:
   `await this.loadCSS('src/game/rendering/responsive/shared/shared-main-menu-v2.css');`
3. Copy `mobile-main-menu.css` from this folder over `apps/shooter-game/frontend/src/game/rendering/responsive/mobile-modules/mobile-main-menu.css`.

`shared-main-menu.css` in this folder matches the file that is still loaded. Leave that live file in place. The v2 stylesheet is the only menu CSS added for the new layout.

Wallet and credit scripts look for `#startGameReason` and `#menuTournamentTicketsValue` and skip them when those nodes are absent, so the old markup does not need a script revert.
