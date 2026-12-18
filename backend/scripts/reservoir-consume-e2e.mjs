#!/usr/bin/env node
/**
 * Reservoir v2 consume E2E via Shooter proxy:
 * GET holdings -> POST /api/inventory/consume -> verify holdings decremented.
 */
import { readFileSync } from 'fs';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shooterBackend = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(shooterBackend, '../../..');
dotenv.config({ path: path.join(shooterBackend, '.env') });
dotenv.config({ path: path.join(workspaceRoot, 'Aqueduct Platform', 'backend', '.env') });

function loadContracts() {
  return JSON.parse(readFileSync(path.join(shooterBackend, 'config', 'contracts.testnet.json'), 'utf8'));
}

async function main() {
  const shooterBase = (process.env.SHOOTER_BACKEND_URL || 'http://localhost:3001').replace(/\/$/, '');
  const platformBase = (process.env.AQUEDUCT_BACKEND_URL || process.env.PLATFORM_BACKEND_URL || 'http://localhost:3000').replace(/\/$/, '');
  const pk = process.env.SMOKE_PLAYER_PRIVATE_KEY?.trim();
  if (!pk) {
    console.error(
      'SMOKE_PLAYER_PRIVATE_KEY required (do not use PLATFORM_WALLET — that keys inventory to the game wallet)'
    );
    process.exit(1);
  }

  const { Ed25519Keypair } = await import('@mysten/sui/keypairs/ed25519');
  const { decodeSuiPrivateKey } = await import('@mysten/sui/cryptography');

  const secretKey = pk.includes('suiprivkey')
    ? decodeSuiPrivateKey(pk.trim()).secretKey
    : Uint8Array.from(Buffer.from(pk.replace(/^0x/i, ''), 'hex'));
  const keypair = Ed25519Keypair.fromSecretKey(secretKey);
  const playerAddress = keypair.getPublicKey().toSuiAddress();

  const contracts = loadContracts();
  const corridorCap =
    process.env.SMOKE_CORRIDOR_CAPABILITY_OBJECT_ID ||
    contracts.CORRIDOR_CAPABILITY_OBJECT_ID_TESTNET ||
    '';
  const apiKey = process.env.SMOKE_API_KEY || process.env.API_KEY || '';
  const platformHeaders = {
    accept: 'application/json',
    'X-Corridor-Capability-Object-Id': corridorCap,
    ...(apiKey ? { 'X-API-Key': apiKey } : {}),
  };

  const holdingsBeforeRes = await fetch(`${platformBase}/api/reservoir/holdings/${playerAddress}`, {
    headers: platformHeaders,
  });
  const holdingsBefore = await holdingsBeforeRes.json();
  const extraLivesBefore = Number(holdingsBefore?.inventory?.extra_lives ?? 0);
  console.log(`Holdings before: extra_lives=${extraLivesBefore}`);
  if (extraLivesBefore < 1) {
    console.error('Need at least 1 extra_lives (run npm run smoke:purchase-e2e first)');
    process.exit(1);
  }

  process.stdout.write(`POST ${shooterBase}/api/inventory/consume ... `);
  const consumeRes = await fetch(`${shooterBase}/api/inventory/consume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      playerAddress,
      items: [{ itemId: 'extra_lives', level: 1, quantity: 1 }],
    }),
  });
  const consumeJson = await consumeRes.json();
  if (!consumeRes.ok || !consumeJson?.success) {
    console.log('FAIL', consumeRes.status);
    console.log(JSON.stringify(consumeJson, null, 2).slice(0, 1200));
    process.exit(1);
  }
  console.log(`OK digest ${consumeJson.digest}`);

  const holdingsAfterRes = await fetch(`${platformBase}/api/reservoir/holdings/${playerAddress}`, {
    headers: platformHeaders,
  });
  const holdingsAfter = await holdingsAfterRes.json();
  const extraLivesAfter = Number(holdingsAfter?.inventory?.extra_lives ?? 0);
  console.log(`Holdings after: extra_lives=${extraLivesAfter}`);

  if (extraLivesAfter !== extraLivesBefore - 1) {
    console.error(`Expected extra_lives to decrease by 1 (${extraLivesBefore} -> ${extraLivesBefore - 1}), got ${extraLivesAfter}`);
    process.exit(1);
  }

  console.log('\nReservoir consume E2E passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
