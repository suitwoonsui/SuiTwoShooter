#!/usr/bin/env node
/**
 * One-time fix: set shared ResourcePolicy allowed_ops to read|mint|consume|grant (15).
 * Required for reservoir-v2-fund/consume-fungible-shared on greenfield graph lane.
 *
 *   node scripts/bootstrap-shared-resource-policy-ops.mjs --execute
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

const execute = process.argv.includes('--execute');
const SHARED_LANE_ALLOWED_OPS = 15;

async function main() {
  const shooterContracts = JSON.parse(
    readFileSync(path.join(shooterBackend, 'config', 'contracts.testnet.json'), 'utf8')
  );
  const platformContracts = JSON.parse(
    readFileSync(path.join(workspaceRoot, 'Aqueduct Platform', 'backend', 'config', 'contracts.testnet.json'), 'utf8')
  );

  const base = (process.env.AQUEDUCT_BACKEND_URL || process.env.PLATFORM_BACKEND_URL || 'http://localhost:3000').replace(
    /\/$/,
    ''
  );
  const corridorCap =
    process.env.SMOKE_CORRIDOR_CAPABILITY_OBJECT_ID || shooterContracts.CORRIDOR_CAPABILITY_OBJECT_ID_TESTNET || '';
  const apiKey = process.env.SMOKE_API_KEY || process.env.API_KEY || '';
  const adminPk =
    process.env.GAME_WALLET_PRIVATE_KEY ||
    process.env.EXECUTOR_WALLET_PRIVATE_KEY ||
    process.env.ADMIN_WALLET_PRIVATE_KEY ||
    process.env.PLATFORM_WALLET_PRIVATE_KEY;
  if (!corridorCap.startsWith('0x') || !apiKey || !adminPk?.trim()) {
    console.error('Missing corridor cap, API key, or GAME_WALLET_PRIVATE_KEY (CorridorAdminCap owner)');
    process.exit(1);
  }

  const { Ed25519Keypair } = await import('@mysten/sui/keypairs/ed25519');
  const { decodeSuiPrivateKey } = await import('@mysten/sui/cryptography');
  const { SuiClient } = await import('@mysten/sui/client');
  const { Transaction } = await import('@mysten/sui/transactions');

  const secretKey = adminPk.includes('suiprivkey')
    ? decodeSuiPrivateKey(adminPk.trim()).secretKey
    : Uint8Array.from(Buffer.from(adminPk.replace(/^0x/i, ''), 'hex'));
  const adminKeypair = Ed25519Keypair.fromSecretKey(secretKey);
  const senderAddress = adminKeypair.getPublicKey().toSuiAddress();

  const params = {
    corridorAdminCapId: shooterContracts.CORRIDOR_ADMIN_CAP_OBJECT_ID_TESTNET,
    appObjectId: shooterContracts.APP_OBJECT_ID_TESTNET,
    resourcePolicyObjectId: platformContracts.SHARED_RESOURCE_POLICY_OBJECT_ID_TESTNET,
    allowedOps: SHARED_LANE_ALLOWED_OPS,
    requirePlayerConsent: false,
    deprecated: false,
    senderAddress,
  };

  const batchRes = await fetch(`${base}/api/channel/batch`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'X-Corridor-Capability-Object-Id': corridorCap,
      'X-API-Key': apiKey,
    },
    body: JSON.stringify({
      operations: [{ operationId: 'object-graph-v2-resource-policy-set-ops', params }],
    }),
  });
  const batchBody = await batchRes.json();
  if (!batchRes.ok || batchBody.errors?.length) {
    console.error('Build failed:', JSON.stringify(batchBody, null, 2).slice(0, 1000));
    process.exit(1);
  }
  console.log(`Built policy-set-ops tx (allowedOps=${SHARED_LANE_ALLOWED_OPS})`);

  if (!execute) {
    console.log('Dry run only. Re-run with --execute to submit on-chain.');
    return;
  }

  const client = new SuiClient({
    url: process.env.SUI_TESTNET_RPC_URL || 'https://fullnode.testnet.sui.io:443',
  });
  const txb = Transaction.from(Buffer.from(batchBody.transactions[0], 'base64'));
  const result = await client.signAndExecuteTransaction({
    signer: adminKeypair,
    transaction: txb,
    options: { showEffects: true },
  });
  if (result.effects?.status?.status !== 'success') {
    console.error('On-chain failed:', result.effects?.status?.error || 'unknown');
    process.exit(1);
  }
  console.log(`OK digest ${result.digest}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
