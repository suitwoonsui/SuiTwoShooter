// ==========================================
// Reservoir v2 executor signer — must match AppExecutorCap object owner.
// Greenfield bootstrap mints AppExecutorCap to the platform operator wallet; game admin wallet
// signs other ops. Use EXECUTOR_WALLET_PRIVATE_KEY when cap is transferred to the game wallet.
// ==========================================

import fs from 'fs';
import path from 'path';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { fromHEX } from '@mysten/sui/utils';
import { bech32 } from 'bech32';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import {
  getAppExecutorCapObjectIdFromEnv,
  platformSonarClient,
} from '@/lib/services/platform/client/platform-client';

function decodePrivateKey(privateKey: string): Uint8Array {
  if (privateKey.startsWith('suiprivkey1')) {
    const decoded = bech32.decode(privateKey);
    const bytes = bech32.fromWords(decoded.words);
    if (bytes.length === 33) return new Uint8Array(bytes.slice(1));
    if (bytes.length === 32) return new Uint8Array(bytes);
    throw new Error(`Invalid private key length after bech32 decode (${bytes.length})`);
  }
  let hexKey = privateKey.trim();
  if (hexKey.startsWith('0x') || hexKey.startsWith('0X')) hexKey = hexKey.slice(2);
  if (hexKey.length !== 64) throw new Error(`Invalid hex private key length (${hexKey.length})`);
  return fromHEX(hexKey);
}

function keypairFromEnvValue(privateKey: string): Ed25519Keypair {
  return Ed25519Keypair.fromSecretKey(decodePrivateKey(privateKey));
}

/** Dev-only: read platform operator key from sibling Aqueduct Platform backend .env. */
function readPlatformWalletPrivateKeyForDev(): string | undefined {
  if (process.env.NODE_ENV === 'production') return undefined;
  const candidates = [
    path.resolve(process.cwd(), '../Aqueduct Platform/backend/.env'),
    path.resolve(process.cwd(), '../../Aqueduct Platform/backend/.env'),
    path.resolve(process.cwd(), '../../../Aqueduct Platform/backend/.env'),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const text = fs.readFileSync(envPath, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.startsWith('PLATFORM_WALLET_PRIVATE_KEY=')) continue;
      const value = line.slice('PLATFORM_WALLET_PRIVATE_KEY='.length).trim();
      if (value) return value;
    }
  }
  return undefined;
}

function resolveExecutorPrivateKey(): string | undefined {
  const explicit = process.env.EXECUTOR_WALLET_PRIVATE_KEY?.trim();
  if (explicit) return explicit;
  const game =
    process.env.GAME_WALLET_PRIVATE_KEY?.trim() || process.env.ADMIN_WALLET_PRIVATE_KEY?.trim();
  if (game) return game;
  const platform = process.env.PLATFORM_WALLET_PRIVATE_KEY?.trim();
  if (platform) return platform;
  return readPlatformWalletPrivateKeyForDev();
}

let cachedExecutor: { keypair: Ed25519Keypair; address: string } | null = null;
let cachedCapOwner: { capId: string; owner: string | null } | null = null;

async function lookupAppExecutorCapOwner(capId: string): Promise<string | null> {
  if (cachedCapOwner?.capId === capId) return cachedCapOwner.owner;
  const res = (await platformSonarClient.getObject(capId, { showOwner: true })) as {
    data?: { owner?: unknown };
  };
  const owner = res.data?.owner;
  const ownerAddr =
    owner && typeof owner === 'object' && 'AddressOwner' in owner ? String(owner.AddressOwner) : null;
  cachedCapOwner = { capId, owner: ownerAddr };
  return ownerAddr;
}

function walletFromPrivateKey(pk: string): { keypair: Ed25519Keypair; address: string } {
  const keypair = keypairFromEnvValue(pk);
  return { keypair, address: keypair.getPublicKey().toSuiAddress() };
}

/**
 * Wallet that owns AppExecutorCap and signs Reservoir v2 consume / start-game txs.
 * Picks the env key whose address matches on-chain cap owner when possible.
 */
export function getReservoirExecutorWallet(): { getAddress(): string; getKeypair(): Ed25519Keypair } {
  if (cachedExecutor) {
    return {
      getAddress: () => cachedExecutor!.address,
      getKeypair: () => cachedExecutor!.keypair,
    };
  }

  const candidates: string[] = [];
  for (const pk of [
    process.env.EXECUTOR_WALLET_PRIVATE_KEY,
    process.env.GAME_WALLET_PRIVATE_KEY,
    process.env.ADMIN_WALLET_PRIVATE_KEY,
    process.env.PLATFORM_WALLET_PRIVATE_KEY,
    readPlatformWalletPrivateKeyForDev(),
  ]) {
    if (pk?.trim()) candidates.push(pk.trim());
  }

  if (candidates.length === 0) {
    return getAdminWalletService();
  }

  const wallets = candidates.map((pk) => walletFromPrivateKey(pk));
  cachedExecutor = wallets[0]!;
  return {
    getAddress: () => cachedExecutor!.address,
    getKeypair: () => cachedExecutor!.keypair,
  };
}

/** Async: align executor signer with on-chain AppExecutorCap owner. */
export async function getReservoirExecutorWalletForCapOwner(): Promise<{
  getAddress(): string;
  getKeypair(): Ed25519Keypair;
}> {
  const capId = getAppExecutorCapObjectIdFromEnv();
  if (!capId?.startsWith('0x')) {
    return getReservoirExecutorWallet();
  }

  const owner = await lookupAppExecutorCapOwner(capId);
  const candidates: string[] = [];
  for (const pk of [
    process.env.EXECUTOR_WALLET_PRIVATE_KEY,
    process.env.GAME_WALLET_PRIVATE_KEY,
    process.env.ADMIN_WALLET_PRIVATE_KEY,
    process.env.PLATFORM_WALLET_PRIVATE_KEY,
    readPlatformWalletPrivateKeyForDev(),
  ]) {
    if (pk?.trim()) candidates.push(pk.trim());
  }
  if (candidates.length === 0) {
    return getAdminWalletService();
  }

  const wallets = candidates.map((pk) => walletFromPrivateKey(pk));
  const matched = owner
    ? wallets.find((w) => w.address.toLowerCase() === owner.toLowerCase())
    : undefined;
  cachedExecutor = matched ?? wallets[0]!;
  return {
    getAddress: () => cachedExecutor!.address,
    getKeypair: () => cachedExecutor!.keypair,
  };
}
