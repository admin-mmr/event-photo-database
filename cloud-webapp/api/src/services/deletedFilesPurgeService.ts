/**
 * deletedFilesPurgeService.ts — permanently delete soft-deleted Drive files past
 * their retention (cron: findme-deleted-purge). The only `files.delete` caller.
 *
 * Moved out of routes/adminDeletedFiles.ts unchanged so the GCP route and the
 * Azure job entrypoint (`jobs/`, D12) run the same code.
 */

import { env } from '../lib/config.js';
import { logger } from '../lib/logger.js';
import { recordAudit } from './auditStore.js';
import { findExpired, markPurged } from './deletedFilesStore.js';
import { deleteFilePermanently } from './driveService.js';

export async function runDeletedFilesPurge(sid: string): Promise<{ purged: number; failed: number }> {
  const expired = await findExpired(sid, env.SOFT_DELETE_RETENTION_DAYS);
  let purged = 0;
  let failed = 0;
  for (const rec of expired) {
    try {
      await deleteFilePermanently(rec.driveFileId);
      await markPurged(sid, rec.deleteId);
      await recordAudit(sid, {
        actorEmail: 'system',
        action: 'FILE_PURGED',
        resourceType: 'other',
        resourceId: rec.driveFileId,
        details: { deleteId: rec.deleteId, retentionDays: env.SOFT_DELETE_RETENTION_DAYS },
      });
      purged += 1;
    } catch (err) {
      logger.warn({ err, deleteId: rec.deleteId }, 'purge of one file failed (continuing)');
      failed += 1;
    }
  }
  logger.info({ purged, failed, candidates: expired.length }, 'deleted-files purge run');
  return { purged, failed };
}
