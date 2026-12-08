/**
 * uploadCopyConsumer.ts — the Azure upload-copy job (AZURE_MIGRATION_DEV_PLAN.md
 * D12): the consumer half of the queue G2 dispatches to.
 *
 * GCP: Cloud Tasks POSTs each batch to /api/internal/process-batch.
 * Azure: an event-driven Container Apps job (KEDA `azure-queue` scaler) starts an
 * execution when messages wait, and this runs. Both call `processStagedBatch`, so
 * the copy itself is one implementation.
 *
 * Delivery semantics match Cloud Tasks:
 *   - A message is hidden for VISIBILITY_SEC while we work (= the 1800 s Cloud
 *     Tasks dispatch deadline). A crash or a thrown copy leaves it in the queue
 *     and it reappears: that is the retry.
 *   - After MAX_DEQUEUE tries it is poison: logged at ERROR with an `alert`
 *     field, its ledger doc marked, and the message deleted so it stops starting
 *     paid executions. The staged bytes are NOT touched — recover-staged-uploads
 *     can still file them (the same as a Cloud Tasks task that ran out of retries).
 *   - A message whose ledger doc is gone has no work left; it is deleted.
 */

import { logger } from '../lib/logger.js';
import { UPLOAD_DISPATCH_DEADLINE_SEC } from '../lib/tasks/index.js';
import type { ReceivedMessage, StorageQueue } from '../lib/tasks/storageQueue.js';
import type { ProcessBatchTaskPayload } from '../services/uploadDispatch.js';

export const VISIBILITY_SEC = UPLOAD_DISPATCH_DEADLINE_SEC;
/** Tries before a message is poison. Cloud Tasks retries for hours; this many
 *  30-minute windows is the same order, and each try is a paid execution. */
export const MAX_DEQUEUE = 5;

export type MessageOutcome = 'done' | 'retry' | 'poison' | 'no_work';

export interface ConsumerDeps {
  queue: Pick<StorageQueue, 'receive' | 'remove' | 'readPayload' | 'markPoison'>;
  process: (payload: ProcessBatchTaskPayload) => Promise<unknown>;
}

export async function handleMessage(msg: ReceivedMessage, deps: ConsumerDeps): Promise<MessageOutcome> {
  const { queue } = deps;
  if (!msg.envelope) {
    logger.error(
      { alert: 'upload_copy_poison', messageId: msg.messageId, err: msg.parseError },
      'upload-copy: unreadable queue message — deleting',
    );
    await queue.remove(msg);
    return 'poison';
  }
  const { envelope } = msg;
  const log = { messageId: msg.messageId, task: envelope.name, dequeueCount: msg.dequeueCount };

  if (msg.dequeueCount > MAX_DEQUEUE) {
    logger.error(
      { ...log, alert: 'upload_copy_poison' },
      'upload-copy: batch failed every retry — giving up; staged bytes kept for recover-staged-uploads',
    );
    await queue.markPoison(envelope, `dequeueCount ${msg.dequeueCount}`).catch((err: unknown) =>
      logger.warn({ ...log, err }, 'upload-copy: could not mark the ledger doc poison'),
    );
    await queue.remove(msg);
    return 'poison';
  }

  const payload = await queue.readPayload<ProcessBatchTaskPayload>(envelope);
  if (!payload) {
    logger.warn(log, 'upload-copy: no ledger doc for this message (expired or freed) — nothing to do');
    await queue.remove(msg);
    return 'no_work';
  }

  try {
    await deps.process(payload);
  } catch (err) {
    // Leave the message: it reappears after VISIBILITY_SEC and is retried.
    logger.error({ ...log, err, batchId: payload.batchId }, 'upload-copy: batch failed — will retry');
    return 'retry';
  }
  await queue.remove(msg);
  return 'done';
}

/** One execution: take up to `max` messages and handle each. */
export async function consumeUploadCopy(
  deps: ConsumerDeps,
  max = 1,
): Promise<Record<MessageOutcome, number> & { received: number }> {
  const messages = await deps.queue.receive(max, VISIBILITY_SEC);
  const counts = { received: messages.length, done: 0, retry: 0, poison: 0, no_work: 0 };
  for (const msg of messages) counts[await handleMessage(msg, deps)] += 1;
  return counts;
}
