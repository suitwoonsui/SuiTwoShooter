// Craft checks the signer's own PlayerDataAccessPolicy. The contract file holds the
// operator policy from onboarding; other players each need their own shared policy.
// Chain reads go through platform Sonar (gRPC + indexed GraphQL), not graphql.sui.io.
import { getConfig } from '@/config/config';
import { getContractConfig, pickNetworked } from '@/config/contract-config';
import { platformSonarClient } from '@/lib/services/platform/client/platform-client';

const POLICY_TYPE_SUFFIX = '::access_policy::PlayerDataAccessPolicy';
const CACHE_MS = 10 * 60 * 1000;

type CachedPolicy = { objectId: string; at: number };
const policyByPlayer = new Map<string, CachedPolicy>();

type PolicyJson = {
  player?: string;
  ecosystem_id?: unknown;
};

type SonarObjectData = {
  objectId?: string;
  type?: string;
  content?: { type?: string; fields?: PolicyJson };
};

type SonarTx = {
  digest?: string;
  effects?: { status?: { status?: string } };
  objectChanges?: Array<{ type?: string; objectId?: string }>;
};

type SonarTypeScan = {
  objects?: Array<{ objectId?: string; contents?: PolicyJson | null }>;
  nextCursor?: string | null;
  hasNextPage?: boolean;
};

function configuredPolicyObjectId(): string {
  const config = getConfig();
  return pickNetworked(
    getContractConfig(config.sui.network),
    config.sui.network,
    'PLAYER_ACCESS_POLICY_OBJECT_ID'
  ).trim();
}

function utf8FromChain(value: unknown): string {
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  if (Array.isArray(value)) return Buffer.from(value as number[]).toString('utf8');
  if (typeof value !== 'string' || !value) return '';
  const trimmed = value.trim();
  if (/^[A-Za-z0-9+/]+=*$/.test(trimmed) && trimmed.length % 4 === 0) {
    try {
      const asUtf8 = Buffer.from(trimmed, 'base64').toString('utf8');
      if (asUtf8 && !/[\u0000-\u0008\u000e-\u001f]/.test(asUtf8)) return asUtf8;
    } catch {
      /* already utf8 */
    }
  }
  return trimmed;
}

function sonarObjectData(raw: unknown): SonarObjectData | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = (raw as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  return data as SonarObjectData;
}

function remember(playerAddress: string, objectId: string): string {
  policyByPlayer.set(playerAddress.toLowerCase(), { objectId, at: Date.now() });
  return objectId;
}

function cached(playerAddress: string): string | null {
  const hit = policyByPlayer.get(playerAddress.toLowerCase());
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_MS) {
    policyByPlayer.delete(playerAddress.toLowerCase());
    return null;
  }
  return hit.objectId;
}

async function readMoveObject(objectId: string): Promise<{ type: string; json: PolicyJson } | null> {
  const data = sonarObjectData(
    await platformSonarClient.getObject(objectId, { showContent: true, showType: true })
  );
  if (!data) return null;
  const type = (data.type || data.content?.type || '').trim();
  const json = data.content?.fields;
  if (!type || !json) return null;
  return { type, json };
}

async function policyMatches(
  objectId: string,
  playerAddress: string,
  ecosystemId: string
): Promise<boolean> {
  const read = await readMoveObject(objectId);
  if (!read?.type.endsWith(POLICY_TYPE_SUFFIX)) return false;
  const player = (read.json.player ?? '').toLowerCase();
  return player === playerAddress.toLowerCase() && utf8FromChain(read.json.ecosystem_id) === ecosystemId;
}

