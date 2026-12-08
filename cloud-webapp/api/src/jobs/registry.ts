/**
 * jobs/registry.ts — every machine-triggered task as a function the Azure job
 * entrypoint can run (AZURE_MIGRATION_DEV_PLAN.md D12).
 *
 * Each entry does what its GCP Cloud Scheduler job asks the api to do over HTTP
 * — the same service call, with the same body the scheduler sends — so the two
 * clouds run the same logic. ACA HTTP ingress caps requests at 240 s, so on
 * Azure these run as Container Apps jobs instead of requests:
 *
 *   job name             GCP trigger (scheduler → route)                         Azure trigger (D14)
 *   upload-copy          Cloud Tasks → /api/internal/process-batch               queue (KEDA azure-queue)
 *   index-scan           findme-index-scan → /api/admin/index-scan               scheduled, hourly
 *   duplicates-drain     findme-duplicates-drain → /api/admin/duplicates/drain   queue `duplicates-drain-wake` (lib/tasks/wake.ts)
 *   folder-rebuild       findme-folder-rebuild → /api/admin/folders/rebuild-drain queue `folder-rebuild-wake`
 *   upload-sweep         findme-upload-sweep → /api/admin/upload-recovery/sweep  scheduled, hourly
 *   deleted-purge        findme-deleted-purge → /api/admin/deleted-files/purge   scheduled, daily
 *   email-daily          findme-email-daily → /api/admin/email/daily             scheduled, daily
 *   drive-sync           findme-drive-sync → /api/admin/sync                     scheduled, daily
 *   reference-retention  findme-reference-retention → …/retention/sweep          scheduled, daily
 *
 * The admin buttons that call these routes keep calling them on both clouds:
 * every one of them is bounded well under 240 s per call.
 */

import { env } from '../lib/config.js';
import { logger } from '../lib/logger.js';
import { getUploadTaskQueue } from '../lib/tasks/index.js';
import { StorageQueue } from '../lib/tasks/storageQueue.js';
import { getWakeQueue, wakeJob } from '../lib/tasks/wake.js';
import { recordAdminAudit } from '../services/adminAudit.js';
import { recordAudit } from '../services/auditStore.js';
import { runDailyDigest } from '../services/dailyDigestService.js';
import { runDeletedFilesPurge } from '../services/deletedFilesPurgeService.js';
import { drainDuplicateRemovalQueue } from '../services/duplicateRemovalQueue.js';
import { drainRebuildQueue } from '../services/folderRebuildQueue.js';
import { runIndexScan } from '../services/indexScanService.js';
import { reconcile } from '../services/reconcileService.js';
import { sweepExpiredReferences } from '../services/referenceRetention.js';
import { sweepNeverCompletedUploads } from '../services/uploadSweepService.js';
import { processStagedBatch } from '../services/processBatchService.js';
import { consumeUploadCopy } from './uploadCopyConsumer.js';
import { runWokenDrain } from './wokenDrain.js';

/** The actor recorded in audit rows a job writes (routes record the caller). */
export const JOB_ACTOR = 'system:job';

function requireSheet(): string {
  const sid = env.MASTER_SPREADSHEET_ID;
  if (!sid) throw new Error('MASTER_SPREADSHEET_ID is not set');
  return sid;
}

export const JOBS = {
  'upload-copy': async () => {
    const queue = getUploadTaskQueue();
    if (!(queue instanceof StorageQueue)) {
      throw new Error('upload-copy consumes a Storage Queue; on GCP Cloud Tasks delivers to /api/internal/process-batch');
    }
    return consumeUploadCopy({ queue, process: processStagedBatch }, env.UPLOAD_COPY_MESSAGES_PER_RUN);
  },

  // Scheduler body is {} → the route's defaults.
  'index-scan': () => runIndexScan({ activeWithinDays: 21, limit: 25, by: 'cron' }),

  // Without a wake queue (GCP), one tick — what the scheduler's request does.
  // With one (Azure), drain until empty and re-wake if work is left (wokenDrain.ts).
  'duplicates-drain': async () => {
    const queue = getWakeQueue('duplicates-drain');
    if (!queue) return drainDuplicateRemovalQueue();
    return runWokenDrain({
      job: 'duplicates-drain',
      queue,
      wake: wakeJob,
      tick: async () => {
        const s = await drainDuplicateRemovalQueue();
        // A leased tick always does work (trash or sweep); `busy` means another drainer has it.
        return { drained: s.drained, progressed: !s.busy };
      },
    });
  },

  'folder-rebuild': async () => {
    requireSheet();
    const queue = getWakeQueue('folder-rebuild');
    if (env.MANAGED_FOLDERS_ENABLED !== 'true') {
      const skipped = { skipped: 'not_enabled', drained: false, processed: 0, failed: 0, remaining: 0, finished: false };
      // Still consume any wakes, so they don't keep starting executions.
      if (queue) {
        await runWokenDrain({ job: 'folder-rebuild', queue, wake: wakeJob, tick: async () => ({ drained: false, progressed: false }) });
      }
      return skipped;
    }
    if (!queue) return drainRebuildQueue();
    return runWokenDrain({
      job: 'folder-rebuild',
      queue,
      wake: wakeJob,
      tick: async () => {
        const s = await drainRebuildQueue();
        // Zero processed with work left = every event is claimed by another drainer.
        return { drained: s.drained, progressed: s.processed > 0 || s.failed > 0 || s.finished };
      },
    });
  },

  // Scheduler body is {"apply": true}.
  'upload-sweep': async () => {
    const out = await sweepNeverCompletedUploads({ apply: true });
    if (out.objects > 0 && env.MASTER_SPREADSHEET_ID) {
      await recordAudit(env.MASTER_SPREADSHEET_ID, {
        actorEmail: JOB_ACTOR,
        action: 'UPLOAD_SWEEP_DISPATCHED',
        resourceType: 'event',
        resourceId: [...new Set(out.candidates.map((c) => c.eventId))].join(','),
        details: { objects: out.objects, tasks: out.tasks, batches: out.candidates.map((c) => c.batchId) },
        reason: 'file volunteer uploads that never reached /complete',
        ip: '',
      }).catch((err: unknown) => logger.error({ err }, 'upload sweep audit row failed'));
    }
    return out;
  },

  'deleted-purge': () => runDeletedFilesPurge(requireSheet()),

  'email-daily': () => runDailyDigest(requireSheet()),

  'drive-sync': () => reconcile(requireSheet()),

  // Scheduler body is {"apply": true}.
  'reference-retention': async () => {
    const result = await sweepExpiredReferences({ apply: true });
    logger.info({ ...result }, 'findme retention sweep');
    if (result.deleted > 0 || result.failed > 0) {
      await recordAdminAudit({ adminUid: 'system', adminEmail: null, action: 'findme_retention_sweep', details: { ...result } });
    }
    return result;
  },
} satisfies Record<string, () => Promise<unknown>>;

export type JobName = keyof typeof JOBS;

export function isJobName(name: string): name is JobName {
  return Object.prototype.hasOwnProperty.call(JOBS, name);
}
