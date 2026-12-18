#!/usr/bin/env node
/**
 * Verify CorridorAdminCap owner matches the configured game admin wallet.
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

async function main() {
  const contracts = JSON.parse(
    readFileSync(path.join(shooterBackend, 'config', 'contracts.testnet.json'), 'utf8')
  );
  const capId =
    contracts.CORRIDOR_ADMIN_CAP_OBJECT_ID_TESTNET || contracts.CORRIDOR_ADMIN_CAP_OBJECT_ID;
  const pk =
    process.env.GAME_WALLET_PRIVATE_KEY ||
    process.env.SMOKE_GAME_ADMIN_PRIVATE_KEY ||
    process.env.ADMIN_WALLET_PRIVATE_KEY ||
    process.env.PLATFORM_WALLET_PRIVATE_KEY;
  if (!capId?.startsWith('0x') || !pk?.trim()) {
    console.error('Missing corridor admin cap id or game admin private key');
    process.exit(1);
  }

  const { Ed25519Keypair } = await import('@mysten/sui/keypairs/ed25519');
  const { decodeSuiPrivateKey } = await import('@mysten/sui/cryptography');
  const { SuiClient } = await import('@mysten/sui/client');

  const secretKey = pk.includes('suiprivkey')
    ? decodeSuiPrivateKey(pk.trim()).secretKey
    : Uint8Array.from(Buffer.from(pk.replace(/^0x/i, ''), 'hex'));
  const expectedOwner = Ed25519Keypair.fromSecretKey(secretKey).getPublicKey().toSuiAddress();

  const client = new SuiClient({
    url: process.env.SUI_TESTNET_RPC_URL || 'https://fullnode.testnet.sui.io:443',
  });
  const obj = await client.getObject({ id: capId, options: { showOwner: true } });
  const owner = obj.data?.owner;
  const ownerAddr =
    owner && typeof owner === 'object' && 'AddressOwner' in owner ? owner.AddressOwner : null;

  console.log(`CorridorAdminCap ${capId}`);
  console.log(`  owner:    ${ownerAddr ?? '(unknown)'}`);
  console.log(`  expected: ${expectedOwner}`);

  if (ownerAddr?.toLowerCase() !== expectedOwner.toLowerCase()) {
    console.error('Owner mismatch — configure GAME_WALLET_PRIVATE_KEY for the wallet that owns this cap.');
    process.exit(1);
  }
  console.log('OK');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
