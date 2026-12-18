// Per-wallet entered-tournament list. Filled when that wallet connects.
// The map lives on globalThis so every compiled copy of this process reads the same list.

const KEY_PREFIX = 'player:entered:v1:';

export type StoredEnteredTournaments = {
  tournaments: unknown[];
  savedAt: number;
};

const ENTERED_SLOT = '__shooterPlayerEntered';

function enteredMemory(): Map<string, StoredEnteredTournaments> {
  const slot = globalThis as typeof globalThis & {
    [ENTERED_SLOT]?: Map<string, StoredEnteredTournaments>;
  };
  if (!slot[ENTERED_SLOT]) slot[ENTERED_SLOT] = new Map();
  return slot[ENTERED_SLOT];
}

const memory = enteredMemory();

function key(address: string): string {
  return `${KEY_PREFIX}${address.trim().toLowerCase()}`;
}

export async function readPlayerEnteredTournaments(address: string): Promise<StoredEnteredTournaments | null> {
  return memory.get(key(address)) ?? null;
}

export async function writePlayerEnteredTournaments(address: string, tournaments: unknown[]): Promise<void> {
  memory.set(key(address), { tournaments, savedAt: Date.now() });
}

/** Add one tournament to the stored entered list. Does not read the chain. */
export async function rememberPlayerEnteredTournament(address: string, tournament: { objectId?: string }): Promise<void> {
  const saved = await readPlayerEnteredTournaments(address);
  const rows = saved?.tournaments ?? [];
  const objectId = tournament.objectId;
  if (
    objectId &&
    rows.some((row) => row && typeof row === 'object' && (row as { objectId?: string }).objectId === objectId)
  ) {
    return;
  }
  await writePlayerEnteredTournaments(address, [...rows, tournament]);
}
