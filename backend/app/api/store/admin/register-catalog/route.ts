// ==========================================
// POST /api/store/admin/register-catalog
// The old Terminal key registry is retired. Item definitions are Provisions catalog writes.
// ==========================================

import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { verifyApiKey } from '@/lib/auth';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const POST = withApiHandler(async (request: NextRequest) => {
  if (!verifyApiKey(request)) {
    throw new PlatformError(
      PlatformErrorCode.UNAUTHORIZED,
      'Unauthorized. Valid API key required (Authorization: Bearer <API_KEY> or X-API-Key: <API_KEY>).'
    );
  }
  throw new PlatformError(
    PlatformErrorCode.CONFIG_INVALID,
    'inventory-register-item-keys uses the retired ecosystem app registry. Register items as Provisions definitions via POST /api/store/admin/catalog/initialize (catalog-batched-init) or POST /api/store/admin/catalog (catalog-set-definition).'
  );
});
