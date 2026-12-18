// Player-facing merge recipe list. Merge is offered only for balance keys these recipes consume.
import { NextRequest } from 'next/server';
import { handleCorsPreflight } from '@/lib/cors';
import { withApiHandler } from '@/lib/api/api-handler';
import { PlatformError, PlatformErrorCode } from '@/lib/services/platform/errors/platform-errors';
import { listMergeRecipes } from '@/lib/services/inventory/merge-recipe-index';

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request);
}

export const GET = withApiHandler(async (_request: NextRequest) => {
  try {
    const recipes = await listMergeRecipes();
    return { success: true, recipes };
  } catch (error) {
    throw new PlatformError(
      PlatformErrorCode.PLATFORM_ERROR,
      error instanceof Error ? error.message : 'Failed to read merge recipes'
    );
  }
});
