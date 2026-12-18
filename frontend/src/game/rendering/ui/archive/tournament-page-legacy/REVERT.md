# Tournaments page legacy snapshot (2026-10-28)

The live page is the rebuilt layout in `systems/ui/tournament-modal.js`, with `rendering/ui/tournament-page-v2.css` loaded after the shared panels.

## Put the old page back

1. Copy `tournament-modal.js` from this folder over `apps/shooter-game/frontend/src/game/systems/ui/tournament-modal.js`.
2. Remove this line from `apps/shooter-game/frontend/src/game/systems/device/css-loader.js`:
   `await this.loadCSS('src/game/rendering/ui/tournament-page-v2.css');`

The previous styles still live in `shared-panels.css`. This folder keeps the script that built the old page.
