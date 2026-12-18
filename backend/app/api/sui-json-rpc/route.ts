// ==========================================
// Compatibility shim: browser JSON-RPC method names → platform Sonar (gRPC).
// Public Sui JSON-RPC is gone. New callers should use game /api/wallet/token-balance
// or platform POST /api/sonar/batch. This route keeps a few read methods working
// for leftover wallet/UI clients without talking to fullnode JSON-RPC.
// ==========================================

import { NextRequest, NextResponse } from 'next/server';
import { getCorsHeaders, handleCorsPreflight } from '@/lib/cors';
import { platformSonarClient } from '@/lib/services/platform/client/platform-client';

const ALLOWED = new Set([
  'suix_getBalance',
  'suix_getCoins',
  'sui_getObject',
  'sui_getTransactionBlock',
]);

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export async function POST(request: NextRequest) {
  const cors = getCorsHeaders(request);
  const headers = { ...cors, 'Content-Type': 'application/json' };

  let rpc: { jsonrpc?: string; id?: unknown; method?: string; params?: unknown };
  try {
    rpc = (await request.json()) as typeof rpc;
  } catch {
    return NextResponse.json(
      { jsonrpc: '2.0', error: { code: -32700, message: 'Invalid body' }, id: null },
      { status: 400, headers }
    );
  }

  const id = rpc.id ?? null;
  const method = typeof rpc.method === 'string' ? rpc.method : '';
  const params = Array.isArray(rpc.params) ? rpc.params : [];

  if (!ALLOWED.has(method)) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message:
            'JSON-RPC on public fullnodes is gone. Use game /api/wallet/token-balance or platform Sonar (POST /api/sonar/batch).',
        },
      },
      { status: 410, headers }
    );
  }

  try {
    let result: unknown;
    if (method === 'suix_getBalance') {
      const owner = String(params[0] ?? '');
      const coinType = typeof params[1] === 'string' ? params[1] : undefined;
      result = await platformSonarClient.getBalance({ owner, coinType });
    } else if (method === 'suix_getCoins') {
      const owner = String(params[0] ?? '');
      const coinType = typeof params[1] === 'string' ? params[1] : undefined;
      const cursor = typeof params[2] === 'string' ? params[2] : undefined;
      const limit = typeof params[3] === 'number' ? params[3] : 50;
      result = await platformSonarClient.getCoins({ owner, coinType, cursor, limit });
    } else if (method === 'sui_getObject') {
      const objectId = String(params[0] ?? '');
      const options = params[1] && typeof params[1] === 'object' ? (params[1] as Record<string, boolean>) : { showContent: true };
      result = await platformSonarClient.getObject(objectId, options);
    } else {
      const digest = String(params[0] ?? '');
      const options = params[1] && typeof params[1] === 'object' ? (params[1] as Record<string, unknown>) : { showEffects: true };
      result = await platformSonarClient.getTransactionBlock({ digest, options });
    }
    return NextResponse.json({ jsonrpc: '2.0', id, result }, { headers });
  } catch (err) {
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : 'Sonar read failed' },
      },
      { status: 502, headers }
    );
  }
}
