import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { getOrLoadStoreCatalogPayload } from '@/lib/cache/public-nonuser-data-cache';
import { provisionsCatalogFromStorePayload } from '@/lib/services/store/catalog/provisions';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const GET = withApiHandler(async (request: NextRequest) => {
  try {
    const refresh = request.nextUrl.searchParams.get('refresh') === '1';
    const payload = await getOrLoadStoreCatalogPayload({ forceRefresh: refresh });
    const offers =
      payload.offers && typeof payload.offers === 'object'
        ? (payload.offers as Record<string, Record<string, unknown>>)
        : {};
    const catalog = provisionsCatalogFromStorePayload(payload);
    const offerOrder =
      Array.isArray(payload.catalogOrder) && payload.catalogOrder.length
        ? payload.catalogOrder
        : payload.offerOrder;

    return {
      success: true,
      offers,
      catalog,
      ...(Array.isArray(offerOrder) ? { offerOrder } : {}),
      count: Object.keys(offers).length,
    };
  } catch (error) {
    throw new PlatformError(
      PlatformErrorCode.BLOCKCHAIN_QUERY_FAILED,
      `Failed to fetch stockroom offers: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
});
