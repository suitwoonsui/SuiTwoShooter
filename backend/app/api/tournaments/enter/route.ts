// ==========================================
// Tournament Entry API Route
// Executes tournament entry transaction with admin wallet (admin pays gas)
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { getEcosystemIdFromRequest, buildPlatformCallOptions, buildBatchViaChannel, platformTxClient, getCorridorCapabilityObjectIdFromEnv, getAppExecutorCapObjectIdFromEnv } from '@/lib/services/platform/client/platform-client';
import { resolveAppHoldingsObjectId, TICKET_UNIT_KEY } from '@/lib/services/platform/reservoir/wallet-holdings';
import { depositUniqueUnits, readMultiDomainVaultId } from '@/lib/services/tournament/unique-custody';
import { availableTickets, readPlayerTickets } from '@/lib/services/platform/reservoir/ticket-units';
import { getReservoirExecutorWalletForCapOwner } from '@/lib/services/wallet/executor/reservoir-executor-wallet';
import { withApiHandler, getRequestBody, type ApiHandlerContext } from '@/lib/api/api-handler';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { PlatformValidators } from '@/lib/services/platform/validators/platform-validators';
import { PlatformLogger } from '@/lib/services/platform/logging/platform-logger';
import { getConfig } from '@/config/config';
import { isStartProvisionItem, toDynamicProvisionKey } from '@/lib/services/store/catalog/item-id';
import { getTournamentService } from '@/lib/services/tournament/core/tournament-service';
import { commitTournamentEntryMenuCopy } from '@/lib/cache/public-nonuser-data-cache';
import { applyKnownHoldingsChange } from '@/lib/cache/commit-player-copy';

function enterAlreadyOnChain(error: string): boolean {
  const text = error.toLowerCase();
  if (text.includes('already') && text.includes('enter')) return true;
  return text.includes('::station::') && /,\s*32\s*\)/.test(text);
}

