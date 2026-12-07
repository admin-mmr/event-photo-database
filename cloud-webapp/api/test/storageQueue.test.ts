/**
 * storageQueue.test.ts — the Azure TaskQueue and its dispatch ledger
 * (AZURE_MIGRATION_DEV_PLAN.md §6.3 G2).
 *
 * Runs over BOTH fake document stores (Firestore-shaped and Cosmos-shaped): the
 * ledger's name-dedup rests on create()'s ALREADY_EXISTS, which is exactly what
 * differed between them before G2. The queue itself is a fake Put Message
 * endpoint; a live queue is a step 4 smoke.
 */

import { describe, it, expect } from 'vitest';

import type { DocumentStore } from '../src/lib/db/types.js';
import {
  LEDGER_STALE_MS,
  MAX_DELAY_SEC,
  MAX_PAYLOAD_BYTES,
  MESSAGE_TTL_SEC,
  QUEUE_API_VERSION,
  StorageQueue,
  TASK_DISPATCH_COLLECTION,
  delaySeconds,
  ledgerId,
  type QueueEnvelope,
  type QueueFetch,
} from '../src/lib/tasks/storageQueue.js';
import { fakeStore } from './helpers/fakeDb.js';
import { cosmosHarness } from './helpers/fakeCosmos.js';

const ACCOUNT = 'https://mmrphotosstaging.queue.core.windows.net';
const T0 = Date.parse('2026-12-07T12:00:00Z');

function fakeQueue(status = 201) {
  const puts: Array<{ url: string; headers: Record<string, string>; envelope: QueueEnvelope }> = [];
  let nextStatus = status;
  const fetch: QueueFetch = async (url, init) => {
    const text = /<MessageText>(.*)<\/MessageText>/.exec(init.body ?? '')?.[1] ?? '';
    const s = nextStatus;
    if (s >= 200 && s < 300) {
      puts.push({ url, headers: init.headers, envelope: JSON.parse(Buffer.from(text, 'base64').toString('utf8')) });
    }
    return { ok: s >= 200 && s < 300, status: s, text: async () => (s >= 300 ? 'QueueNotFound' : '') };
  };
  return { fetch, puts, fail: (s: number) => (nextStatus = s) };
}

const stores: Array<[string, () => DocumentStore]> = [
  ['FakeStore', () => fakeStore()],
  ['CosmosStore', () => cosmosHarness().store],
];

