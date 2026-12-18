// ==========================================
// App default reward config (Helm).
// Copied onto each new Station event as rewardConfig. Not the retired sustain registry.
// ==========================================

import { platformSetConfigKey } from '@/lib/services/platform/app-config/platform-app-config';
import { getSystemDefaultRewards, type DefaultRewardConfig } from '@/lib/services/tournament/rewards-config/default-rewards-constants';

export const DEFAULT_REWARD_CONFIG_KEY = 'default_reward_config';

export type StoredDefaultRewardConfig = {
  rewardDepth: number;
  poolDepth: number;
  poolDistribution: number[];
  poolSource: number;
  itemRewards: Record<number, Array<{ itemId: string; level: number; quantity: number }>>;
};

export function normalizeDefaultRewardConfig(input: {
  rewardDepth?: number;
  poolDepth?: number;
  poolDistribution?: number[];
  poolSource?: number;
  itemRewards?: Record<number, Array<{ itemId: string; level?: number; quantity?: number }>>;
}): StoredDefaultRewardConfig {
  const rewardDepth = Number(input?.rewardDepth ?? 10);
  const poolDepth = Number(input?.poolDepth ?? 3);
  const poolDistribution = Array.isArray(input?.poolDistribution)
    ? input.poolDistribution.map((n) => Number(n ?? 0))
    : [50, 30, 20];
  const poolSource = Number(input?.poolSource ?? 0);
  const itemRewardsRaw = input?.itemRewards && typeof input.itemRewards === 'object' ? input.itemRewards : {};
  const itemRewards: StoredDefaultRewardConfig['itemRewards'] = {};
  for (const [rankKey, list] of Object.entries(itemRewardsRaw)) {
    const rank = Number(rankKey);
    if (!Number.isFinite(rank) || rank <= 0 || !Array.isArray(list)) continue;
    itemRewards[rank] = list
      .filter((i) => i && typeof i === 'object')
      .map((i) => ({
        itemId: String(i.itemId ?? ''),
        level: Math.max(1, Number(i.level ?? 1)),
        quantity: Math.max(1, Number(i.quantity ?? 1)),
      }))
      .filter((i) => i.itemId.length > 0);
  }
  return {
    rewardDepth: Math.max(1, Math.min(255, rewardDepth)),
    poolDepth: Math.max(1, Math.min(255, poolDepth)),
    poolDistribution,
    poolSource,
    itemRewards,
  };
}

function decodeHelmValue(raw: string): StoredDefaultRewardConfig | null {
  try {
    const text = Buffer.from(raw, 'base64').toString('utf8');
    const parsed = JSON.parse(text) as StoredDefaultRewardConfig;
    if (!parsed || typeof parsed !== 'object') return null;
    return normalizeDefaultRewardConfig(parsed);
  } catch {
    return null;
  }
}

export function parseDefaultRewardConfigFromHelmValue(raw: unknown): StoredDefaultRewardConfig | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return decodeHelmValue(raw.trim());
}

export async function readDefaultRewardConfig(): Promise<{ config: StoredDefaultRewardConfig | null; source: 'helm' | 'code' }> {
  try {
    const { fetchPlatformAppConfig } = await import('@/lib/services/platform/app-config/platform-app-config');
    const app = await fetchPlatformAppConfig();
    if (app?.defaultRewardConfig) {
      return { config: app.defaultRewardConfig, source: 'helm' };
    }
  } catch {
    // Helm unavailable: caller uses code defaults.
  }
  return { config: null, source: 'code' };
}

export async function writeDefaultRewardConfig(
  config: Parameters<typeof normalizeDefaultRewardConfig>[0]
): Promise<{ success: boolean; digest?: string; error?: string; config: StoredDefaultRewardConfig }> {
  const normalized = normalizeDefaultRewardConfig(config);
  const valueBase64 = Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64');
  const result = await platformSetConfigKey(DEFAULT_REWARD_CONFIG_KEY, valueBase64);
  return { ...result, config: normalized };
}

export function codeDefaultRewardConfig(): DefaultRewardConfig {
  return getSystemDefaultRewards();
}
