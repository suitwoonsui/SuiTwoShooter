// ==========================================
// Game backend: contract IDs from file (CONTRACT_CONFIG_PATH or config/contracts.<network>.json).
// A matching process.env value wins, so an onboarded .env replaces stale IDs in the JSON file.
// ==========================================

/** True for keys that must come from the contract JSON only (no process.env override). */
export function isContractIdConfigKey(key: string): boolean {
  if (!key) return false;
  if (key.startsWith('CORRIDOR_') || key.startsWith('OLD_CORRIDOR_')) return true;
  if (key.includes('_CORRIDOR_')) return true;
  if (/_OBJECT_ID|_PACKAGE_ID|_POLICY_ID|REGISTRY_ID|SYSTEM_OBJECT|_CAP_ID|_CAP_OBJECT/i.test(key)) return true;
  return false;
}

import path from 'path';
import fs from 'fs';

export type SuiNetwork = 'testnet' | 'mainnet' | 'devnet';

export type ContractConfigRaw = Record<string, string>;

let cached: { network: SuiNetwork; data: ContractConfigRaw } | null = null;

/**
 * Load config from file. Resolution order:
 * 1. CONTRACT_CONFIG_PATH if set (absolute or relative to cwd)
 * 2. config/contracts.<network>.json relative to __dirname (source config dir)
 * 3. config/contracts.<network>.json relative to process.cwd() (so Next.js dev finds it when cwd is backend)
 * Returns {} if no file found.
 */
export function loadContractConfigFile(network: SuiNetwork): ContractConfigRaw {
  const configDir = path.resolve(__dirname);
  const explicitPath = process.env.CONTRACT_CONFIG_PATH?.trim();
  if (explicitPath) {
    const p = path.isAbsolute(explicitPath) ? explicitPath : path.resolve(process.cwd(), explicitPath);
    if (fs.existsSync(p)) {
      try {
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        return typeof raw === 'object' && raw !== null ? flattenToStringValues(raw) : {};
      } catch {
        return {};
      }
    }
    return {};
  }
  const candidatesFor = (n: SuiNetwork) => [
    path.join(configDir, `contracts.${n}.json`),
    path.join(process.cwd(), 'config', `contracts.${n}.json`),
  ];

  const tryLoad = (n: SuiNetwork): ContractConfigRaw | null => {
    for (const filePath of candidatesFor(n)) {
      if (fs.existsSync(filePath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          return typeof raw === 'object' && raw !== null ? flattenToStringValues(raw) : {};
        } catch {
          return {};
        }
      }
    }
    return null;
  };

  // Primary: requested network
  const primary = tryLoad(network);
  if (primary != null) return primary;

  // Fallback: some deployments only include testnet config; avoid hard-failing platform identity
  // (corridor cap IDs) when SUI_NETWORK is set incorrectly.
  if (network !== 'testnet') {
    const fallback = tryLoad('testnet');
    if (fallback != null) return fallback;
  }

  return {};
}

function flattenToStringValues(obj: Record<string, unknown>): ContractConfigRaw {
  const out: ContractConfigRaw = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v != null && typeof v === 'string') out[k] = v;
  }
  return out;
}

/**
 * File values, then process.env. Env wins for every key it sets, including object IDs
 * that exist only in .env (for example ECOSYSTEM_OBJECT_ID_TESTNET).
 */
export function getContractConfig(network: SuiNetwork): ContractConfigRaw {
  if (cached && cached.network === network) return cached.data;
  const file = loadContractConfigFile(network);
  const merged: ContractConfigRaw = { ...file };
  const keys = new Set([...Object.keys(file), ...Object.keys(process.env)]);
  for (const key of keys) {
    const envVal = process.env[key];
    if (envVal == null || envVal.trim() === '') continue;
    if (!(key in file) && !isContractIdConfigKey(key)) continue;
    merged[key] = envVal.trim();
  }
  cached = { network, data: merged };
  return merged;
}

export function pick(config: ContractConfigRaw, ...keys: string[]): string {
  for (const k of keys) {
    const v = config[k]?.trim();
    if (v) return v;
  }
  return '';
}

/** `_TESTNET` or `_MAINNET` — keep contract keys network-scoped for a clean mainnet split. */
export function networkConfigSuffix(network: SuiNetwork): '_TESTNET' | '_MAINNET' {
  return network === 'mainnet' ? '_MAINNET' : '_TESTNET';
}

/**
 * Resolve base keys with the active network suffix only (no bare-key fallback).
 * e.g. pickNetworked(cfg, 'testnet', 'ECOSYSTEM_OBJECT_ID') → ECOSYSTEM_OBJECT_ID_TESTNET
 */
export function pickNetworked(
  config: ContractConfigRaw,
  network: SuiNetwork,
  ...baseKeys: string[]
): string {
  const suffix = networkConfigSuffix(network);
  return pick(config, ...baseKeys.map((k) => `${k}${suffix}`));
}

/** Same as pickNetworked but for process.env (suffixed keys only). */
export function envNetworked(network: SuiNetwork, ...baseKeys: string[]): string {
  const suffix = networkConfigSuffix(network);
  for (const base of baseKeys) {
    const v = process.env[`${base}${suffix}`]?.trim();
    if (v) return v;
  }
  return '';
}
