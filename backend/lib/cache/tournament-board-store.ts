// One leaderboard per tournament, in this process. A score this backend records updates the board.
// Opens read this copy after it has been filled once. The chain is read only while the board is empty.

type BoardRow = { playerAddress: string; value: number };
type Board = { rows: BoardRow[]; complete: boolean };

const SLOT = '__shooterTournamentBoards';

function state(): { boards: Map<string, Board>; pending: Map<string, Map<string, number>> } {
  const slot = globalThis as typeof globalThis & {
    [SLOT]?: { boards: Map<string, Board>; pending: Map<string, Map<string, number>> };
  };
  if (!slot[SLOT]) slot[SLOT] = { boards: new Map(), pending: new Map() };
  return slot[SLOT];
}

function key(objectId: string): string {
  return objectId.trim().toLowerCase();
}

function rankOf(rows: BoardRow[], playerAddress: string) {
  const player = playerAddress.trim().toLowerCase();
  const index = rows.findIndex((row) => row.playerAddress === player);
  return {
    rank: index >= 0 ? index + 1 : null,
    value: index >= 0 ? rows[index].value : 0,
    totalParticipants: rows.length,
  };
}

export function readTournamentRank(
  objectId: string,
  playerAddress: string
): { rank: number | null; value: number; totalParticipants: number } | null {
  const board = state().boards.get(key(objectId));
  if (!board?.complete) return null;
  return rankOf(board.rows, playerAddress);
}

export function rememberTournamentBoard(
  objectId: string,
  rows: Array<{ playerAddress: string; value: number }>
): void {
  const id = key(objectId);
  const sorted = rows
    .filter((row) => typeof row.playerAddress === 'string' && row.playerAddress.startsWith('0x'))
    .map((row) => ({ playerAddress: row.playerAddress.trim().toLowerCase(), value: Number(row.value) || 0 }))
    .sort((a, b) => b.value - a.value);
  const pending = state().pending.get(id);
  state().boards.set(id, { rows: sorted, complete: true });
  if (pending) {
    for (const [player, value] of pending) rememberTournamentScore(objectId, player, value);
    state().pending.delete(id);
  }
}

/** Record this player's score. A higher value replaces their previous one. */
export function rememberTournamentScore(
  objectId: string,
  playerAddress: string,
  value: number
): { rank: number | null; value: number; totalParticipants: number } {
  const id = key(objectId);
  const player = playerAddress.trim().toLowerCase();
  const board = state().boards.get(id);
  if (!board?.complete) {
    const waiting = state().pending.get(id) ?? new Map<string, number>();
    const previous = waiting.get(player) ?? 0;
    waiting.set(player, Math.max(previous, value));
    state().pending.set(id, waiting);
    return { rank: null, value: waiting.get(player) ?? value, totalParticipants: 0 };
  }
  const next = board.rows.filter((row) => row.playerAddress !== player);
  const previous = board.rows.find((row) => row.playerAddress === player);
  const storedValue = previous && previous.value > value ? previous.value : value;
  next.push({ playerAddress: player, value: storedValue });
  next.sort((a, b) => b.value - a.value);
  state().boards.set(id, { rows: next, complete: true });
  return rankOf(next, player);
}
