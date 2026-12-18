# Tournament Lifecycle and Rewards Flow

The app owns the tournament lifecycle (E27/E28). The platform provides Station reads and unsigned transaction builds; this app decides when to run them and signs with its own wallet. Identity for platform calls is from the **corridor cap** (env); no ecosystemId/appId are sent.

---

## 1. Lifecycle (app-owned cron)

`runLifecycleCycle()` in `lib/services/tournament/lifecycle/run-lifecycle-cycle.ts` is one idempotent pass:

1. **Advance.** Open-list events past `end + grace` (`GET /api/station?status=due` on the platform) get the public `advance_station_event` (open -> pending). The call is Clock-gated on chain, so an early or duplicate call just aborts.
2. **Distribute.** Pending-list tournaments (`status=pending`) are distributed when auto-distribute is on (Helm `event_distribution_config`, overridable per event), skipping events whose distribution is COMPLETED or has used up `max_retries`. Distribution ends with the on-chain mark-complete (pending -> done).
3. **Refresh** the public tournament listing cache.

Truth is on chain. The only process-local state is a short in-memory lock and a failure backoff; losing either only means a harmless repeat attempt.

**Who calls it** (host-agnostic):

| Host | Trigger |
|---|---|
| Vercel (today) | Vercel Cron from `vercel.json` -> `GET /api/cron/lifecycle` (set `CRON_SECRET`) |
| Any other host | Point that host's cron at `GET /api/cron/lifecycle` with `Authorization: Bearer <CRON_SECRET>` or the admin API key |
| Local dev / long-running self-hosted | `LIFECYCLE_LOCAL_INTERVAL_MS` (default 60000 in development, off otherwise; 0 disables) runs it in-process from `instrumentation.ts` |

Tide is retired platform-wide; there are no lifecycle callbacks into this app.

## 2. Listing

Station status is Clock-true (no start flip): **upcoming** `now < start`, **active** `start <= now <= end + grace`. The open list holds both; ended-past-grace rows wait for the advance above. This app's Station root enables the open, pending and done lists (`list_flags = 7`), chosen at root create.

## 3. Distribution (`lib/services/tournament/distribute-event.ts`)

`distributeEventRewards(eventObjectId)` is shared by the cycle and the manual route:

1. Settle unique-item custody.
2. Platform `distribute-build` returns the payout transactions (vault release or close-empty, items, credits).
3. The corridor admin wallet signs and submits each; a CorridorAdminCap type mismatch retries once with the previous cap.
4. `markRewardsDistributed` on chain, then `distribution-complete` is reported to the platform. Any failure reports `distribution-failed` (which increments the retry counter).
5. A glacier vault that a prior run already released counts as done and the mark step still runs.

Submit-score never triggers distribution; after grace it rejects with "Tournament has ended and grace period has expired."

## 4. Manual controls

| Control | Route |
|---|---|
| Distribute one event now | `POST /api/admin/tournaments/distribute-by-event` `{ eventObjectId }` (API key) |
| Admin button | `POST /api/admin/tournaments/[id]/distribute-rewards` |
| Clear a failed distribution | `POST /api/admin/tournaments/[id]/retry-distribution` (resets retry count; the next cycle retries) |

## 5. Files

| File | Role |
|---|---|
| `lib/services/tournament/lifecycle/run-lifecycle-cycle.ts` | The cycle |
| `app/api/cron/lifecycle/route.ts` | HTTP entry for any scheduler |
| `lib/services/tournament/distribute-event.ts` | Shared distribution implementation |
| `app/api/admin/tournaments/distribute-by-event/route.ts` | Manual trigger |
| `vercel.json` | Vercel Cron schedule |
| `docs/_archive/legacy/tide-retired/routes/` (repo: `apps/shooter-game/docs/_archive/...`) | Retired Tide callback routes, kept for reference |
