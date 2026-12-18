# Data load matrix (shooter)

Index of **what loads today** and **what we want**. The plan for the target is [`SHARED_READ_MODEL_DISCUSSION.md`](../../../../Aqueduct%20Platform/docs/_work/plans/SHARED_READ_MODEL_DISCUSSION.md). [`CACHING_PLAN.md`](../../../../Aqueduct%20Platform/docs/_work/plans/CACHING_PLAN.md) is the detail of today's TTLs. [`RPC_EFFICIENCY_AUDIT.md`](../RPC_EFFICIENCY_AUDIT.md) is the user-flow network notes (UF-01…UF-10).

Locked 2026-12-15. When the one backend starts, it pulls the shared data from the chain and stores it in its own memory. Any number of frontends load that copy. When this backend finishes an on-chain write that changes a shared slice, it updates that slice in memory before it reports success. A player write does the same for the slices it changed: the page copy and this process's copy both land before the player is told it succeeded. A restart clears the process memory and the next start pulls the shared slices again. Hosted KV is not used.

## Two loads

| Load | Who it is for | Where it lives in the target |
| --- | --- | --- |
| **Shared** | Every session, player UI and admin. Store catalog, game config, milestone definitions, public leaderboard, public tournament list | One copy in the one game backend process. Filled at process start when empty. Every frontend reads it from the backend (`GET /api/menu/bootstrap` and the slice GETs). A menu open does not start a chain read when the copy is present |
| **This wallet** | Stats, badge, inventory, balances, tickets, the tournaments this player entered | The frontend loads these when the wallet connects and keeps them in the page. A write reports success only after the page copy, and this process's copy of the slices it changed, both have the new values. Disconnect drops the page copy |

The chain stays the source of truth. This backend's memory is the copy the frontends read. An on-chain write this backend completes updates that memory before the next read.

## Remaining work

| Who | What |
| --- | --- |
| **Shooter backend** | Shared slices are done. Process start loads each empty non-player slice once, on `globalThis`. A player write stores this process's copy, and the page stores its copy, before success. |
| **Operator** | Run one game backend. Frontends connect to it. No KV settings. |
| **Platform** | Done for the player index. Testnet Station latest `0x491785e96b3cbe0f3e6b828b3f0d08779f0a451d6368364821c45bea1bc9f058` (Cap Compatible upgrade 2026-12-15) includes `PlayerStationIndex`, `PlayerIndexKey`, and `EnteredRow`. `GET /api/station/entered` reads that index. Enters from before this upgrade are not backfilled. `GET /api/hydroscope/game-results` still needs `nextCursor` / `hasNextPage` from `get-hydroscope-game-results.ts` on the running Harbor. Do not change the shooter game. |

Token USD prices stay a short quote (`GET /api/prices/tokens`). They are not part of the catalog snapshot.

## As-is and target

