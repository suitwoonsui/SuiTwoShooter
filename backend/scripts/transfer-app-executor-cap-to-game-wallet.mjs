#!/usr/bin/env node
/**
 * Transfer Shooter AppExecutorCap from the platform bootstrap wallet to the Shooter app wallet.
 * Use only when bootstrap minted the cap to the platform operator by mistake; normally the app
 * wallet should already own AppExecutorCap.
 *
 *   node scripts/transfer-app-executor-cap-to-game-wallet.mjs --execute
 */
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shooterBackend = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(shooterBackend, '../../..');
dotenv.config({ path: path.join(shooterBackend, '.env') });
dotenv.config({ path: path.join(workspaceRoot, 'Aqueduct Platform', 'backend', '.env') });

const execute = process.argv.includes('--execute');
const revert = process.argv.includes('--revert');

function loadContracts() {
  return JSON.parse(readFileSync(path.join(shooterBackend, 'config', 'contracts.testnet.json'), 'utf8'));
}

async function main() {
  const platformPk = process.env.PLATFORM_WALLET_PRIVATE_KEY?.trim();
  const gamePk = process.env.GAME_WALLET_PRIVATE_KEY?.trim() || process.env.ADMIN_WALLET_PRIVATE_KEY?.trim();
  if (!gamePk) {
    console.error('GAME_WALLET_PRIVATE_KEY (or ADMIN_WALLET_PRIVATE_KEY) required');
    process.exit(1);
  }

  const contracts = loadContracts();
  const capId = (contracts.APP_EXECUTOR_CAP_OBJECT_ID_TESTNET || '').trim();
  if (!capId.startsWith('0x')) {
    console.error('APP_EXECUTOR_CAP_OBJECT_ID_TESTNET missing in Shooter contracts.testnet.json');
    process.exit(1);
  }

  const { Ed25519Keypair } = await import('@mysten/sui/keypairs/ed25519');
  const { decodeSuiPrivateKey } = await import('@mysten/sui/cryptography');
  const { SuiClient } = await import('@mysten/sui/client');
  const { Transaction } = await import('@mysten/sui/transactions');

  function keypairFrom(pk) {
    const secretKey = pk.includes('suiprivkey')
      ? decodeSuiPrivateKey(pk).secretKey
      : Uint8Array.from(Buffer.from(pk.replace(/^0x/i, ''), 'hex'));
    return Ed25519Keypair.fromSecretKey(secretKey);
  }

  const gameKp = keypairFrom(gamePk);
  const platformKp = platformPk ? keypairFrom(platformPk) : null;
  const platformAddr = platformKp?.getPublicKey().toSuiAddress();
  const gameAddr = gameKp.getPublicKey().toSuiAddress();
  const toAddr = revert ? platformAddr ?? gameAddr : gameAddr;

  console.log(`${revert ? 'Revert' : 'Transfer'} AppExecutorCap ${capId}`);
  console.log(`  to   ${toAddr}`);

  const client = new SuiClient({
    url: process.env.SUI_TESTNET_RPC_URL || 'https://fullnode.testnet.sui.io:443',
  });

  const ownerRes = await client.getObject({ id: capId, options: { showOwner: true } });
  const owner = ownerRes.data?.owner;
  const ownerAddr =
    owner && typeof owner === 'object' && 'AddressOwner' in owner ? owner.AddressOwner : null;
  console.log(`Current owner: ${ownerAddr ?? JSON.stringify(owner)}`);
  if (ownerAddr === toAddr) {
    console.log(`Already owned by ${revert ? 'platform' : 'game'} wallet; nothing to do.`);
    return;
  }

  let fromKp = null;
  if (revert) {
    fromKp = gameKp;
  } else if (ownerAddr && platformAddr && ownerAddr === platformAddr) {
    fromKp = platformKp;
  } else if (ownerAddr && ownerAddr === gameAddr) {
    console.log('Cap already owned by game wallet.');
    return;
  }

  if (!fromKp) {
    console.error(
      `Cap owner ${ownerAddr ?? '(unknown)'} is not the platform bootstrap wallet or configured Shooter app wallet. ` +
        'If this is the Shooter app wallet, set GAME_WALLET_PRIVATE_KEY/ADMIN_WALLET_PRIVATE_KEY to that key instead of transferring.'
    );
    process.exit(1);
  }

  if (!execute) {
    console.log('Dry run. Re-run with --execute to submit transfer.');
    return;
  }

  const fromAddr = fromKp.getPublicKey().toSuiAddress();
  console.log(`  from ${fromAddr}`);
  const tx = new Transaction();
  tx.transferObjects([tx.object(capId)], toAddr);
  tx.setSender(fromAddr);
  const result = await client.signAndExecuteTransaction({
    signer: fromKp,
    transaction: tx,
    options: { showEffects: true },
  });
  if (result.effects?.status?.status !== 'success') {
    console.error('Transfer failed:', result.effects?.status?.error || 'unknown');
    process.exit(1);
  }
  console.log(`OK digest ${result.digest}`);
  console.log('Set EXECUTOR_WALLET_PRIVATE_KEY to the game wallet or rely on GAME_WALLET_PRIVATE_KEY.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
