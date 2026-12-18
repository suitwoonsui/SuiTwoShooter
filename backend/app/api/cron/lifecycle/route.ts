// ==========================================
// Cron: tournament lifecycle cycle (E28)
// ==========================================
// Any scheduler may call this (Vercel Cron today; another host's cron, a systemd timer, or a manual
// curl later). It runs one idempotent pass: advance ended events to pending, distribute rewards,
// refresh the listing. Safe to call as often as you like.
//
// Auth (either):
//   - Authorization: Bearer ${CRON_SECRET}   (Vercel Cron sends this when CRON_SECRET is set)
//   - the game admin API key (X-API-Key / Authorization: Bearer)

import { NextRequest, NextResponse } from 'next/server';
import { verifyApiKey } from '@/lib/auth';
import { runLifecycleCycle } from '@/lib/services/tournament/lifecycle/run-lifecycle-cycle';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function isCronAuthorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (secret) {
    const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
    if (token && token === secret) return true;
  }
  return verifyApiKey(request);
}

async function handle(request: NextRequest): Promise<NextResponse> {
  if (!isCronAuthorized(request)) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  const result = await runLifecycleCycle();
  return NextResponse.json({ success: true, ...result });
}

export const GET = handle;
export const POST = handle;