| Surface | As-is | Target |
| --- | --- | --- |
| Menu shell + scripts | Browser lazy-loader (UF-01) | Same |
| Process start | `fillNonPlayerPublicDataAtStartup` loads catalog, game config, milestones, the tournament directory, and the leaderboard when that slice is empty. The copy and the in-flight load are on `globalThis`, so a menu bootstrap that arrives during the fill waits on that load. Dev warmup does not call bootstrap. No interval warm | Same |
| Menu bootstrap | `GET /api/menu/bootstrap` reads the shared copies when they exist (`no-store` on the HTTP response). A missing copy is filled by that request | Backend serves the copy already filled at startup. Bootstrap does not start a chain read when those copies exist |
| Store catalog | Admin save calls `notifyPublicStoreCatalogChanged`, which refetches and **writes** `public:store-catalog:v1`. Reads use that snapshot with no TTL. Prices stay off it | Same |
| Game config | After the config transaction is visible, `replaceGameConfigPublicSnapshot` writes `public:game-config:v1`. Reads use that snapshot | Same |
| Milestone definitions | An admin definition save calls `replaceMilestoneDefinitionsPublicSnapshot` and writes `public:milestone-definitions:v1` | Same |
| Token spot prices | Short quote. Not part of either copy | Same |
| Public leaderboard | `lb:row:{sessionId}` plus `lb:ids`, `lb:rev`, and `lb:chain`. Score submit appends that run and returns success only after the row is stored. A retry with the same session writes the row and does not submit a second run. Opening the board reads the store. The first empty store walks chain pages once. A later submit reconciles only events newer than the saved anchor. `limit` is the display window. `totalCount` is the stored size. Tournament runs are not appended here | Same |
| Public tournament list | Create refreshes the stored directory until the new event is in it. Enter, score, cancel, payout, and the lifecycle cycle patch the stored card. Enter adds that tournament to the stored entered list. Past tournaments are the stored ended branch, filled once when empty. Rank is read from the stored board after that board has been filled once | Same |
| Tournament detail (enter prep) | Prefetched list object, else `GET /tournaments/{id}` | That object comes from the shared directory. Chain read only on a miss |
| Tournament enter execute | `POST /tournaments/enter` deposits the ticket and stores the public list, the entered list, credits, tickets, and inventory before it returns. The page stores that copy before the game starts. The ticket's dollars stay on the ticket. MEWS for that amount is bought during the grace window, while the coin vault still accepts deposits | Same |
| Wallet connect burst | One `GameDataFlow` load. A second connect event for that wallet waits on it. Credits use the warm's stored read. Entered tournaments are read after that warm. Disconnect clears the page copy | The wallet load. Shared slices still come from the backend copy |
| Stats | Loaded on connect into `apiRequestCache` `stats:${address}`. A regular-game score stores the new stats in the page and in this process before "Score recorded." A tournament score leaves regular-game stats as they were. No timer expiry | Same |
| Game pass credits / tickets | Loaded on connect into `GamePassService`. A purchase, credit spend, or enter stores the new counts before success. No timer expiry | Same |
| Inventory / holdings | Loaded on connect into `PlayerInventoryCache`. A purchase, start, or consume stores the new snapshot before success. No timer expiry | Same |
| Badge | Loaded on connect into `BadgeService` memory. A mint or upgrade stores the badge before success. No timer expiry | Same |
| My entered tournaments | Loaded on connect into `__prefetchedMyTournaments`. Enter stores the new list in this process and in the page before success. A tournament score stores that player's score on the list before success | Same |

## Layers today

| Layer | Name in code | Shared across instances? |
| --- | --- | --- |
| **Process copy** | `public-nonuser-data-cache.ts`, `leaderboard-kv-store.ts`, `player-entered-store.ts` on `globalThis` | One backend process, including the startup compile and the API routes |
| **Browser cache** | `apiRequestCache`, `PlayerInventoryCache`, `__prefetched*`, GamePassService TTL | This tab |
| **Chain** | Harbor Sonar / Hydroscope / Channel execute | Source of truth for writes and for cold misses |

```text
process start → if the non-player copy is empty, load it once from Harbor
              → if it is already in this process, read that copy
click → browser (any session) → game backend → that copy
                               ↘ this wallet → Harbor → Sui
write the backend handles → chain, then that copy, then success
player write → chain, then that wallet's page copy and this process's copy, then success
```

## Operator note

One game backend. Its memory is the copy. A restart clears it, and the next start fills it again from the platform. The first empty leaderboard fill still needs `GET /api/hydroscope/game-results` to return `nextCursor` (`get-hydroscope-game-results.ts`).

## Related code

- Backend: `apps/shooter-game/backend/lib/cache/public-nonuser-data-cache.ts`, `leaderboard-kv-store.ts`, `player-entered-store.ts`
- Frontend: `api-request-cache.js`, `player-inventory-cache.js`, `game-data-flow-*.js`, `tournament-modal.js`, `game-pass-service.js`
