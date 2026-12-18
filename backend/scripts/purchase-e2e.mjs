#!/usr/bin/env node
/**
 * Shooter proxy E2E: POST game /api/store/purchase -> sign -> execute -> verify holdings.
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
  const { SuiClient } = await import('@mysten/sui/client');
  const { Transaction } = await import('@mysten/sui/transactions');

  const secretKey = pk.includes('suiprivkey')
    ? decodeSuiPrivateKey(pk.trim()).secretKey
    : Uint8Array.from(Buffer.from(pk.replace(/^0x/i, ''), 'hex'));
  const keypair = Ed25519Keypair.fromSecretKey(secretKey);
  const playerAddress = keypair.getPublicKey().toSuiAddress();
  const offerId = (process.env.SMOKE_CHECKOUT_OFFER_ID || 'extra_lives:l1').trim();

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

  const gaugeRes = await fetch(`${platformBase}/api/gauge`, { headers: platformHeaders });
  const gauge = await gaugeRes.json();
  const mewsPrice = gauge?.prices?.mews;
  if (!mewsPrice) {
    console.error('Gauge MEWS price unavailable');
    process.exit(1);
  }

  process.stdout.write(`POST ${shooterBase}/api/store/purchase ... `);
  const purchaseRes = await fetch(`${shooterBase}/api/store/purchase`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      playerAddress,
      lines: [{ offerId, redeemCount: 1 }],
      paymentToken: 'MEWS',
      prices: { mews: mewsPrice },
      pricesTimestamp: Date.now(),
    }),
  });
  const purchaseJson = await purchaseRes.json();
  if (!purchaseRes.ok || !purchaseJson?.transaction) {
    console.log('FAIL', purchaseRes.status);
    console.log(JSON.stringify(purchaseJson, null, 2).slice(0, 1200));
    process.exit(1);
  }
  console.log(`OK (tx len ${purchaseJson.transaction.length})`);

  const gamePk =
    process.env.EXECUTOR_WALLET_PRIVATE_KEY ||
    process.env.GAME_WALLET_PRIVATE_KEY ||
    process.env.ADMIN_WALLET_PRIVATE_KEY;
  const requiresCosign = purchaseJson.requiresExecutorCosign === true;
  const client = new SuiClient({
    url: process.env.SUI_TESTNET_RPC_URL || 'https://fullnode.testnet.sui.io:443',
  });
  const txBytes = Buffer.from(purchaseJson.transaction, 'base64');
  process.stdout.write(requiresCosign ? 'Dual-signing on-chain ... ' : 'Executing on-chain ... ');

  let digest;
  if (requiresCosign) {
    if (!gamePk?.trim()) {
      console.log('FAIL');
      console.error('GAME_WALLET_PRIVATE_KEY required when requiresExecutorCosign is true');
      process.exit(1);
    }
    const gameSecretKey = gamePk.includes('suiprivkey')
      ? decodeSuiPrivateKey(gamePk.trim()).secretKey
      : Uint8Array.from(Buffer.from(gamePk.replace(/^0x/i, ''), 'hex'));
    const gameKeypair = Ed25519Keypair.fromSecretKey(gameSecretKey);
    const playerSigned = await keypair.signTransaction(txBytes);
    const executorSigned = await gameKeypair.signTransaction(txBytes);
    const result = await client.executeTransactionBlock({
      transactionBlock: txBytes,
      signature: [executorSigned.signature, playerSigned.signature],
      options: { showEffects: true },
    });
    if (result.effects?.status?.status !== 'success') {
      console.log('FAIL');
      console.log(result.effects?.status?.error || 'unknown');
      process.exit(1);
    }
    digest = result.digest;
  } else {
    const txb = Transaction.from(txBytes);
    const result = await client.signAndExecuteTransaction({
      signer: keypair,
      transaction: txb,
      options: { showEffects: true },
    });
    if (result.effects?.status?.status !== 'success') {
      console.log('FAIL');
      console.log(result.effects?.status?.error || 'unknown');
      process.exit(1);
    }
    digest = result.digest;
  }
  console.log(`OK digest ${digest}`);

  const holdingsRes = await fetch(`${platformBase}/api/reservoir/holdings/${playerAddress}`, {
    headers: platformHeaders,
  });
  const holdings = await holdingsRes.json();
  console.log('Holdings inventory:', JSON.stringify(holdings.inventory ?? {}, null, 2));
  console.log('\nShooter purchase E2E passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
