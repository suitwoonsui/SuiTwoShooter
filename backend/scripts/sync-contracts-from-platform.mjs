#!/usr/bin/env node
/**
 * Copy greenfield object IDs from platform contracts.testnet.json into shooter config.
 */
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shooterPath = path.join(__dirname, '..', 'config', 'contracts.testnet.json');
const platformPath = path.resolve(
  __dirname,
  '../../../../Aqueduct Platform/backend/config/contracts.testnet.json'
);

const KEYS = [
  'CORRIDOR_CAPABILITY_OBJECT_ID_TESTNET',
  'CORRIDOR_ADMIN_CAP_OBJECT_ID_TESTNET',
  'APP_OBJECT_ID_TESTNET',
  'APP_EXECUTOR_CAP_OBJECT_ID_TESTNET',
  'STOCKROOM_CATALOG_V2_OBJECT_ID_TESTNET',
  'PROVISIONS_REGISTRY_ID_TESTNET',
  'SHARED_RESOURCE_POLICY_OBJECT_ID_TESTNET',
  'PLAYER_ACCESS_POLICY_OBJECT_ID_TESTNET',
  'INSIGNIA_STATUS_ROOT_OBJECT_ID_TESTNET',
  'INSIGNIA_CONFIG_OBJECT_ID_TESTNET',
  'ECOSYSTEM_SUITWO_APP_SHOOTER_CORRIDOR_CAPABILITY_OBJECT_ID_TESTNET',
  'ECOSYSTEM_SUITWO_APP_SHOOTER_CORRIDOR_ADMIN_CAP_ID_TESTNET',
  'ECOSYSTEM_SUITWO_APP_SHOOTER_APP_EXECUTOR_CAP_OBJECT_ID_TESTNET',
];

const shooter = JSON.parse(readFileSync(shooterPath, 'utf8'));
const platform = JSON.parse(readFileSync(platformPath, 'utf8'));

const updates = [];
for (const key of KEYS) {
  const v = platform[key]?.trim?.() || platform[key];
  if (!v || typeof v !== 'string' || !v.startsWith('0x')) continue;
  if (key.startsWith('ECOSYSTEM_SUITWO_APP_SHOOTER_')) {
    const short =
      key === 'ECOSYSTEM_SUITWO_APP_SHOOTER_CORRIDOR_CAPABILITY_OBJECT_ID_TESTNET'
        ? 'CORRIDOR_CAPABILITY_OBJECT_ID_TESTNET'
        : key === 'ECOSYSTEM_SUITWO_APP_SHOOTER_CORRIDOR_ADMIN_CAP_ID_TESTNET'
          ? 'CORRIDOR_ADMIN_CAP_OBJECT_ID_TESTNET'
          : key === 'ECOSYSTEM_SUITWO_APP_SHOOTER_APP_EXECUTOR_CAP_OBJECT_ID_TESTNET'
            ? 'APP_EXECUTOR_CAP_OBJECT_ID_TESTNET'
            : null;
    if (short && shooter[short] !== v) {
      updates.push({ key: short, from: shooter[short], to: v });
      shooter[short] = v;
    }
    continue;
  }
  if (shooter[key] !== v) {
    updates.push({ key, from: shooter[key], to: v });
    shooter[key] = v;
  }
}

writeFileSync(shooterPath, `${JSON.stringify(shooter, null, 2)}\n`, 'utf8');
console.log('Synced shooter contracts from platform:', updates.length, 'keys');
for (const u of updates) {
  console.log(`  ${u.key}: ${(u.from || '').slice(0, 14)}... -> ${u.to.slice(0, 14)}...`);
}
