/**
 * tasks/wake.ts — "there is work" signals for the Azure drain jobs
 * (AZURE_MIGRATION_DEV_PLAN.md D14).
 *
 * GCP drains the duplicate-removal and folder-rebuild queues with 2-minute
 * Cloud Scheduler ticks; an idle tick is a one-query no-op, so they cost
 * nothing. D14 rules out the Azure equivalent (a cron job that wakes every 2
 * minutes is a paid execution each time), so on Azure each queue's job is
 * event-driven instead: enqueuing a batch posts a wake message, KEDA's
 * `azure-queue` scaler starts the job, and the job drains until nothing is left
 * (jobs/wokenDrain.ts).
 *
 * On GCP there is no wake queue and `wakeJob` does nothing, so GCP is unchanged.
 *
 * A failed wake never fails the enqueue: the batch is saved either way, the
 * admin page drives the drain itself while it is open, and the next wake for
 * that job drains the oldest batch first. It is logged at ERROR with an `alert`
 * field so it is not silent.
 */

import { randomUUID } from 'node:crypto';
import { env } from '../config.js';
import { firestore } from '../firestore.js';
import { logger } from '../logger.js';
import { StorageQueue } from './storageQueue.js';

export type WakeJob = 'duplicates-drain' | 'folder-rebuild';

export type WakeOutcome = 'not_needed' | 'queued' | 'failed';

export interface WakePayload {
  job: WakeJob;
  reason: string;
}

/** The slice of StorageQueue the wake producer and the drain job use. */
export type WakeQueue = Pick<StorageQueue, 'enqueue' | 'receive' | 'remove'>;

/** One Storage Queue per job, named after it (KEDA scales a job on one queue). */
export function wakeQueueName(job: WakeJob): string {
  return `${job}-wake`;
}

const queues = new Map<WakeJob, WakeQueue>();
let testQueues: Map<WakeJob, WakeQueue | null> | null = null;

/** The job's wake queue, or null on GCP (the scheduler drives the drain there). */
export function getWakeQueue(job: WakeJob): WakeQueue | null {
  if (testQueues) return testQueues.get(job) ?? null;
  if (env.CLOUD_PROVIDER !== 'azure') return null;
  let q = queues.get(job);
  if (!q) {
    q = new StorageQueue({ accountUrl: env.AZURE_QUEUE_ACCOUNT_URL ?? '', queue: wakeQueueName(job), db: firestore });
    queues.set(job, q);
  }
  return q;
}

/**
 * Post a wake for `job`. Never throws. `delaySec` holds the message back (a
 * re-wake when another drainer holds the work).
 *
 * Every wake has a unique name: coalescing wakes by name would let a batch
 * enqueued just after a run's last look go unwoken, since the earlier wake's
 * ledger doc would dedupe it. A burst of wakes costs at most a few extra
 * executions, each of which finds the queue empty in one query.
 */
export async function wakeJob(job: WakeJob, reason: string, delaySec = 0): Promise<WakeOutcome> {
  const queue = getWakeQueue(job);
  if (!queue) return 'not_needed';
  const nowMs = Date.now();
  try {
    await queue.enqueue<WakePayload>({
      name: `wake-${nowMs}-${randomUUID().slice(0, 8)}`,
      payload: { job, reason },
      ...(delaySec > 0 ? { scheduleTime: new Date(nowMs + delaySec * 1000).toISOString() } : {}),
    });
    return 'queued';
  } catch (err) {
    logger.error(
      { err, alert: 'drain_wake_failed', job, reason },
      'could not wake the drain job — the batch is saved and drains on the next wake or from the admin page',
    );
    return 'failed';
  }
}

/** Test hook: a map of job → queue (null = no queue), or null to restore. */
export function setWakeQueuesForTest(map: Map<WakeJob, WakeQueue | null> | null): void {
  testQueues = map;
}
