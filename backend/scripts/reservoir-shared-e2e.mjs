#!/usr/bin/env node
/**
 * Shared-lane Reservoir v2 E2E:
 * fund (scope=shared) -> verify holdings -> consume -> verify decremented.
 *
 * Requires estuary player grants (npm run bootstrap:estuary-grants) and platform dev server.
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

function loadContracts(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

async function fetchSharedHoldings(platformBase, playerAddress, headers) {
  const url = `${platformBase}/api/reservoir/holdings/${playerAddress}?scope=shared`;
  const res = await fetch(url, { headers });
  const body = await res.json();
  if (!res.ok) {
    throw new Error(`Holdings ${res.status}: ${JSON.stringify(body).slice(0, 600)}`);
  }
  return body;
}

async function runBatchOp(platformBase, headers, operationId, params, signer, label) {
  const { SuiClient } = await import('@mysten/sui/client');
  const { Transaction } = await import('@mysten/sui/transactions');

  const batchRes = await fetch(`${platformBase}/api/channel/batch`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ operations: [{ operationId, params }] }),
  });
  const batchBody = await batchRes.json();
  if (!batchRes.ok || batchBody.errors?.length) {
    throw new Error(`${label} build failed: ${JSON.stringify(batchBody).slice(0, 800)}`);
  }
  const txB64 = batchBody.transactions?.[0];
  if (!txB64) {
    throw new Error(`${label}: no transaction in batch response`);
  }

  const client = new SuiClient({
    url: process.env.SUI_TESTNET_RPC_URL || 'https://fullnode.testnet.sui.io:443',
  });
  const txb = Transaction.from(Buffer.from(txB64, 'base64'));
  process.stdout.write(`${label} ... `);
  const result = await client.signAndExecuteTransaction({
    signer,
    transaction: txb,
    options: { showEffects: true },
  });
  if (result.effects?.status?.status !== 'success') {
    throw new Error(`${label} on-chain failed: ${result.effects?.status?.error || 'unknown'}`);
  }
  await client.waitForTransaction({ digest: result.digest, timeout: 60_000 });
  console.log(`OK digest ${result.digest}`);
  return result.digest;
}

async function readSharedBalance(platformBase, playerAddress, headers, unitKey) {
  const body = await fetchSharedHoldings(platformBase, playerAddress, headers);
  return Number(body?.inventory?.[unitKey] ?? 0);
}

async function main() {
  const platformBase = (process.env.AQUEDUCT_BACKEND_URL || process.env.PLATFORM_BACKEND_URL || 'http://localhost:3000').replace(
    /\/$/,
    ''
  );

  const playerPk = process.env.SMOKE_PLAYER_PRIVATE_KEY?.trim();
  const executorPk = (
    process.env.EXECUTOR_WALLET_PRIVATE_KEY ||
    process.env.GAME_WALLET_PRIVATE_KEY ||
    process.env.ADMIN_WALLET_PRIVATE_KEY ||
    ''
  ).trim();
  if (!playerPk) {
    console.error(
      'SMOKE_PLAYER_PRIVATE_KEY required (do not use PLATFORM_WALLET — that keys inventory to the game wallet)'
    );
    process.exit(1);
  }
  if (!executorPk) {
    console.error('EXECUTOR_WALLET_PRIVATE_KEY or GAME_WALLET_PRIVATE_KEY required (must differ from player)');
    process.exit(1);
  }

  const { Ed25519Keypair } = await import('@mysten/sui/keypairs/ed25519');
  const { decodeSuiPrivateKey } = await import('@mysten/sui/cryptography');

  function makeKeypair(pk) {
    const secretKey = pk.includes('suiprivkey')
      ? decodeSuiPrivateKey(pk.trim()).secretKey
      : Uint8Array.from(Buffer.from(pk.replace(/^0x/i, ''), 'hex'));
    return Ed25519Keypair.fromSecretKey(secretKey);
  }

  const playerKeypair = makeKeypair(playerPk);
  const executorKeypair = makeKeypair(executorPk);
  const playerAddress = playerKeypair.getPublicKey().toSuiAddress();
  const gameWalletAddress = executorKeypair.getPublicKey().toSuiAddress();
  if (playerAddress.toLowerCase() === gameWalletAddress.toLowerCase()) {
    console.error(
      'SMOKE_PLAYER_PRIVATE_KEY must differ from the executor/game wallet — otherwise inventory is keyed to the game wallet'
    );
    process.exit(1);
  }

  const shooterContracts = loadContracts(path.join(shooterBackend, 'config', 'contracts.testnet.json'));
  const platformContracts = loadContracts(
    path.join(workspaceRoot, 'Aqueduct Platform', 'backend', 'config', 'contracts.testnet.json')
  );

  const corridorCap =
    process.env.SMOKE_CORRIDOR_CAPABILITY_OBJECT_ID || shooterContracts.CORRIDOR_CAPABILITY_OBJECT_ID_TESTNET || '';
  const appObjectId = process.env.SMOKE_APP_OBJECT_ID || shooterContracts.APP_OBJECT_ID_TESTNET || '';
  const ecosystemAccessPolicyObjectId =
    process.env.ECOSYSTEM_ACCESS_POLICY_OBJECT_ID ||
    platformContracts.ECOSYSTEM_ACCESS_POLICY_OBJECT_ID_TESTNET ||
    '';
  const playerAccessPolicyObjectId =
    process.env.PLAYER_ACCESS_POLICY_OBJECT_ID ||
    platformContracts.PLAYER_ACCESS_POLICY_OBJECT_ID_TESTNET ||
    '';
  const resourcePolicyObjectId =
    process.env.SHARED_RESOURCE_POLICY_OBJECT_ID ||
    platformContracts.SHARED_RESOURCE_POLICY_OBJECT_ID_TESTNET ||
    '';
  const unitKey = (process.env.SMOKE_SHARED_UNIT_KEY || 'credits').trim();
  const fundAmount = Number(process.env.SMOKE_SHARED_FUND_AMOUNT || '2');
  const consumeAmount = Number(process.env.SMOKE_SHARED_CONSUME_AMOUNT || '1');
  const apiKey = process.env.SMOKE_API_KEY || process.env.API_KEY || '';

  if (!corridorCap.startsWith('0x') || !apiKey) {
    console.error('Missing corridor cap or API key');
    process.exit(1);
  }
  if (!ecosystemAccessPolicyObjectId.startsWith('0x') || !playerAccessPolicyObjectId.startsWith('0x')) {
    console.error('Set ECOSYSTEM_ACCESS_POLICY_OBJECT_ID and PLAYER_ACCESS_POLICY_OBJECT_ID');
    process.exit(1);
  }

  const headers = {
    accept: 'application/json',
    'X-Corridor-Capability-Object-Id': corridorCap,
    ...(apiKey ? { 'X-API-Key': apiKey } : {}),
  };

  const sharedParams = {
    playerAddress,
    unitKey,
    corridorCapabilityObjectId: corridorCap,
    gameWalletAddress,
    ecosystemAccessPolicyObjectId,
    playerAccessPolicyObjectId,
    appObjectId,
    resourcePolicyObjectId,
  };

  const beforeQty = await readSharedBalance(platformBase, playerAddress, headers, unitKey);
  console.log(`Shared holdings before: ${unitKey}=${beforeQty}`);

  await runBatchOp(
    platformBase,
    headers,
    'reservoir-v2-fund-fungible-shared',
    { ...sharedParams, amount: fundAmount },
    executorKeypair,
    `Fund shared ${unitKey} x${fundAmount}`
  );

  let midQty = await readSharedBalance(platformBase, playerAddress, headers, unitKey);
  for (let i = 0; i < 8 && midQty < beforeQty + fundAmount; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    midQty = await readSharedBalance(platformBase, playerAddress, headers, unitKey);
  }
  console.log(`Shared holdings after fund: ${unitKey}=${midQty}`);
  if (midQty < beforeQty + fundAmount) {
    console.error(`Expected at least ${beforeQty + fundAmount}, got ${midQty}`);
    process.exit(1);
  }

  const actionRef = `smoke-shared-${Date.now()}`;
  await runBatchOp(
    platformBase,
    headers,
    'reservoir-v2-consume-fungible-shared',
    { ...sharedParams, amount: consumeAmount, actionRef },
    executorKeypair,
    `Consume shared ${unitKey} x${consumeAmount}`
  );

  let afterQty = await readSharedBalance(platformBase, playerAddress, headers, unitKey);
  for (let i = 0; i < 8 && afterQty !== midQty - consumeAmount; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    afterQty = await readSharedBalance(platformBase, playerAddress, headers, unitKey);
  }
  console.log(`Shared holdings after consume: ${unitKey}=${afterQty}`);
  if (afterQty !== midQty - consumeAmount) {
    console.error(`Expected ${midQty - consumeAmount}, got ${afterQty}`);
    process.exit(1);
  }

  console.log('\nShared reservoir E2E passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