describe.each(stores)('StorageQueue over %s', (_label, makeStore) => {
  function setup(status = 201) {
    const db = makeStore();
    const q = fakeQueue(status);
    let now = T0;
    const queue = new StorageQueue({
      accountUrl: ACCOUNT,
      queue: 'upload-process',
      db: () => db,
      getToken: async () => 'TOKEN',
      fetch: q.fetch,
      now: () => now,
    });
    const ledger = (name: string) => db.collection(TASK_DISPATCH_COLLECTION).doc(ledgerId('upload-process', name));
    return { db, q, queue, ledger, advance: (ms: number) => (now += ms) };
  }

  const payload = { token: 'tok', batchId: 'b1', objectNames: ['vol/ev1/b1/u1.jpg'] };

  it('puts a pointer message and keeps the payload in a `sent` ledger doc', async () => {
    const { q, queue, ledger } = setup();
    await expect(queue.enqueue({ name: 'b1', payload })).resolves.toBe('queued');

    expect(q.puts).toHaveLength(1);
    const put = q.puts[0]!;
    expect(put.url).toBe(`${ACCOUNT}/upload-process/messages?visibilitytimeout=0&messagettl=${MESSAGE_TTL_SEC}`);
    expect(put.headers).toMatchObject({ Authorization: 'Bearer TOKEN', 'x-ms-version': QUEUE_API_VERSION });
    expect(put.envelope).toEqual({ v: 1, queue: 'upload-process', name: 'b1', ledgerId: ledgerId('upload-process', 'b1') });

    const doc = (await ledger('b1').get()).data()!;
    expect(doc).toMatchObject({ status: 'sent', name: 'b1', queue: 'upload-process', payload });
  });

  it('a second enqueue of the same name is a no-op (the Cloud Tasks 409)', async () => {
    const { q, queue } = setup();
    await queue.enqueue({ name: 'b1', payload });
    await expect(queue.enqueue({ name: 'b1', payload })).resolves.toBe('duplicate');
    expect(q.puts).toHaveLength(1);
  });

  it('a recent `pending` doc means another dispatcher is mid-send: duplicate, no second put', async () => {
    const { q, queue, ledger, advance } = setup();
    await ledger('b1').create({ queue: 'upload-process', name: 'b1', status: 'pending', payload, createdAt: new Date(T0) });
    advance(LEDGER_STALE_MS - 1000);
    await expect(queue.enqueue({ name: 'b1', payload })).resolves.toBe('duplicate');
    expect(q.puts).toHaveLength(0);
  });

  it('a stale `pending` doc lost its dispatcher: take it over and send', async () => {
    const { q, queue, ledger, advance } = setup();
    await ledger('b1').create({ queue: 'upload-process', name: 'b1', status: 'pending', payload: { old: true }, createdAt: new Date(T0) });
    advance(LEDGER_STALE_MS + 1000);
    await expect(queue.enqueue({ name: 'b1', payload })).resolves.toBe('queued');
    expect(q.puts).toHaveLength(1);
    expect((await ledger('b1').get()).data()).toMatchObject({ status: 'sent', payload, takenOver: true });
  });

  it('a `pending` doc of unknown age is never taken over', async () => {
    const { q, queue, ledger, advance } = setup();
    await ledger('b1').create({ queue: 'upload-process', name: 'b1', status: 'pending', payload });
    advance(LEDGER_STALE_MS * 10);
    await expect(queue.enqueue({ name: 'b1', payload })).resolves.toBe('duplicate');
    expect(q.puts).toHaveLength(0);
  });

  it('a failed put frees the name and throws, so the caller copies inline and a retry can enqueue', async () => {
    const { q, queue, ledger } = setup();
    q.fail(404);
    await expect(queue.enqueue({ name: 'b1', payload })).rejects.toThrow(/Storage Queue put 404/);
    expect((await ledger('b1').get()).exists).toBe(false);

    q.fail(201);
    await expect(queue.enqueue({ name: 'b1', payload })).resolves.toBe('queued');
    expect(q.puts).toHaveLength(1);
  });

  it('delays by scheduleTime via visibilitytimeout, clamped to the 7-day cap', async () => {
    const { q, queue } = setup();
    await queue.enqueue({ name: 'a', payload, scheduleTime: new Date(T0 + 90_500).toISOString() });
    await queue.enqueue({ name: 'b', payload, scheduleTime: new Date(T0 + 30 * 86_400_000).toISOString() });
    await queue.enqueue({ name: 'c', payload, scheduleTime: new Date(T0 - 60_000).toISOString() });
    expect(q.puts.map((p) => new URL(p.url).searchParams.get('visibilitytimeout'))).toEqual([
      '91',
      String(MAX_DELAY_SEC),
      '0',
    ]);
  });

  it('refuses an oversized payload before reserving the name', async () => {
    const { q, queue, ledger } = setup();
    const big = { objectNames: ['x'.repeat(MAX_PAYLOAD_BYTES)] };
    await expect(queue.enqueue({ name: 'big', payload: big })).rejects.toThrow(/ledger limit/);
    expect((await ledger('big').get()).exists).toBe(false);
    expect(q.puts).toHaveLength(0);
  });

  it('carries a 400-object recovery chunk that would not fit in a 64 KiB message', async () => {
    const { q, queue } = setup();
    const objectNames = Array.from({ length: 400 }, (_, i) =>
      `vol/4207f053-07a0-4c8f-82b4-53d13a79c3e2/0943fe37-aaaa-bbbb-cccc-dddddddddddd/IMG_${i}_central_park_finish_line_mile_26.jpeg`,
    );
    expect(Buffer.from(JSON.stringify({ objectNames })).toString('base64').length).toBeGreaterThan(64 * 1024);
    await expect(queue.enqueue({ name: 'rec1', payload: { linkId: 'l', batchId: 'rec1', objectNames } })).resolves.toBe('queued');
    expect(Buffer.from(JSON.stringify(q.puts[0]!.envelope)).toString('base64').length).toBeLessThan(1024);
  });

  it('readPayload returns what was enqueued, and null once the ledger doc is gone', async () => {
    const { q, queue, ledger } = setup();
    await queue.enqueue({ name: 'b1', payload });
    const env = q.puts[0]!.envelope;
    await expect(queue.readPayload(env)).resolves.toEqual(payload);
    await ledger('b1').delete();
    await expect(queue.readPayload(env)).resolves.toBeNull();
    await expect(queue.readPayload({ ...env, queue: 'other' })).rejects.toThrow(/unexpected queue envelope/);
  });
});

describe('helpers', () => {
  it('ledgerId never contains characters Cosmos or Firestore reject in ids', () => {
    expect(ledgerId('upload-process', 'a/b?c#d\\e')).not.toMatch(/[/?#\\]/);
  });

  it('delaySeconds rejects a malformed time instead of sending immediately', () => {
    expect(() => delaySeconds('not-a-time', T0)).toThrow(/invalid scheduleTime/);
    expect(delaySeconds(undefined, T0)).toBe(0);
  });
});
