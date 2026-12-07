/**
 * tasks/types.ts — the TaskQueue seam (AZURE_MIGRATION_DEV_PLAN.md §6.3 G2).
 *
 * The upload path relies on three Cloud Tasks properties, and every TaskQueue
 * implementation must keep all three:
 *
 *   1. NAMED tasks: enqueueing a name that was already enqueued is a no-op
 *      ('duplicate'), so a re-sent /complete never copies a batch twice.
 *   2. A delay (`scheduleTime`): recovery staggers its chunks so concurrent
 *      copies don't OOM one instance (CLAUDE.md, 2026-07-28).
 *   3. Retries: a failed delivery is retried, not dropped.
 *
 * Cloud Tasks gives all three natively. Azure Storage Queue gives delay and
 * retries but no names, so its implementation restores (1) with a dispatch
 * ledger in the document store (`storageQueue.ts`).
 */

export interface TaskSpec<P> {
  /** Unique within the queue. Same name ⇒ the second enqueue is a no-op. */
  name: string;
  /** JSON-serialisable work item, delivered to the consumer unchanged. */
  payload: P;
  /** Optional earliest delivery time, RFC 3339. */
  scheduleTime?: string;
}

/** 'queued' = this call enqueued it; 'duplicate' = the name was already taken. */
export type EnqueueOutcome = 'queued' | 'duplicate';

export interface TaskQueue {
  enqueue<P>(task: TaskSpec<P>): Promise<EnqueueOutcome>;
}
