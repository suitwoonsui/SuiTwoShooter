// ==========================================
// Transaction Status (chain-confirmed) API Route
// Confirm through platform Sonar (gRPC), not GraphQL or public JSON-RPC.
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler, getDigestParam } from '@/lib/api/api-handler';
import { platformSonarClient } from '@/lib/services/platform/client/platform-client';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

type SonarTx = {
  digest?: string;
  effects?: { status?: { status?: string; error?: string } };
};

export const GET = withApiHandler(
  async (_request: NextRequest, context: { params: Promise<{ digest: string }> }) => {
    const digest = await getDigestParam(context.params);
    let tx: SonarTx | null = null;
    try {
      tx = (await platformSonarClient.getTransactionBlock({
        digest,
        options: { showEffects: true },
      })) as SonarTx;
    } catch (error) {
      return {
        success: true,
        digest,
        exists: false,
        confirmed: false,
        status: 'unknown',
        error: error instanceof Error ? error.message : 'Transaction not found',
      };
    }

    if (!tx?.digest && !tx?.effects) {
      return { success: true, digest, exists: false, confirmed: false, status: 'unknown' };
    }

    const raw = String(tx.effects?.status?.status || '').toLowerCase();
    const status = raw === 'success' ? 'success' : raw === 'failure' ? 'failure' : 'unknown';
    return {
      success: true,
      digest: tx.digest || digest,
      exists: true,
      confirmed: status === 'success' || status === 'failure',
      status,
      ...(status === 'failure'
        ? { error: tx.effects?.status?.error || 'Transaction failed on chain' }
        : {}),
    };
  }
);
