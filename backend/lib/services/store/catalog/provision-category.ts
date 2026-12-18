// App-owned Provisions category codes. The platform stores a u8 and does not interpret names.

export type ProvisionCategoryName = 'defensive' | 'offensive' | 'tactical' | 'utility';

export const PROVISION_CATEGORY_CODE: Record<ProvisionCategoryName, number> = {
  defensive: 0,
  offensive: 1,
  tactical: 2,
  utility: 3,
};

const NAME_BY_CODE: Record<number, ProvisionCategoryName> = {
  0: 'defensive',
  1: 'offensive',
  2: 'tactical',
  3: 'utility',
};

export function provisionCategoryToU8(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 255) return raw;
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (key in PROVISION_CATEGORY_CODE) return PROVISION_CATEGORY_CODE[key as ProvisionCategoryName];
    if (/^\d+$/.test(key)) {
      const n = Number(key);
      if (Number.isInteger(n) && n >= 0 && n <= 255) return n;
    }
  }
  return PROVISION_CATEGORY_CODE.utility;
}

export function provisionCategoryFromChain(raw: unknown): ProvisionCategoryName {
  if (typeof raw === 'number' && NAME_BY_CODE[raw]) return NAME_BY_CODE[raw];
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (key in PROVISION_CATEGORY_CODE) return key as ProvisionCategoryName;
    if (/^\d+$/.test(key) && NAME_BY_CODE[Number(key)]) return NAME_BY_CODE[Number(key)];
  }
  return 'utility';
}
