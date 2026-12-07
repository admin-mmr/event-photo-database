/**
 * tasks/index.ts — the upload-copy TaskQueue for CLOUD_PROVIDER (§6.3 G2).
 */

import { env } from '../config.js';
import { firestore } from '../firestore.js';
import { CloudTasksQueue } from './cloudTasksQueue.js';
import { StorageQueue } from './storageQueue.js';
import type { TaskQueue } from './types.js';

export type { EnqueueOutcome, TaskQueue, TaskSpec } from './types.js';

/**
 * Cloud Tasks' maximum (30 min): a batch with a ~10 GiB video needs well over
 * the old 600s. Must stay ≤ the api service's Cloud Run --timeout
 * (deploy-api.sh), or Cloud Run cuts the request before the deadline.
 */
export const UPLOAD_DISPATCH_DEADLINE_SEC = 1800;

let uploadQueue: TaskQueue | null = null;

export function getUploadTaskQueue(): TaskQueue {
  if (uploadQueue) return uploadQueue;
  uploadQueue =
    env.CLOUD_PROVIDER === 'azure'
      ? new StorageQueue({ accountUrl: env.AZURE_QUEUE_ACCOUNT_URL ?? '', queue: env.UPLOAD_TASKS_QUEUE, db: firestore })
      : new CloudTasksQueue({
          projectId: env.GCP_PROJECT_ID ?? '',
          location: env.UPLOAD_TASKS_LOCATION,
          queue: env.UPLOAD_TASKS_QUEUE,
          targetUrl: `${env.UPLOAD_WORKER_URL.replace(/\/$/, '')}/api/internal/process-batch`,
          syncToken: env.SYNC_TRIGGER_TOKEN,
          dispatchDeadlineSec: UPLOAD_DISPATCH_DEADLINE_SEC,
        });
  return uploadQueue;
}

/** Test hook. */
export function setUploadTaskQueueForTest(q: TaskQueue | null): void {
  uploadQueue = q;
}
