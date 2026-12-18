/**
 * Runs once when the Next.js server starts.
 * In development, warms critical API routes after a short delay so the first
 * user request doesn't pay for cold compilation.
 */
const WARMUP_DUMMY_ADDRESS = '0x0000000000000000000000000000000000000000000000000000000000000000';

export async function register() {
  // Best-effort: ensure Anchor registry exists for this app as early as possible.
  // Disable with ANCHOR_REGISTRY_WARM_ENABLED=false.
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.ANCHOR_REGISTRY_WARM_ENABLED !== 'false') {
    const jitterMs = Math.floor(Math.random() * 5_000);
    setTimeout(() => {
      const run = async () => {
        const { PlatformLogger } = await import('@/lib/services/platform/logging/platform-logger');
        try {
          const {
            platformAnchorClient,
            platformTxClient,
            buildPlatformCallOptions,
            getCorridorAdminCapabilityObjectIdFromEnv,
          } = await import('@/lib/services/platform/client/platform-client');
          const { getAdminWalletService } = await import('@/lib/services/wallet/admin/admin-wallet-service');

          const adminCap = getCorridorAdminCapabilityObjectIdFromEnv();
          if (!adminCap?.startsWith('0x')) {
            PlatformLogger.warn('Anchor registry warmup skipped: missing CorridorAdminCap in config', {
              hasAdminCap: Boolean(adminCap),
            });
            return;
          }

          const adminWallet = getAdminWalletService();
          const platformOptions = buildPlatformCallOptions(null, null, {
            corridorAdminCapabilityObjectId: adminCap,
          });

          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              PlatformLogger.info('Anchor registry warmup attempt start', {
                attempt,
                senderPrefix: adminWallet.getAddress().slice(0, 10) + '...',
                corridorAdminCapPrefix: adminCap.slice(0, 10) + '...',
              });
              const regBuild = await platformAnchorClient.buildCreateRegistry(
                { senderAddress: adminWallet.getAddress() },
                platformOptions
              );

              // If registry already exists, platform may return an error string; treat that as success.
              const err = (regBuild.success ? '' : regBuild.error || '').toLowerCase();
              const alreadyExists =
                err.includes('already') ||
                err.includes('exists') ||
                err.includes('registry already') ||
                err.includes('duplicate');
              if (!regBuild.success) {
                PlatformLogger.warn('Anchor registry warmup build failed', {
                  attempt,
                  error: regBuild.error,
                });
                if (alreadyExists) {
                  PlatformLogger.info('Anchor registry warmup: already initialized', { attempt });
                  return;
                }
                throw new Error(regBuild.error ?? 'Failed to build Anchor registry init transaction');
              }

              if (!regBuild.transaction) {
                PlatformLogger.info('Anchor registry warmup: no transaction returned (assuming initialized)', { attempt });
                return;
              }

              const signedReg = await adminWallet
                .getKeypair()
                .signTransaction(Buffer.from(regBuild.transaction, 'base64'));
              const regExec = await platformTxClient.executeSigned(
                { transactionBytesBase64: regBuild.transaction, signature: signedReg.signature },
                platformOptions
              );

              const execErr = (regExec.success ? '' : regExec.error || '').toLowerCase();
              if (!regExec.success) {
                PlatformLogger.warn('Anchor registry warmup exec failed', {
                  attempt,
                  error: regExec.error,
                });
                const execAlreadyExists = execErr.includes('already') || execErr.includes('exists') || execErr.includes('duplicate');
                if (execAlreadyExists) {
                  PlatformLogger.info('Anchor registry warmup: already initialized (exec)', { attempt });
                  return;
                }
                throw new Error(regExec.error ?? 'Failed to execute Anchor registry init transaction');
              }

              PlatformLogger.info('Anchor registry warmup: initialized', { attempt, digest: regExec.digest });
              return;
            } catch (e) {
              PlatformLogger.warn('Anchor registry warmup attempt failed', {
                attempt,
                error: e instanceof Error ? e.message : String(e),
              });
              // simple backoff: 1s, 2s, 4s
              await new Promise((r) => setTimeout(r, 1_000 * Math.pow(2, attempt - 1)));
            }
          }
        } catch (e) {
          PlatformLogger.warn('Anchor registry warmup failed (non-fatal)', {
            error: e instanceof Error ? e.message : String(e),
          });
        }
      };
      void run();
    }, jitterMs);
  }

  // Fill the non-player copy once when this process starts and the copy is empty.
  // A slice already stored is read and not fetched again. Writes replace a slice later.
  // Disable with PUBLIC_NONPLAYER_STARTUP_FILL_ENABLED=false.
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.PUBLIC_NONPLAYER_STARTUP_FILL_ENABLED !== 'false') {
    const jitterMs = Math.floor(Math.random() * 5_000);
    setTimeout(() => {
      void (async () => {
        try {
          const { fillNonPlayerPublicDataAtStartup } = await import('@/lib/cache/public-nonuser-data-cache');
          await fillNonPlayerPublicDataAtStartup();
        } catch (_) {
          // fillNonPlayerPublicDataAtStartup logs each slice. Import failures stay non-fatal.
        }
      })();
    }, jitterMs);
  }

  // Lifecycle cycle (E28): the app owns it. In production the host scheduler calls GET /api/cron/lifecycle
  // (Vercel Cron today via vercel.json; any other host's cron works the same way). For local dev and
  // self-hosted long-running servers, set LIFECYCLE_LOCAL_INTERVAL_MS (e.g. 60000) to run it in-process.
  // Defaults to 60s in development, off otherwise. Set to 0 to disable.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const raw = process.env.LIFECYCLE_LOCAL_INTERVAL_MS;
    const parsed = raw !== undefined && raw !== '' ? Number(raw) : NaN;
    const intervalMs = Number.isFinite(parsed)
      ? parsed
      : process.env.NODE_ENV === 'development'
        ? 60_000
        : 0;
    if (intervalMs >= 5_000) {
      const jitterMs = 10_000 + Math.floor(Math.random() * 5_000);
      setTimeout(() => {
        const run = async () => {
          try {
            const { runLifecycleCycle } = await import('@/lib/services/tournament/lifecycle/run-lifecycle-cycle');
            await runLifecycleCycle();
          } catch (_) {
            // runLifecycleCycle never throws; import failures are non-fatal here.
          }
        };
        void run();
        setInterval(() => {
          void run();
        }, intervalMs);
      }, jitterMs);
    }
  }

  if (process.env.NODE_ENV === 'development' && process.env.NEXT_RUNTIME === 'nodejs') {
    const port = process.env.PORT || '3001';
    const base = `http://127.0.0.1:${port}`;
    // Schedule warmup after the server is listening (register completes before server starts).
    setTimeout(() => {
      // Compile player routes only. Shared slices are filled at startup; warmup does not
      // request menu bootstrap. Platform Harbor owns module-route compile.
      fetch(
        `${base}/api/warmup?source=server_warmup&dummyAddress=${encodeURIComponent(
          WARMUP_DUMMY_ADDRESS
        )}&limit=10`
      ).catch(() => {});
    }, 5000);
  }
}
