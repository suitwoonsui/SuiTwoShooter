// App-scope PlayerHoldingsV2 owners. Pages the platform wallet-holdings list, including shared bags.

import {
  platformGamePassClient,
  type CallPlatformBackendOptions,
} from '@/lib/services/platform/client/platform-client';

export async function listAppPlayerWallets(options?: CallPlatformBackendOptions): Promise<string[]> {
  const wallets: string[] = [];
  let scanCursor: string | undefined;
  for (let page = 0; page < 25; page++) {
    const result = await platformGamePassClient.listPlayers({
      ...options,
      limit: 80,
      scanCursor,
    });
    if (!result.success) {
      throw new Error(result.error ?? 'Failed to list player wallets');
    }
    for (const player of result.players ?? []) {
      const address = player.address?.trim().toLowerCase();
      if (address?.startsWith('0x')) wallets.push(address);
    }
    if (!result.truncated || !result.nextScanCursor) break;
    scanCursor = result.nextScanCursor;
  }
  return [...new Set(wallets)];
}
