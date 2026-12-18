// ==========================================
// CorridorAdminCap signer — must match the on-chain cap owner.
// Used for lifecycle distribution/advance and other game-signed corridor admin ops.
// HarborMasterCap is platform-operator authority. The game does not hold or sign it.
// ==========================================

import fs from 'fs';
import path from 'path';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { fromHEX } from '@mysten/sui/utils';
import { bech32 } from 'bech32';
import { getAdminWalletService } from '@/lib/services/wallet/admin/admin-wallet-service';
import {
  getCorridorAdminCapabilityObjectIdFromEnv,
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

function listSignerKeyCandidates(): string[] {
  const keys: string[] = [];
  for (const pk of [
    process.env.GAME_WALLET_PRIVATE_KEY,
    process.env.SMOKE_GAME_ADMIN_PRIVATE_KEY,
    process.env.ADMIN_WALLET_PRIVATE_KEY,
    process.env.PLATFORM_WALLET_PRIVATE_KEY,
    readPlatformWalletPrivateKeyForDev(),
  ]) {
    if (pk?.trim()) keys.push(pk.trim());
  }
  return keys;
}

function walletFromPrivateKey(pk: string): { keypair: Ed25519Keypair; address: string } {
  const keypair = keypairFromEnvValue(pk);
  return { keypair, address: keypair.getPublicKey().toSuiAddress() };
}

type WalletLike = { getAddress(): string; getKeypair(): Ed25519Keypair };

const ownerCache = new Map<string, string | null>();

async function lookupObjectOwner(objectId: string): Promise<string | null> {
  if (ownerCache.has(objectId)) return ownerCache.get(objectId) ?? null;
  const res = (await platformSonarClient.getObject(objectId, { showOwner: true })) as {
    data?: { owner?: unknown };
  };
  const owner = res.data?.owner;
  const ownerAddr =
    owner && typeof owner === 'object' && 'AddressOwner' in owner ? String(owner.AddressOwner) : null;
  ownerCache.set(objectId, ownerAddr);
  return ownerAddr;
}

async function walletForCapOwner(capId: string | undefined, label: string): Promise<WalletLike> {
  const candidates = listSignerKeyCandidates();
  if (candidates.length === 0) {
    return getAdminWalletService();
  }

  const wallets = candidates.map((pk) => walletFromPrivateKey(pk));
  if (!capId?.startsWith('0x')) {
    const w = wallets[0]!;
    return { getAddress: () => w.address, getKeypair: () => w.keypair };
  }

  const owner = await lookupObjectOwner(capId);
  const matched = owner
    ? wallets.find((w) => w.address.toLowerCase() === owner.toLowerCase())
    : undefined;
  if (owner && !matched) {
    throw new Error(
      `${label} ${capId} owner ${owner} does not match any configured signer. ` +
        'Set GAME_WALLET_PRIVATE_KEY for the wallet that owns this cap.'
    );
  }

  const chosen = matched ?? wallets[0]!;
  return { getAddress: () => chosen.address, getKeypair: () => chosen.keypair };
}

/** Signer for CorridorAdminCapV2 ops (vault release, distribute-build). */
export async function getCorridorAdminWalletForCapOwner(): Promise<WalletLike> {
  const capId = getCorridorAdminCapabilityObjectIdFromEnv();
  return walletForCapOwner(capId, 'CorridorAdminCap');
}
