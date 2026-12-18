// Player merge eligibility comes from Aquifer recipe inputs.
// List via platform GET api/aquifer/definitions (Sonar-backed KV read), not the game's own GraphQL.
import { bcs } from '@mysten/bcs';
import {
  callPlatformBackend,
  getAquiferDefinitionStoreObjectIdFromEnv,
} from '@/lib/services/platform/client/platform-client';

const RECIPE_PREFIX = 'reservoir_merge_recipe:';

const BalanceQtyBcs = bcs.struct('BalanceQty', {
  balance_key: bcs.vector(bcs.u8()),
  qty: bcs.u64(),
});

const MergeRecipeBcs = bcs.struct('MergeRecipe', {
  inputs: bcs.vector(BalanceQtyBcs),
  outputs: bcs.vector(BalanceQtyBcs),
});

export type MergeRecipeLeg = { balanceKey: string; qty: number };

export type ListedMergeRecipe = {
  recipeId: string;
  inputs: MergeRecipeLeg[];
  outputs: MergeRecipeLeg[];
};

function legsFrom(rows: Array<{ balance_key: number[]; qty: bigint | number | string }> | undefined): MergeRecipeLeg[] {
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => ({
      balanceKey: Buffer.from(row.balance_key ?? []).toString('utf8'),
      qty: Number(row.qty),
    }))
    .filter((row) => row.balanceKey.length > 0 && Number.isInteger(row.qty) && row.qty > 0);
}

function decodeRecipe(key: string, valueBase64: string): ListedMergeRecipe | null {
  if (!key.startsWith(RECIPE_PREFIX)) return null;
  try {
    const parsed = MergeRecipeBcs.parse(Buffer.from(valueBase64, 'base64')) as unknown as {
      inputs: Array<{ balance_key: number[]; qty: bigint | number | string }>;
      outputs: Array<{ balance_key: number[]; qty: bigint | number | string }>;
    };
    const inputs = legsFrom(parsed.inputs);
    const outputs = legsFrom(parsed.outputs);
    if (inputs.length < 1 || outputs.length < 1) return null;
    return { recipeId: key.slice(RECIPE_PREFIX.length), inputs, outputs };
  } catch {
    return null;
  }
}

export async function listMergeRecipes(): Promise<ListedMergeRecipe[]> {
  const storeId = getAquiferDefinitionStoreObjectIdFromEnv();
  const query = storeId.startsWith('0x')
    ? `?scope=app&definitionStoreObjectId=${encodeURIComponent(storeId)}`
    : '?scope=app';
  const res = await callPlatformBackend<{
    success: boolean;
    definitions?: Array<{ key: string; value: string }>;
    error?: string;
  }>(`api/aquifer/definitions${query}`, { method: 'GET' });
  if (!res.success) {
    throw new Error(res.error || 'Failed to list Aquifer definitions');
  }

  const recipes: ListedMergeRecipe[] = [];
  for (const entry of res.definitions ?? []) {
    const recipe = decodeRecipe(entry.key, entry.value);
    if (recipe) recipes.push(recipe);
  }
  recipes.sort((a, b) => a.recipeId.localeCompare(b.recipeId));
  return recipes;
}