async function templatePolicy(): Promise<{ type: string; ecosystemId: string; player: string; objectId: string }> {
  const objectId = configuredPolicyObjectId();
  if (!objectId.startsWith('0x')) {
    throw new Error('PLAYER_ACCESS_POLICY_OBJECT_ID is required to find player access policies.');
  }
  const read = await readMoveObject(objectId);
  if (!read?.type.endsWith(POLICY_TYPE_SUFFIX)) {
    throw new Error('Configured player access policy object is not a PlayerDataAccessPolicy.');
  }
  const ecosystemId = utf8FromChain(read.json.ecosystem_id);
  const player = (read.json.player ?? '').trim();
  if (!ecosystemId || !player.startsWith('0x')) {
    throw new Error('Configured player access policy is missing ecosystem id or player.');
  }
  return { type: read.type, ecosystemId, player, objectId };
}

async function findPolicyByScan(playerAddress: string, policyType: string, ecosystemId: string): Promise<string | null> {
  let cursor: string | null = null;
  for (let page = 0; page < 4; page += 1) {
    const data = (await platformSonarClient.queryObjectsByType({
      type: policyType,
      first: 50,
      after: cursor,
    })) as SonarTypeScan;
    for (const node of data.objects ?? []) {
      const address = node.objectId?.trim() ?? '';
      const json = node.contents;
      if (!address.startsWith('0x') || !json) continue;
      const player = (json.player ?? '').toLowerCase();
      if (player === playerAddress.toLowerCase() && utf8FromChain(json.ecosystem_id) === ecosystemId) {
        return address;
      }
    }
    if (!data.hasNextPage) break;
    cursor = data.nextCursor ?? null;
    if (!cursor) break;
  }
  return null;
}

async function findPolicyCreatedByDigest(
  digest: string,
  playerAddress: string,
  ecosystemId: string
): Promise<'pending' | 'missing' | string> {
  let tx: SonarTx;
  try {
    tx = (await platformSonarClient.getTransactionBlock({
      digest,
      options: { showEffects: true, showObjectChanges: true },
    })) as SonarTx;
  } catch {
    return 'pending';
  }
  const status = (tx.effects?.status?.status ?? '').toLowerCase();
  if (!status) return 'pending';
  if (status !== 'success') return 'missing';
  const created = (tx.objectChanges ?? []).filter(
    (row) => row.type === 'created' && row.objectId?.startsWith('0x')
  );
  for (const row of created) {
    const address = row.objectId!.trim();
    if (await policyMatches(address, playerAddress, ecosystemId)) return address;
  }
  return 'pending';
}

export async function resolvePlayerAccessPolicyForCraft(args: {
  playerAddress: string;
  playerPolicyDigest?: string;
}): Promise<
  | { status: 'ready'; playerAccessPolicyObjectId: string }
  | { status: 'create'; ecosystemId: string }
  | { status: 'pending' }
  | { status: 'error'; error: string }
> {
  const playerAddress = args.playerAddress.trim();
  const digest = args.playerPolicyDigest?.trim() ?? '';
  const known = cached(playerAddress);
  if (known) return { status: 'ready', playerAccessPolicyObjectId: known };

  try {
    const template = await templatePolicy();
    if (template.player.toLowerCase() === playerAddress.toLowerCase()) {
      return { status: 'ready', playerAccessPolicyObjectId: remember(playerAddress, template.objectId) };
    }
    if (digest) {
      const fromTx = await findPolicyCreatedByDigest(digest, playerAddress, template.ecosystemId);
      if (typeof fromTx === 'string') {
        return { status: 'ready', playerAccessPolicyObjectId: remember(playerAddress, fromTx) };
      }
      if (fromTx === 'missing') {
        return { status: 'error', error: 'Player access policy transaction did not create a policy. Try the merge again.' };
      }
    }
    const scanned = await findPolicyByScan(playerAddress, template.type, template.ecosystemId);
    if (scanned) return { status: 'ready', playerAccessPolicyObjectId: remember(playerAddress, scanned) };
    if (digest) return { status: 'pending' };
    return { status: 'create', ecosystemId: template.ecosystemId };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : 'Failed to look up the player access policy.' };
  }
}
