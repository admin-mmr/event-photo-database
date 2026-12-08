/**
 * wokenDrain.ts — how the duplicates-drain and folder-rebuild jobs run on Azure
 * (AZURE_MIGRATION_DEV_PLAN.md D14). The producer half is lib/tasks/wake.ts.
 *
 * GCP calls one bounded drain tick every 2 minutes. On Azure there is no tick:
 * the job starts only when a wake message waits, so one execution has to finish
 * what it was woken for:
 *
 *   1. Take every waiting wake message, hidden for WAKE_VISIBILITY_SEC (longer
 *      than a run, so a second execution doesn't start for the same wake).
 *   2. Call the same drain tick the GCP route calls, again and again, until it
 *      reports no queued batch — or the run budget is spent, or the tick made
 *      no progress because another drainer (the open admin page) holds the work.
 *   3. If work remains, post a fresh wake BEFORE removing the old messages, so
 *      there is never a moment with work queued and no wake. A budget re-wake
 *      fires at once; a "someone else holds it" re-wake waits REWAKE_DELAY_SEC.
 *   4. Remove the messages it took.
 *
 * A crash anywhere leaves the messages in the queue; they reappear after
 * WAKE_VISIBILITY_SEC and start a retry, the same as the next GCP tick would.
 * A message that has come back more than MAX_WAKE_DEQUEUE times is dropped with
 * an ERROR `alert`, so a drain that always crashes stops starting paid
 * executions. Its batches stay queued for the admin page or the next wake.
 */

import { logger } from '../lib/logger.js';
import type { ReceivedMessage } from '../lib/tasks/storageQueue.js';
import type { WakeJob, WakeOutcome, WakeQueue } from '../lib/tasks/wake.js';

/** Hide taken messages for longer than a run (RUN_BUDGET_MS + one tick). */
export const WAKE_VISIBILITY_SEC = 45 * 60;
/** Stop starting new ticks after this. A folder-rebuild tick can work up to its
 *  15-minute WORK_BUDGET_MS, so a run ends within ~35 min; the job's replica
 *  timeout must be above that. */
export const RUN_BUDGET_MS = 20 * 60 * 1000;
/** Re-wake delay when another drainer holds the work. */
export const REWAKE_DELAY_SEC = 5 * 60;
export const MAX_WAKE_DEQUEUE = 5;
/** Storage Queue's per-receive maximum. */
const MAX_RECEIVE = 32;

export interface DrainTick {
  /** False when no batch is queued: the run is done. */
  drained: boolean;
  /** False when the tick did nothing because another drainer holds the work. */
  progressed: boolean;
}

export interface WokenDrainDeps {
  job: WakeJob;
  queue: WakeQueue;
  tick: () => Promise<DrainTick>;
  wake: (job: WakeJob, reason: string, delaySec?: number) => Promise<WakeOutcome>;
  now?: () => number;
  budgetMs?: number;
}

export type WokenDrainEnd = 'idle' | 'budget' | 'stalled';

export interface WokenDrainResult {
  ticks: number;
  /** Wake messages taken (and removed, unless a re-wake failed). */
  messages: number;
  /** Messages dropped for exceeding MAX_WAKE_DEQUEUE. */
  dropped: number;
  end: WokenDrainEnd;
  rewake: WakeOutcome | 'none';
}

export async function runWokenDrain(deps: WokenDrainDeps): Promise<WokenDrainResult> {
  const { job, queue } = deps;
  const now = deps.now ?? Date.now;
  const budgetMs = deps.budgetMs ?? RUN_BUDGET_MS;

  const taken = await queue.receive(MAX_RECEIVE, WAKE_VISIBILITY_SEC);
  const held: ReceivedMessage[] = [];
  let dropped = 0;
  for (const msg of taken) {
    if (msg.dequeueCount > MAX_WAKE_DEQUEUE) {
      logger.error(
        { alert: 'drain_wake_poison', job, messageId: msg.messageId, dequeueCount: msg.dequeueCount },
        'drain job: a wake failed every retry — dropping it; queued batches wait for the admin page or the next wake',
      );
      await queue.remove(msg);
      dropped++;
    } else {
      held.push(msg);
    }
  }

  const start = now();
  let ticks = 0;
  let end: WokenDrainEnd;
  for (;;) {
    if (now() - start >= budgetMs) {
      end = 'budget';
      break;
    }
    const t = await deps.tick();
    ticks++;
    if (!t.drained) {
      end = 'idle';
      break;
    }
    if (!t.progressed) {
      end = 'stalled';
      break;
    }
  }

  // A stalled run that holds no wake leaves the re-wake to whoever holds one:
  // otherwise two executions would keep re-waking each other.
  let rewake: WokenDrainResult['rewake'] = 'none';
  if (end === 'budget' || (end === 'stalled' && held.length > 0)) {
    rewake =
      end === 'budget'
        ? await deps.wake(job, 'run budget spent with work left')
        : await deps.wake(job, 'another drainer holds the work', REWAKE_DELAY_SEC);
    if (rewake === 'failed') {
      // Keep the old messages: they reappear after WAKE_VISIBILITY_SEC and wake us.
      logger.warn({ job, ticks, end }, 'drain job: re-wake failed — keeping the taken wake messages as the retry');
      return { ticks, messages: held.length, dropped, end, rewake };
    }
  }

  for (const msg of held) {
    await queue.remove(msg).catch((err: unknown) =>
      // Harmless: it reappears later and starts a run that finds nothing to do.
      logger.warn({ err, job, messageId: msg.messageId }, 'drain job: could not remove a wake message'),
    );
  }
  logger.info({ job, ticks, messages: held.length, dropped, end, rewake }, 'drain job finished');
  return { ticks, messages: held.length, dropped, end, rewake };
}
