#!/usr/bin/env node
/**
 * Bootstrap Estuary namespace grants for Shooter (player policy + optional admin grants).
 *
 * Player-signed steps work on greenfield. Admin allow/grant requires CorridorAdminCapV2 +
 * ecosystemObjectId/appObjectId; set ESTUARY_INCLUDE_ADMIN_GRANTS=1 to attempt them.
 *
 *   node scripts/bootstrap-estuary-grants.mjs
 *   node scripts/bootstrap-estuary-grants.mjs --execute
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

function loadJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function findCreatedPolicy(objectChanges) {
  if (!Array.isArray(objectChanges)) return null;
  for (const change of objectChanges) {
    if (change?.type !== 'created') continue;
    const objectType = String(change.objectType ?? change.object_type ?? '');
    if (objectType.includes('PlayerDataAccessPolicy')) {
      return String(change.objectId ?? change.object_id ?? '');
    }
  }
  return null;
}

function decodeUtf8Bytes(raw) {
  if (!Array.isArray(raw)) return '';
  return new TextDecoder().decode(Uint8Array.from(raw)).trim();
}

async function suiClient(rpcUrl) {
  const { SuiJsonRpcClient, getJsonRpcFullnodeUrl } = await import('@mysten/sui/jsonRpc');
  const url = rpcUrl?.trim() || process.env.SUI_TESTNET_RPC_URL?.trim() || getJsonRpcFullnodeUrl('testnet');
  return new SuiJsonRpcClient({ url, network: 'testnet' });
}

function parseObjectIdField(raw) {
  if (typeof raw === 'string' && raw.startsWith('0x')) return raw.trim();
  if (raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.id.startsWith('0x')) return raw.id.trim();
  return '';
}

async function resolveScopeFromCap(capObjectId, rpcUrl) {
  const client = await suiClient(rpcUrl);
  const capRes = await client.getObject({
    id: capObjectId.trim(),
    options: { showContent: true, showType: true },
  });
  const type = String(capRes.data?.type ?? '');
  const fields = capRes.data?.content?.fields;

  const v2Marker = ['::object_graph::CorridorCapV2', '::object_graph::CorridorAdminCapV2', '::object_graph::AppExecutorCapV2'];
  if (v2Marker.some((m) => type.includes(m))) {
    const ecosystemObjectId = parseObjectIdField(fields?.ecosystem_object_id);
    const appObjectId = parseObjectIdField(fields?.app_object_id);
    if (!ecosystemObjectId || !appObjectId) {
      throw new Error(`CorridorCapV2 missing object graph pointers on ${capObjectId}`);
    }
    const [ecoRes, appRes] = await Promise.all([
      client.getObject({ id: ecosystemObjectId, options: { showContent: true } }),
      client.getObject({ id: appObjectId, options: { showContent: true } }),
    ]);
    const ecoHandle = decodeUtf8Bytes(ecoRes.data?.content?.fields?.handle);
    const appHandle = decodeUtf8Bytes(appRes.data?.content?.fields?.handle);
    const ecosystemId = (ecoHandle || `ecosystem_${ecosystemObjectId.replace(/^0x/i, '').slice(0, 16)}`).toLowerCase();
    const appId = (appHandle || `app_${appObjectId.replace(/^0x/i, '').slice(0, 16)}`).toLowerCase();
    return { ecosystemId, appId, identityModel: 'object_id_v2' };
  }

  const ecosystemId = decodeUtf8Bytes(fields?.ecosystem_id ?? fields?.ecosystemId);
  const appId = decodeUtf8Bytes(fields?.app_id ?? fields?.appId);
  if (!ecosystemId || !appId) {
    throw new Error(`Could not decode ecosystem_id/app_id from corridor cap ${capObjectId}`);
  }
  return { ecosystemId: ecosystemId.toLowerCase(), appId: appId.toLowerCase(), identityModel: 'legacy_bytes' };
}

async function readPlayerPolicyMeta(policyObjectId, rpcUrl) {
  if (!policyObjectId?.startsWith('0x')) return null;
  const client = await suiClient(rpcUrl);
  const res = await client.getObject({ id: policyObjectId.trim(), options: { showContent: true } });
  const fields = res.data?.content?.fields;
  const eco = decodeUtf8Bytes(fields?.ecosystem_id ?? fields?.ecosystemId);
  const player = typeof fields?.player === 'string' ? fields.player.trim().toLowerCase() : '';
  return {
    ecosystemId: eco ? eco.toLowerCase() : null,
    player,
  };
}

async function main() {
  const execute = process.argv.includes('--execute');
  const includeAdmin =
    process.env.ESTUARY_INCLUDE_ADMIN_GRANTS === '1' ||
    process.env.ESTUARY_INCLUDE_ADMIN_GRANTS === 'true';

  const seed = loadJson(path.join(shooterBackend, 'data', 'estuary-namespaces.seed.json'));
  const shooterContracts = loadJson(path.join(shooterBackend, 'config', 'contracts.testnet.json'));
  const platformContracts = loadJson(
    path.join(workspaceRoot, 'Aqueduct Platform', 'backend', 'config', 'contracts.testnet.json')
  );

  const base = (process.env.AQUEDUCT_BACKEND_URL || process.env.PLATFORM_BACKEND_URL || 'http://localhost:3000').replace(
    /\/$/,
    ''
  );
  const corridorCap =
    process.env.SMOKE_CORRIDOR_CAPABILITY_OBJECT_ID || shooterContracts.CORRIDOR_CAPABILITY_OBJECT_ID_TESTNET || '';
  const corridorAdminCap =
    process.env.SMOKE_CORRIDOR_ADMIN_CAPABILITY_OBJECT_ID ||
    shooterContracts.CORRIDOR_ADMIN_CAP_OBJECT_ID_TESTNET ||
    '';
  const ecosystemObjectId =
    process.env.ECOSYSTEM_OBJECT_ID ||
    platformContracts.ECOSYSTEM_OBJECT_ID_TESTNET ||
    shooterContracts.ECOSYSTEM_OBJECT_ID_TESTNET ||
    '';
  const appObjectId =
    process.env.APP_OBJECT_ID ||
    shooterContracts.APP_OBJECT_ID_TESTNET ||
    platformContracts.APP_OBJECT_ID_TESTNET ||
    '';
  const ecosystemAccessPolicyObjectId =
    process.env.ECOSYSTEM_ACCESS_POLICY_OBJECT_ID ||
    platformContracts.ECOSYSTEM_ACCESS_POLICY_OBJECT_ID_TESTNET ||
    '';
  const apiKey = process.env.SMOKE_API_KEY || process.env.API_KEY || '';
  const playerPk = process.env.SMOKE_PLAYER_PRIVATE_KEY?.trim();
  if (!corridorCap.startsWith('0x') || !apiKey || !playerPk) {
    console.error(
      'Missing corridor cap, API key, or SMOKE_PLAYER_PRIVATE_KEY (do not use PLATFORM_WALLET — that keys inventory to the game wallet)'
    );
    process.exit(1);
  }

  const { Ed25519Keypair } = await import('@mysten/sui/keypairs/ed25519');
  const { decodeSuiPrivateKey } = await import('@mysten/sui/cryptography');
  const { SuiClient } = await import('@mysten/sui/client');
  const { Transaction } = await import('@mysten/sui/transactions');

  function keypairFrom(pk) {
    const secretKey = pk.includes('suiprivkey')
      ? decodeSuiPrivateKey(pk.trim()).secretKey
      : Uint8Array.from(Buffer.from(pk.replace(/^0x/i, ''), 'hex'));
    return Ed25519Keypair.fromSecretKey(secretKey);
  }

  const playerKeypair = keypairFrom(playerPk);
  const playerAddress = playerKeypair.getPublicKey().toSuiAddress();
  const adminKeypair = process.env.GAME_WALLET_PRIVATE_KEY
    ? keypairFrom(process.env.GAME_WALLET_PRIVATE_KEY)
    : process.env.PLATFORM_WALLET_PRIVATE_KEY
      ? keypairFrom(process.env.PLATFORM_WALLET_PRIVATE_KEY)
      : null;
  if (adminKeypair) {
    const adminAddress = adminKeypair.getPublicKey().toSuiAddress();
    if (adminAddress.toLowerCase() === playerAddress.toLowerCase()) {
      console.error(
        'SMOKE_PLAYER_PRIVATE_KEY must differ from GAME/PLATFORM wallet — otherwise inventory/policies are keyed to the game wallet'
      );
      process.exit(1);
    }
  }
  const rpcUrl = process.env.SUI_TESTNET_RPC_URL || shooterContracts.SUI_TESTNET_RPC_URL;
  const corridorCtx = await resolveScopeFromCap(corridorCap, rpcUrl);
  const scope = {
    ecosystemId: corridorCtx.ecosystemId,
    appId: corridorCtx.appId,
  };

  const client = new SuiClient({
    url: rpcUrl || 'https://fullnode.testnet.sui.io:443',
  });

  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    'X-Corridor-Capability-Object-Id': corridorCap,
    'X-API-Key': apiKey,
  };

  async function runOp(operationId, params, signer, label) {
    const batchRes = await fetch(`${base}/api/channel/batch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ operations: [{ operationId, params }] }),
    });
    const batchBody = await batchRes.json();
    if (!batchRes.ok) {
      throw new Error(`${label} build failed (${batchRes.status}): ${JSON.stringify(batchBody).slice(0, 600)}`);
    }
    const txB64 = batchBody.transactions?.[0];
    if (!txB64) {
      throw new Error(`${label} build returned no transaction`);
    }
    console.log(`Built ${label} (b64 len ${txB64.length})`);
    if (!execute) return { digest: null, objectChanges: [] };

    const txb = Transaction.from(Buffer.from(txB64, 'base64'));
    const result = await client.signAndExecuteTransaction({
      signer,
      transaction: txb,
      options: { showEffects: true, showObjectChanges: true },
    });
    if (result.effects?.status?.status !== 'success') {
      throw new Error(`${label} on-chain failed: ${result.effects?.status?.error || 'unknown'}`);
    }
    console.log(`  ok ${result.digest}`);
    return {
      digest: result.digest,
      objectChanges: result.objectChanges ?? [],
    };
  }

  async function tryAdminOp(operationId, params, label) {
    if (!includeAdmin) {
      console.log(`Skipping ${label} (set ESTUARY_INCLUDE_ADMIN_GRANTS=1 to attempt CapV2 admin Estuary ops)`);
      return;
    }
    if (
      !adminKeypair ||
      !corridorAdminCap.startsWith('0x') ||
      !ecosystemAccessPolicyObjectId.startsWith('0x') ||
      !ecosystemObjectId.startsWith('0x') ||
      !appObjectId.startsWith('0x')
    ) {
      console.warn(
        `Skipping ${label}: admin key, CorridorAdminCapV2, ecosystemAccessPolicyObjectId, ecosystemObjectId, or appObjectId missing`
      );
      return;
    }
    try {
      await runOp(
        operationId,
        {
          ...params,
          corridorAdminCapId: corridorAdminCap,
          ecosystemAccessPolicyObjectId,
          ecosystemObjectId,
          appObjectId,
          senderAddress: adminKeypair.getPublicKey().toSuiAddress(),
        },
        adminKeypair,
        label
      );
    } catch (err) {
      console.warn(`${label} skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`Player ${playerAddress}`);
  console.log(`Corridor scope ${scope.ecosystemId} / ${scope.appId} (${corridorCtx.identityModel} from cap ${corridorCap})`);
  if (!execute) console.log('Dry run only. Re-run with --execute to submit on-chain.');

  for (const row of seed.ecosystemNamespaces ?? []) {
    await tryAdminOp('estuary-admin-allow-namespace', { namespace: row.namespace }, `admin-allow ${row.namespace}`);
  }

  for (const row of seed.adminAppGrants ?? []) {
    await tryAdminOp(
      'estuary-admin-grant-app-namespace',
      {
        granteeAppId: scope.appId,
        namespace: row.namespace,
        actions: row.actions ?? 3,
      },
      `admin-grant ${scope.appId}/${row.namespace}`
    );
  }

  let playerPolicyId = (process.env.PLAYER_ACCESS_POLICY_OBJECT_ID || platformContracts.PLAYER_ACCESS_POLICY_OBJECT_ID_TESTNET || '').trim();
  const smokePlayer = playerAddress.toLowerCase();
  if (playerPolicyId.startsWith('0x')) {
    const policyMeta = await readPlayerPolicyMeta(playerPolicyId, rpcUrl);
    if (policyMeta?.ecosystemId && policyMeta.ecosystemId !== scope.ecosystemId) {
      console.warn(
        `Existing player policy ${playerPolicyId} ecosystem_id=${policyMeta.ecosystemId} does not match corridor ${scope.ecosystemId}; creating a new policy.`
      );
      playerPolicyId = '';
    } else if (policyMeta?.player && policyMeta.player !== smokePlayer) {
      console.warn(
        `Existing player policy ${playerPolicyId} is for player ${policyMeta.player}, but smoke player is ${smokePlayer}; creating a new policy for the smoke player.`
      );
      playerPolicyId = '';
    }
  }

  let createPlayerPolicy = Boolean(seed.createPlayerPolicy);
  if (!playerPolicyId.startsWith('0x')) {
    createPlayerPolicy = true;
  }

  if (createPlayerPolicy && !playerPolicyId.startsWith('0x')) {
    try {
      const created = await runOp(
        'estuary-create-player-access-policy',
        {
          playerAddress,
          ecosystemId: scope.ecosystemId,
          senderAddress: playerAddress,
        },
        playerKeypair,
        'create-player-access-policy'
      );
      const fromTx = findCreatedPolicy(created.objectChanges);
      if (fromTx?.startsWith('0x')) playerPolicyId = fromTx;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.toLowerCase().includes('already') && !playerPolicyId.startsWith('0x')) {
        throw err;
      }
      console.warn(`create-player-access-policy: ${msg}`);
    }
  }

  if (!playerPolicyId.startsWith('0x')) {
    console.error('PlayerDataAccessPolicy object ID unknown. Set PLAYER_ACCESS_POLICY_OBJECT_ID or create policy first.');
    process.exit(execute ? 1 : 0);
  }
  console.log(`PlayerDataAccessPolicy ${playerPolicyId}`);

  for (const row of seed.playerGrants ?? []) {
    await runOp(
      'estuary-player-grant-namespace',
      {
        playerAccessPolicyObjectId: playerPolicyId,
        granteeAppId: scope.appId,
        namespace: row.namespace,
        actions: row.actions ?? 3,
        senderAddress: playerAddress,
      },
      playerKeypair,
      `player-grant ${scope.appId}/${row.namespace}`
    );
  }

  if (playerPolicyId.startsWith('0x')) {
    const platformConfigPath = path.join(
      workspaceRoot,
      'Aqueduct Platform',
      'backend',
      'config',
      'contracts.testnet.json'
    );
    const shooterConfigPath = path.join(shooterBackend, 'config', 'contracts.testnet.json');
    const { writeFileSync } = await import('fs');
    for (const [configPath, label] of [
      [platformConfigPath, 'platform'],
      [shooterConfigPath, 'shooter'],
    ]) {
      try {
        const contracts = loadJson(configPath);
        if (contracts.PLAYER_ACCESS_POLICY_OBJECT_ID_TESTNET !== playerPolicyId) {
          contracts.PLAYER_ACCESS_POLICY_OBJECT_ID_TESTNET = playerPolicyId;
          writeFileSync(configPath, `${JSON.stringify(contracts, null, 2)}\n`, 'utf8');
          console.log(`Wrote PLAYER_ACCESS_POLICY_OBJECT_ID_TESTNET to ${label} contracts.testnet.json`);
        }
      } catch (err) {
        console.warn(`Could not persist player policy to ${label} config:`, err?.message || err);
      }
    }
  }

  console.log('\nEstuary grants bootstrap complete.');
  console.log(`PLAYER_ACCESS_POLICY_OBJECT_ID=${playerPolicyId}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