// Handle CORS preflight
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(
  async (request: NextRequest, { requestContext }: ApiHandlerContext) => {
    const requestId = requestContext.requestId;
    const body = await getRequestBody<{
      playerAddress: string;
      tournamentObjectId: string;
      /** Anchor session ID (≥ 1). Required so we only consume a ticket when the player can submit scores. Obtain via POST /api/tournaments/create-anchor-session before calling enter. */
      anchorSessionId: number;
      /** Optional start items to consume atomically with tournament entry (orb_level, extra_lives, force_field). */
      items?: Array<{ itemId: string; level: number; quantity: number }>;
      ecosystemId?: string;
    }>(request);

    const { playerAddress, tournamentObjectId, anchorSessionId, items = [] } = body;

    // Hard gate: never allow entry into ended tournaments (or too-early upcoming ones).
    // Entry spends the tournament's ticket fee as fungible unit key `tickets`.
    let entryFeeTickets = 1;
    let tournament: Awaited<ReturnType<ReturnType<typeof getTournamentService>['getTournament']>>['tournament'];
    try {
      const tRes = await getTournamentService().getTournament(tournamentObjectId);
      if (!tRes.success || !tRes.tournament) {
        throw new PlatformError(PlatformErrorCode.INVALID_INPUT, tRes.error || 'Tournament not found');
      }
      const t = tRes.tournament;
      tournament = t;
      entryFeeTickets = Math.max(1, Math.floor(Number(t.entryFeeTickets) || 1));
      const now = Date.now();
      // Use chain-derived start/end times from platform; status is derived locally in tournament-service.
      if (now < Number(t.startTime)) {
        throw new PlatformError(
          PlatformErrorCode.INVALID_INPUT,
          `Tournament has not started yet. Starts at ${new Date(Number(t.startTime)).toLocaleString()}.`
        );
      }
      if (now > Number(t.endTime)) {
        throw new PlatformError(
          PlatformErrorCode.INVALID_INPUT,
          `Tournament has ended. Ended at ${new Date(Number(t.endTime)).toLocaleString()}.`
        );
      }
      if (t.status !== 'active') {
        // Defensive: should be active if now in [start,end], but keep explicit.
        throw new PlatformError(PlatformErrorCode.INVALID_INPUT, `Tournament is not active (status=${t.status}).`);
      }
    } catch (e) {
      // Preserve PlatformError messaging when possible
      if (e instanceof PlatformError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      throw new PlatformError(PlatformErrorCode.INVALID_INPUT, msg || 'Tournament is not enterable.');
    }

    // Participant state: Station entry row exists once per player per tournament event.
    // For each tournament run, we still consume a ticket + start items atomically.
    // IMPORTANT: getPlayerRank returns rank=null until they submit a score — do NOT use rank for this check.
    let alreadyEntered = false;
    try {
      const participation = await getTournamentService().isPlayerParticipant(tournamentObjectId, playerAddress);
      if (participation.success && participation.isParticipant) {
        alreadyEntered = true;
      }
      if (participation.success && !participation.isParticipant) {
        PlatformLogger.info('Tournament entry: pre-check — not in Station entries; attempting chain enter', {
          requestId,
          tournamentObjectId,
          anchorSessionId,
          entryFeeTickets,
          rawItemsCount: Array.isArray(items) ? items.length : 0,
        });
      }
    } catch (e) {
      PlatformLogger.warn('Tournament entry: failed to pre-check participation', {
        requestId,
        playerAddress,
        tournamentObjectId,
        anchorSessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    }

    // Validate required fields
    if (!playerAddress) {
      throw new PlatformError(
        PlatformErrorCode.INVALID_ADDRESS,
        'playerAddress is required'
      );
    }

    // Validate address format
    try {
      PlatformValidators.validateAddress(playerAddress);
    } catch (error) {
      throw new PlatformError(
        PlatformErrorCode.INVALID_ADDRESS,
        'Invalid player address format'
      );
    }

    if (!tournamentObjectId) {
      throw new PlatformError(
        PlatformErrorCode.INVALID_INPUT,
        'tournamentObjectId is required'
      );
    }

    // Only consume a ticket when the player has a valid Anchor session for score submission
    if (
      anchorSessionId === undefined ||
      anchorSessionId === null ||
      typeof anchorSessionId !== 'number' ||
      Number.isNaN(anchorSessionId) ||
      anchorSessionId < 0
    ) {
      PlatformLogger.warn('Tournament entry rejected: invalid anchorSessionId', {
        requestId,
        playerAddressPrefix: typeof playerAddress === 'string' ? `${playerAddress.slice(0, 10)}...` : undefined,
        tournamentObjectIdPrefix: typeof tournamentObjectId === 'string' ? `${tournamentObjectId.slice(0, 10)}...` : undefined,
        anchorSessionId,
        anchorSessionIdType: typeof (anchorSessionId as any),
        entryFeeTickets,
        itemsCount: Array.isArray(items) ? items.length : 0,
      });
      throw new PlatformError(
        PlatformErrorCode.INVALID_SESSION_ID,
        'anchorSessionId is required and must be 0 or greater. Create it via POST /api/tournaments/create-anchor-session before calling enter.'
      );
    }

    // Get app identifier from config for tracking
    const config = getConfig();
    const appId = config.server.appId;

    // Same tournament: we skip if Station already has an entry row (see idempotency above).
    // On-chain enter_station still upserts participant data if invoked without the skip.

    const platformOptions = buildPlatformCallOptions(request);
    const ticketRead = await readPlayerTickets(playerAddress, platformOptions);
    if (!ticketRead.success) {
      throw new PlatformError(PlatformErrorCode.INVALID_ADDRESS, ticketRead.error || 'Failed to read tickets');
    }
    const ticketsToSpend = availableTickets(ticketRead.tickets).slice(0, entryFeeTickets);
    if (ticketsToSpend.length < entryFeeTickets) {
      throw new PlatformError(
        PlatformErrorCode.INVALID_ADDRESS,
        `Need ${entryFeeTickets} ticket${entryFeeTickets === 1 ? '' : 's'}. This wallet has ${availableTickets(ticketRead.tickets).length}.`
      );
    }
    if (!tournament) {
      throw new PlatformError(PlatformErrorCode.INVALID_INPUT, 'Tournament not found');
    }
    const custodyVaultId = await readMultiDomainVaultId(tournamentObjectId);
    const poolDeposit = custodyVaultId
      ? { success: true as const, poolDepositAmountRaw: undefined, poolDepositCoinTypeId: undefined, corridorAdminCapId: undefined }
      : await getTournamentService().entryPoolDepositParams(tournament, ticketsToSpend, entryFeeTickets);
    if (!poolDeposit.success) {
      throw new PlatformError(PlatformErrorCode.INVALID_INPUT, poolDeposit.error);
    }

    const finishEnter = async (extra: Record<string, unknown>, spentTicket: boolean) => {
      const addedTicketUsdCents = spentTicket
        ? ticketsToSpend.reduce((sum, ticket) => sum + (Number(ticket.valuePaidUsdCents) || 0), 0)
        : 0;
      await commitTournamentEntryMenuCopy(tournamentObjectId, playerAddress, addedTicketUsdCents);
      const playerCopy = applyKnownHoldingsChange(playerAddress, {
        ticketDelta: spentTicket && entryFeeTickets > 0 ? -entryFeeTickets : 0,
        items: platformItems.map((item) => ({
          itemKey: item.itemKey,
          level: item.level,
          quantity: item.quantity,
        })),
      });
      return { success: true as const, playerCopy, ...extra };
    };

    // Build + execute one atomic tx: regatta enter (consumes ticket) + optional start-item consume.
    const corridorCap = getCorridorCapabilityObjectIdFromEnv();
    if (!corridorCap?.startsWith('0x')) {
      throw new PlatformError(
        PlatformErrorCode.CONFIG_INVALID,
        'CORRIDOR_CAPABILITY_OBJECT_ID (or _TESTNET/_MAINNET) is required for tournament entry.'
      );
    }
    const executorWallet = await getReservoirExecutorWalletForCapOwner();
    const gameWalletAddress = executorWallet.getAddress();
    const appExecutorCapObjectId = getAppExecutorCapObjectIdFromEnv();
    if (!appExecutorCapObjectId.startsWith('0x')) {
      throw new PlatformError(
        PlatformErrorCode.CONFIG_INVALID,
        'APP_EXECUTOR_CAP_OBJECT_ID is required for tournament entry.'
      );
    }
    const holdingsObjectId = await resolveAppHoldingsObjectId(playerAddress, platformOptions);
    if (!holdingsObjectId) {
      throw new PlatformError(
        PlatformErrorCode.CONFIG_INVALID,
        'No app play wallet for this address. Buy a ticket so the wallet bag is created, then enter again.'
      );
    }

    // Only consume start items at game start. Other items are consumed when activated during gameplay.
    const platformItems = Array.isArray(items)
      ? items
          .filter((i) => i && typeof i.itemId === 'string' && isStartProvisionItem(i.itemId))
          .map((i) => ({ itemKey: toDynamicProvisionKey(i.itemId), level: i.level, quantity: i.quantity }))
          .filter((i) => Number.isInteger(i.level) && i.level > 0 && Number.isInteger(i.quantity) && i.quantity > 0)
      : [];

    PlatformLogger.info('Entering tournament (atomic: ticket, start items, vault deposit)', {
      requestId,
      playerAddress,
      appId,
      tournamentObjectId,
      anchorSessionId,
      ticketCount: entryFeeTickets,
      startItemCount: platformItems.length,
    });

    const ecosystemId = getEcosystemIdFromRequest(request, body);
    PlatformLogger.info('Tournament entry: Channel batch build starting', {
      requestId,
      operationId: 'events-enter',
      ecosystemIdFromRequest: ecosystemId || null,
      tournamentObjectId,
      anchorSessionId,
      ticketCount: entryFeeTickets,
      startItems: platformItems.map((i) => ({ itemKey: i.itemKey, level: i.level, quantity: i.quantity })),
      corridorCapabilityPrefix: corridorCap.slice(0, 14),
      gameWalletAddress: gameWalletAddress,
    });

    const ticketSpends = custodyVaultId
      ? []
      : ticketsToSpend.map((ticket, index) => ({
          id: `ticket-${index}`,
          source: 'reservoir' as const,
          op: 'consume' as const,
          unitKey: TICKET_UNIT_KEY,
          unitId: ticket.unitId,
          scope: 'app' as const,
          actionRef: `enter-ticket:${ticket.unitId}:${anchorSessionId}`,
        }));
    const itemSpends = platformItems.map((item, index) => ({
      id: `item-${index}`,
      source: 'reservoir' as const,
      op: 'consume' as const,
      unitKey: item.itemKey,
      amount: item.quantity,
      scope: 'app' as const,
      actionRef: `enter-item:${item.itemKey}:${index}:${anchorSessionId}`,
    }));
    const lockTickets = async () => {
      if (!custodyVaultId) return;
      const locked = await depositUniqueUnits({
        vaultId: custodyVaultId,
        eventObjectId: tournamentObjectId,
        playerAddress,
        holdingsObjectId,
        units: ticketsToSpend.map((ticket) => ({
          unitId: ticket.unitId,
          metadata: ticket.metadata,
          valuePaidUsdCents: ticket.valuePaidUsdCents,
        })),
        senderAddress: gameWalletAddress,
        keypair: executorWallet.getKeypair(),
        actionPrefix: `enter-unique:${tournamentObjectId.slice(2, 18)}:${anchorSessionId}`,
      });
      if (!locked.success) {
        throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, locked.error ?? 'Failed to deposit entry units');
      }
    };

    if (custodyVaultId && alreadyEntered && itemSpends.length === 0) {
      await lockTickets();
      return finishEnter({ appId, alreadyEntered: true }, entryFeeTickets > 0);
    }

    const batchRes = await buildBatchViaChannel(
      {
        operations: [
          {
            operationId: 'events-enter',
            params: {
              eventObjectId: tournamentObjectId,
              participantAddress: playerAddress,
              playerAddress,
              holdingsObjectId,
              appExecutorCapObjectId,
              corridorCapabilityObjectId: corridorCap,
              gasOwnerAddress: gameWalletAddress,
              ...(poolDeposit.poolDepositAmountRaw
                ? {
                    poolDepositAmountRaw: poolDeposit.poolDepositAmountRaw,
                    poolDepositCoinTypeId: poolDeposit.poolDepositCoinTypeId,
                    corridorAdminCapId: poolDeposit.corridorAdminCapId,
                  }
                : {}),
              ...(alreadyEntered ? { poolDepositOnly: true } : {}),
              // Platform rejects an empty spends array; omit it when there is nothing to spend (e.g. custody-vault tickets, no start items).
              ...([...ticketSpends, ...itemSpends].length > 0 ? { spends: [...ticketSpends, ...itemSpends] } : {}),
            },
          },
        ],
      },
      { ...platformOptions, ecosystemId }
    );

    if (!batchRes.success || !batchRes.transactions?.length) {
      const err = batchRes.errors?.[0] ?? batchRes.error ?? 'Batch build failed';
      PlatformLogger.error('Tournament entry build failed', {
        requestId,
        playerAddress,
        appId,
        tournamentObjectId,
        anchorSessionId,
        errors: batchRes.errors,
        error: err,
        gasEstimateMist: batchRes.gasEstimateMist ?? null,
      });
      throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, err);
    }

    if (alreadyEntered && batchRes.transactions.length > 1) {
      const digests: string[] = [];
      for (const tx of batchRes.transactions) {
        const signedTx = await executorWallet.getKeypair().signTransaction(Buffer.from(tx, 'base64'));
        const multiExec = await platformTxClient.executeSigned(
          { transactionBytesBase64: tx, signature: signedTx.signature },
          {
            ...platformOptions,
            ecosystemId,
            channelExecuteLogContext: {
              requestId,
              phase: 'tournament-enter-already',
              anchorSessionId,
              tournamentObjectId,
              ticketCount: entryFeeTickets,
              startItemCount: platformItems.length,
            },
          }
        );
        if (!multiExec.success) {
          throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, multiExec.error ?? 'Failed to consume entry tickets');
        }
        if (multiExec.digest) digests.push(multiExec.digest);
      }
      await lockTickets();
      return finishEnter({
        transactionDigest: digests[0],
        appId,
        alreadyEntered: true,
      }, entryFeeTickets > 0);
    }

    const txBase64 = batchRes.transactions[0]!;
    PlatformLogger.info('Tournament entry: Channel batch build succeeded', {
      requestId,
      transactionBytesBase64Length: txBase64.length,
      gasEstimateMist: batchRes.gasEstimateMist ?? null,
    });

    const signed = await executorWallet.getKeypair().signTransaction(Buffer.from(txBase64, 'base64'));
    const execRes = await platformTxClient.executeSigned(
      { transactionBytesBase64: txBase64, signature: signed.signature },
      {
        ...platformOptions,
        ecosystemId,
        channelExecuteLogContext: {
          requestId,
          phase: 'tournament-enter',
          anchorSessionId,
          tournamentObjectId,
          ticketCount: entryFeeTickets,
          startItemCount: platformItems.length,
        },
      }
    );

    if (!execRes.success) {
      const err = execRes.error ?? 'Failed to enter tournament';
      const errLower = String(err).toLowerCase();
      const isDynamicFieldDuplicateAdd =
        errLower.includes('identifier("dynamic_field")') &&
        errLower.includes('function_name: some("add")') &&
        errLower.includes(' in command 0');
      const isReservoirBalanceConsumeMissing =
        errLower.includes('identifier("reservoir")') &&
        errLower.includes('function_name: some("consume_balance")') &&
        errLower.includes('}, 3)') &&
        errLower.includes('command 1');

      // Idempotency safety net: if the tx aborts while adding a dynamic field key, it *may* be a duplicate-entry.
      // However, other dynamic_field::add aborts are possible. Verify participation before returning success.
      if (isDynamicFieldDuplicateAdd) {
        PlatformLogger.warn('Tournament entry aborted due to dynamic_field::add; verifying participant state', {
          requestId,
          anchorSessionId,
          playerAddress,
          appId,
          tournamentObjectId,
          ticketCount: entryFeeTickets,
          errorLength: err.length,
          errorPrefix: err.slice(0, 600),
        });
        try {
          const participation = await getTournamentService().isPlayerParticipant(tournamentObjectId, playerAddress);
          if (participation.success && participation.isParticipant) {
            PlatformLogger.info('Tournament entry: participant row exists after dynamic_field::add abort (treat as idempotent success)', {
              requestId,
              anchorSessionId,
              playerAddress,
              appId,
              tournamentObjectId,
            });
            return finishEnter({
              alreadyEntered: true,
              tournamentObjectId,
              playerAddress,
              message: 'Player already entered this tournament; duplicate add aborted on-chain but entry is present.',
            }, false);
          }
          PlatformLogger.error('Tournament entry dynamic_field abort but player not entered', {
            requestId,
            anchorSessionId,
            playerAddress,
            appId,
            tournamentObjectId,
            errorLength: err.length,
            errorPrefix: err.slice(0, 600),
          });
        } catch (e) {
          PlatformLogger.warn('Tournament entry: failed to verify participation after dynamic_field abort', {
            requestId,
            anchorSessionId,
            playerAddress,
            appId,
            tournamentObjectId,
            error: e instanceof Error ? e.message : String(e),
            originalErrorLength: err.length,
            originalErrorPrefix: err.slice(0, 400),
          });
        }
        throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, err);
      }

      // If optional start-item consumption fails due to missing reservoir balance entry,
      // fall back to ticket-only entry (no items) so the player can still enter the tournament.
      if (platformItems.length > 0 && isReservoirBalanceConsumeMissing) {
        PlatformLogger.warn('Tournament entry failed during item consume; retrying ticket-only entry', {
          requestId,
          anchorSessionId,
          playerAddress,
          appId,
          tournamentObjectId,
          ticketCount: entryFeeTickets,
          startItemCount: platformItems.length,
          errorLength: err.length,
          errorPrefix: err.slice(0, 600),
        });

        const retryBatch = await buildBatchViaChannel(
          {
            operations: [
              {
                operationId: 'events-enter',
                params: {
                  eventObjectId: tournamentObjectId,
                  participantAddress: playerAddress,
                  playerAddress,
                  holdingsObjectId,
                  appExecutorCapObjectId,
                  corridorCapabilityObjectId: corridorCap,
                  gasOwnerAddress: gameWalletAddress,
                  ...(poolDeposit.poolDepositAmountRaw
                    ? {
                        poolDepositAmountRaw: poolDeposit.poolDepositAmountRaw,
                        poolDepositCoinTypeId: poolDeposit.poolDepositCoinTypeId,
                        corridorAdminCapId: poolDeposit.corridorAdminCapId,
                      }
                    : {}),
                  ...(alreadyEntered ? { poolDepositOnly: true } : {}),
                  ...(ticketSpends.length > 0 ? { spends: ticketSpends } : {}),
                },
              },
            ],
          },
          { ...platformOptions, ecosystemId }
        );

        if (!retryBatch.success || !retryBatch.transactions?.length) {
          const retryErr = retryBatch.errors?.[0] ?? retryBatch.error ?? 'Batch build failed (retry)';
          PlatformLogger.error('Tournament entry retry build failed', {
            requestId,
            anchorSessionId,
            playerAddress,
            appId,
            tournamentObjectId,
            errors: retryBatch.errors,
            error: retryErr,
          });
          throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, retryErr);
        }

        const retryTxBase64 = retryBatch.transactions[0]!;
        PlatformLogger.info('Tournament entry: retry batch build succeeded (ticket only)', {
          requestId,
          transactionBytesBase64Length: retryTxBase64.length,
        });

        const retrySigned = await executorWallet.getKeypair().signTransaction(Buffer.from(retryTxBase64, 'base64'));
        const retryExec = await platformTxClient.executeSigned(
          { transactionBytesBase64: retryTxBase64, signature: retrySigned.signature },
          {
            ...platformOptions,
            ecosystemId,
            channelExecuteLogContext: {
              requestId,
              phase: 'tournament-enter-retry',
              anchorSessionId,
              tournamentObjectId,
              ticketCount: entryFeeTickets,
              startItemCount: 0,
            },
          }
        );
        if (!retryExec.success) {
          if (enterAlreadyOnChain(String(retryExec.error ?? ''))) {
            await lockTickets();
            return finishEnter({ transactionDigest: retryExec.digest, appId, alreadyEntered: true }, entryFeeTickets > 0);
          }
          PlatformLogger.error('Tournament entry retry execute failed', {
            requestId,
            anchorSessionId,
            playerAddress,
            appId,
            tournamentObjectId,
            errorLength: String(retryExec.error ?? '').length,
            errorPrefix: String(retryExec.error ?? '').slice(0, 600),
          });
          throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, retryExec.error ?? 'Failed to enter tournament (retry)');
        }

        PlatformLogger.info('Tournament entry successful (ticket only; items skipped)', {
          requestId,
          anchorSessionId,
          playerAddress,
          appId,
          tournamentObjectId,
          transactionDigest: retryExec.digest,
        });

        await lockTickets();
        return finishEnter({
          transactionDigest: retryExec.digest,
          appId,
          itemsSkipped: true,
        }, entryFeeTickets > 0);
      }

      if (enterAlreadyOnChain(err)) {
        await lockTickets();
        return finishEnter({ appId, alreadyEntered: true }, entryFeeTickets > 0);
      }
      PlatformLogger.error('Tournament entry execute failed', {
        requestId,
        anchorSessionId,
        playerAddress,
        appId,
        tournamentObjectId,
        errorLength: err.length,
        errorPrefix: err.slice(0, 600),
      });
      throw new PlatformError(PlatformErrorCode.TRANSACTION_FAILED, err);
    }

    PlatformLogger.info('Tournament run start successful (ticket + start items consumed)', {
      requestId,
      anchorSessionId,
      playerAddress,
      appId,
      tournamentObjectId,
      transactionDigest: execRes.digest,
    });

    await lockTickets();
    return finishEnter({
      transactionDigest: execRes.digest,
      appId,
      alreadyEntered,
    }, entryFeeTickets > 0);
  }
);


