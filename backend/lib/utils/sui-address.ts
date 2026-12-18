/** True for the all-zero Sui address used as a compile/warmup dummy. */
export function isZeroSuiAddress(address: string | undefined | null): boolean {
  const a = (address ?? '').trim();
  return /^0x0+$/i.test(a);
}
