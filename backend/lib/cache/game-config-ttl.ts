// Single in-process TTL for game-config / platform app-config fill.
// Override: PUBLIC_DATA_GAME_CONFIG_TTL_MS (milliseconds).

function readMsFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const PUBLIC_GAME_CONFIG_TTL_MS = readMsFromEnv(
  'PUBLIC_DATA_GAME_CONFIG_TTL_MS',
  6 * 60 * 60 * 1000
);
