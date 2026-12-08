/**
 * processBatchService.ts — the upload worker's job for one queued batch.
 */

import { logger } from '../lib/logger.js';
import { enqueueStagedBatch, loadUploadLinkById, validateUploadLink, type BatchResult } from './volunteerUploadService.js';

/**
 * The upload worker's whole job for one queued batch: resolve the link (by the
 * public token, or by linkId for recovery — staged objects record the id), then
 * copy the staged objects to Drive. Throws UploadLinkError for a bad link.
 *
 * Its own module so tests that mock volunteerUploadService still see these
 * calls go through their mocks.
 *
 * Called by BOTH the GCP route (`POST /api/internal/process-batch`, a Cloud
 * Tasks target) and the Azure upload-copy job (`jobs/uploadCopyConsumer.ts`),
 * so the two clouds run the same code (AZURE_MIGRATION_DEV_PLAN.md D12).
 */
export async function processStagedBatch(req: {
  token?: string | undefined;
  linkId?: string | undefined;
  batchId: string;
  objectNames: string[];
}): Promise<BatchResult> {
  const link = req.token ? await validateUploadLink(req.token) : await loadUploadLinkById(String(req.linkId));
  const result = await enqueueStagedBatch(link, req.batchId, req.objectNames);
  logger.info(
    { eventId: link.eventId, batchId: req.batchId, copied: result.copied, skipped: result.skippedDuplicates },
    'worker processed staged batch',
  );
  return result;
}
