// ==========================================
// Platform logger for game backend (game-owned; no platform dependency)
// ==========================================

const debugEnabled = (): boolean =>
  process.env.DEBUG_PLATFORM === 'true' ||
  process.env.DEBUG_BADGE === 'true' ||
  process.env.DEBUG_BADGE_LOOKUP === 'true';

/** Drop `undefined` so logs never show `key: undefined`. */
function sanitizeLogData(data: unknown): unknown {
  if (data == null || typeof data !== 'object' || Array.isArray(data)) return data;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = v;
  }
  return out;
}

export class PlatformLogger {
  static debug(message: string, data?: unknown): void {
    if (debugEnabled()) {
      if (data !== undefined) console.debug(`[PLATFORM] ${message}`, sanitizeLogData(data));
      else console.debug(`[PLATFORM] ${message}`);
    }
  }

  static info(message: string, data?: unknown): void {
    if (data !== undefined) console.info(`[PLATFORM] ${message}`, sanitizeLogData(data));
    else console.info(`[PLATFORM] ${message}`);
  }

  static warn(message: string, data?: unknown): void {
    if (data !== undefined) console.warn(`[PLATFORM] ${message}`, sanitizeLogData(data));
    else console.warn(`[PLATFORM] ${message}`);
  }

  static error(message: string, error?: unknown): void {
    if (error !== undefined) console.error(`[PLATFORM] ${message}`, sanitizeLogData(error));
    else console.error(`[PLATFORM] ${message}`);
  }

  static transaction(message: string, data?: unknown): void {
    if (data !== undefined) console.info(`[PLATFORM TX] ${message}`, sanitizeLogData(data));
    else console.info(`[PLATFORM TX] ${message}`);
  }

  static isDebugEnabled(): boolean {
    return debugEnabled();
  }
}
