/**
 * drainWake.test.ts — the Azure wake for the duplicates-drain and folder-rebuild
 * jobs (D14): the producer (lib/tasks/wake.ts) and the job loop
 * (jobs/wokenDrain.ts).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { getWakeQueue, setWakeQueuesForTest, wakeJob, wakeQueueName, type WakeQueue } from '../src/lib/tasks/wake.js';
import type { ReceivedMessage } from '../src/lib/tasks/storageQueue.js';
import {
  MAX_WAKE_DEQUEUE,
  REWAKE_DELAY_SEC,
  WAKE_VISIBILITY_SEC,
  runWokenDrain,
  type DrainTick,
} from '../src/jobs/wokenDrain.js';

function msg(id: string, dequeueCount = 1): ReceivedMessage {
  return { messageId: id, popReceipt: `pr-${id}`, dequeueCount, envelope: { v: 1, queue: 'q', name: id, ledgerId: id } };
}

function fakeQueue(waiting: ReceivedMessage[] = []) {
  const removed: string[] = [];
  const queue = {
    enqueue: vi.fn(async (_task: { name: string; payload: unknown; scheduleTime?: string }) => 'queued' as const),
    receive: vi.fn(async () => waiting),
    remove: vi.fn(async (m: ReceivedMessage) => {
      removed.push(m.messageId);
    }),
  };
  return { queue: queue as unknown as WakeQueue & typeof queue, removed };
}

function ticks(...seq: DrainTick[]) {
  const fn = vi.fn(async () => seq.shift() ?? { drained: false, progressed: false });
  return fn;
}

afterEach(() => setWakeQueuesForTest(null));

describe('wakeJob (producer)', () => {
  it('is a no-op on GCP: no queue, nothing sent', async () => {
    expect(getWakeQueue('duplicates-drain')).toBeNull();
    await expect(wakeJob('duplicates-drain', 'batch b1')).resolves.toBe('not_needed');
  });

  it('posts a uniquely named wake on its own queue', async () => {
    const { queue } = fakeQueue();
    setWakeQueuesForTest(new Map([['folder-rebuild', queue]]));
    await expect(wakeJob('folder-rebuild', 'batch b1')).resolves.toBe('queued');
    await wakeJob('folder-rebuild', 'batch b2');
    const names = queue.enqueue.mock.calls.map((c) => c[0].name);
    // Unique names: a wake must never be deduped against an earlier, consumed one.
    expect(new Set(names).size).toBe(2);
    expect(queue.enqueue.mock.calls[0]![0]).toMatchObject({ payload: { job: 'folder-rebuild', reason: 'batch b1' } });
    expect(queue.enqueue.mock.calls[0]![0]).not.toHaveProperty('scheduleTime');
    expect(wakeQueueName('folder-rebuild')).toBe('folder-rebuild-wake');
  });

  it('a delayed wake carries a scheduleTime', async () => {
    const { queue } = fakeQueue();
    setWakeQueuesForTest(new Map([['duplicates-drain', queue]]));
    const before = Date.now();
    await wakeJob('duplicates-drain', 'held', 300);
    const at = Date.parse(queue.enqueue.mock.calls[0]![0].scheduleTime ?? '');
    expect(at).toBeGreaterThanOrEqual(before + 300_000);
  });

  it('never throws: a failed send is reported, so the enqueue still succeeds', async () => {
    const { queue } = fakeQueue();
    queue.enqueue.mockRejectedValueOnce(new Error('queue down'));
    setWakeQueuesForTest(new Map([['duplicates-drain', queue]]));
    await expect(wakeJob('duplicates-drain', 'batch b1')).resolves.toBe('failed');
  });
});

describe('runWokenDrain (the Azure job)', () => {
  it('drains until no batch is queued, then removes the wakes it took', async () => {
    const { queue, removed } = fakeQueue([msg('a'), msg('b')]);
    const tick = ticks({ drained: true, progressed: true }, { drained: true, progressed: true }, { drained: false, progressed: false });
    const wake = vi.fn();
    const out = await runWokenDrain({ job: 'duplicates-drain', queue, tick, wake });
    expect(out).toMatchObject({ ticks: 3, messages: 2, end: 'idle', rewake: 'none' });
    expect(queue.receive).toHaveBeenCalledWith(32, WAKE_VISIBILITY_SEC);
    expect(removed).toEqual(['a', 'b']);
    expect(wake).not.toHaveBeenCalled();
  });

  it('hides taken wakes for longer than a run can last', () => {
    // RUN_BUDGET_MS (20 min) + one folder-rebuild tick (WORK_BUDGET_MS, 15 min).
    expect(WAKE_VISIBILITY_SEC * 1000).toBeGreaterThan(35 * 60 * 1000);
  });

  it('out of budget with work left: re-wakes at once, BEFORE removing the old wakes', async () => {
    const order: string[] = [];
    const { queue } = fakeQueue([msg('a')]);
    queue.remove.mockImplementation(async () => {
      order.push('remove');
    });
    let t = 0;
    const now = () => t;
    const tick = vi.fn(async () => {
      t += 60_000;
      return { drained: true, progressed: true };
    });
    const wake = vi.fn(async () => {
      order.push('wake');
      return 'queued' as const;
    });
    const out = await runWokenDrain({ job: 'folder-rebuild', queue, tick, wake, now, budgetMs: 180_000 });
    expect(out).toMatchObject({ ticks: 3, end: 'budget', rewake: 'queued' });
    expect(wake).toHaveBeenCalledWith('folder-rebuild', expect.any(String));
    expect(order).toEqual(['wake', 'remove']);
  });

  it('another drainer holds the work: re-wakes later instead of spinning', async () => {
    const { queue, removed } = fakeQueue([msg('a')]);
    const tick = ticks({ drained: true, progressed: false });
    const wake = vi.fn(async () => 'queued' as const);
    const out = await runWokenDrain({ job: 'duplicates-drain', queue, tick, wake });
    expect(out).toMatchObject({ ticks: 1, end: 'stalled', rewake: 'queued' });
    expect(wake).toHaveBeenCalledWith('duplicates-drain', expect.any(String), REWAKE_DELAY_SEC);
    expect(removed).toEqual(['a']);
  });

  it('a stalled run holding no wake leaves the re-wake to whoever holds one', async () => {
    const { queue } = fakeQueue([]);
    const wake = vi.fn();
    const out = await runWokenDrain({ job: 'duplicates-drain', queue, tick: ticks({ drained: true, progressed: false }), wake });
    expect(out).toMatchObject({ end: 'stalled', rewake: 'none' });
    expect(wake).not.toHaveBeenCalled();
  });

  it('a failed re-wake keeps the old wakes, so they come back as the retry', async () => {
    const { queue, removed } = fakeQueue([msg('a')]);
    const out = await runWokenDrain({
      job: 'duplicates-drain',
      queue,
      tick: ticks({ drained: true, progressed: false }),
      wake: vi.fn(async () => 'failed' as const),
    });
    expect(out.rewake).toBe('failed');
    expect(removed).toEqual([]);
  });

  it('a crashing tick leaves the wakes in the queue (they reappear and retry)', async () => {
    const { queue, removed } = fakeQueue([msg('a')]);
    const tick = vi.fn(async (): Promise<DrainTick> => {
      throw new Error('boom');
    });
    await expect(runWokenDrain({ job: 'duplicates-drain', queue, tick, wake: vi.fn() })).rejects.toThrow('boom');
    expect(removed).toEqual([]);
  });

  it('drops a wake that failed every retry, so a broken drain stops starting executions', async () => {
    const { queue, removed } = fakeQueue([msg('old', MAX_WAKE_DEQUEUE + 1), msg('new')]);
    const tick = vi.fn(async (): Promise<DrainTick> => {
      throw new Error('boom');
    });
    await expect(runWokenDrain({ job: 'duplicates-drain', queue, tick, wake: vi.fn() })).rejects.toThrow();
    expect(removed).toEqual(['old']);
  });
});
