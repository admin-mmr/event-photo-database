/**
 * uploadDispatch.ts — enqueue a volunteer batch for background copying
 * (UPLOAD_ASYNC_QUEUE_DESIGN.md step 3).
 *
 * The queue sits behind the TaskQueue seam (`lib/tasks/`, AZURE_MIGRATION_DEV_PLAN.md
 * §6.3 G2):
 *   - GCP: a Cloud Tasks HTTP task POSTs the batch back to our own
 *     `/api/internal/process-batch` with the `X-Sync-Token` shared secret.
 *   - Azure: a Storage Queue message, consumed by an event-driven Container Apps
 *     job that runs the same handler (D12). A dispatch ledger restores the task
 *     names Cloud Tasks gives for free.
 * Either way the task is NAMED by batchId, so a duplicate /complete enqueues at
 * most one copy.
 *
 * Dispatch is active only when the flag is on AND the provider's queue is fully
 * configured; otherwise `/complete` falls back to the inline copy.
 */

import { env } from '../lib/config.js';
import { logger } from '../lib/logger.js';
import { getUploadTaskQueue } from '../lib/tasks/index.js';

/** True only when background dispatch is fully configured. */
export function isUploadDispatchConfigured(): boolean {
  if (env.UPLOAD_DISPATCH_TO_WORKER !== 'true' || env.UPLOAD_TASKS_QUEUE.length === 0) return false;
  if (env.CLOUD_PROVIDER === 'azure') return Boolean(env.AZURE_QUEUE_ACCOUNT_URL);
  return (
    Boolean(env.GCP_PROJECT_ID) &&
    env.UPLOAD_WORKER_URL.length > 0 &&
    env.SYNC_TRIGGER_TOKEN.length > 0
  );
}

export interface ProcessBatchTaskPayload {
  /** Public link token (volunteer path). Supply this OR `linkId`. */
  token?: string;
  /** Upload-link id (admin recovery path — staged objects record linkId). */
  linkId?: string;
  batchId: string;
  objectNames: string[];
}

/**
 * Enqueue the batch for the worker. Throws on failure so the caller can fall
 * back to an inline copy. An already-enqueued batchId is success — the batch is
 * already queued, and the copy is idempotent anyway.
 *
 * `scheduleTime` holds the task until then. Bulk callers use it to spread work
 * out: concurrent copies each buffer a whole photo, so dispatching many batches
 * at once OOM-kills the worker (observed on 2026-07-28). A volunteer upload
 * omits it and dispatches immediately.
 */
export async function enqueueProcessBatchTask(
  payload: ProcessBatchTaskPayload,
  opts: { scheduleTime?: string } = {},
): Promise<void> {
  const outcome = await getUploadTaskQueue().enqueue({
    name: payload.batchId,
    payload,
    ...(opts.scheduleTime ? { scheduleTime: opts.scheduleTime } : {}),
  });
  if (outcome === 'duplicate') {
    logger.info({ batchId: payload.batchId }, 'process-batch task already queued (dedup)');
  }
}
