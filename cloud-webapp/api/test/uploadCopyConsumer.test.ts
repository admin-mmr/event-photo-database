/**
 * uploadCopyConsumer.test.ts — the Azure upload-copy job (D12) and the Storage
 * Queue receive/delete calls it rests on. Delivery must behave like Cloud Tasks:
 * a failure is retried, a finished batch is removed, a hopeless one stops.
 */

import { describe, it, expect, vi } from 'vitest';

import {
  MAX_DEQUEUE,
  VISIBILITY_SEC,
  consumeUploadCopy,
  handleMessage,
  type ConsumerDeps,
} from '../src/jobs/uploadCopyConsumer.js';
import {
  StorageQueue,
  ledgerId,
  parseMessages,
  type QueueEnvelope,
  type QueueFetch,
  type ReceivedMessage,
} from '../src/lib/tasks/storageQueue.js';
import { fakeStore } from './helpers/fakeDb.js';

const env1: QueueEnvelope = { v: 1, queue: 'upload-process', name: 'b1', ledgerId: ledgerId('upload-process', 'b1') };
const payload = { token: 'tok', batchId: 'b1', objectNames: ['vol/ev1/b1/u1.jpg'] };

function msg(over: Partial<ReceivedMessage> = {}): ReceivedMessage {
  return { messageId: 'm1', popReceipt: 'p1', dequeueCount: 1, envelope: env1, ...over };
}

function deps(over: { payload?: unknown; process?: ConsumerDeps['process'] } = {}) {
  const queue = {
    receive: vi.fn(async () => [msg()]),
    remove: vi.fn(async () => undefined),
    readPayload: vi.fn(async () => ('payload' in over ? over.payload : payload)) as ConsumerDeps['queue']['readPayload'],
    markPoison: vi.fn(async () => undefined),
  };
  const process = over.process ?? vi.fn(async () => ({ copied: 1 }));
  return { queue, process, deps: { queue, process } as ConsumerDeps };
}

describe('handleMessage', () => {
  it('runs the batch through the shared handler, then deletes the message', async () => {
    const d = deps();
    await expect(handleMessage(msg(), d.deps)).resolves.toBe('done');
    expect(d.process).toHaveBeenCalledWith(payload);
    expect(d.queue.remove).toHaveBeenCalledTimes(1);
  });

  it('a failed copy leaves the message in the queue, so it reappears and is retried', async () => {
    const d = deps({ process: vi.fn(async () => { throw new Error('Drive 503'); }) });
    await expect(handleMessage(msg(), d.deps)).resolves.toBe('retry');
    expect(d.queue.remove).not.toHaveBeenCalled();
    expect(d.queue.markPoison).not.toHaveBeenCalled();
  });

  it(`still retries on try ${MAX_DEQUEUE}`, async () => {
    const d = deps({ process: vi.fn(async () => { throw new Error('x'); }) });
    await expect(handleMessage(msg({ dequeueCount: MAX_DEQUEUE }), d.deps)).resolves.toBe('retry');
  });

  it('past the retry limit: poison — ledger marked, message deleted, batch NOT run', async () => {
    const d = deps();
    await expect(handleMessage(msg({ dequeueCount: MAX_DEQUEUE + 1 }), d.deps)).resolves.toBe('poison');
    expect(d.process).not.toHaveBeenCalled();
    expect(d.queue.markPoison).toHaveBeenCalledWith(env1, expect.stringContaining('dequeueCount'));
    expect(d.queue.remove).toHaveBeenCalledTimes(1);
  });

  it('an unreadable message is poison on sight', async () => {
    const d = deps();
    await expect(handleMessage(msg({ envelope: null, parseError: 'bad' }), d.deps)).resolves.toBe('poison');
    expect(d.process).not.toHaveBeenCalled();
    expect(d.queue.remove).toHaveBeenCalledTimes(1);
  });

  it('no ledger doc means no work: delete the message without running anything', async () => {
    const d = deps({ payload: null });
    await expect(handleMessage(msg(), d.deps)).resolves.toBe('no_work');
    expect(d.process).not.toHaveBeenCalled();
    expect(d.queue.remove).toHaveBeenCalledTimes(1);
  });
});

describe('consumeUploadCopy', () => {
  it('hides each message for the Cloud Tasks dispatch deadline while it works', async () => {
    const d = deps();
    await expect(consumeUploadCopy(d.deps, 1)).resolves.toEqual({ received: 1, done: 1, retry: 0, poison: 0, no_work: 0 });
    expect(d.queue.receive).toHaveBeenCalledWith(1, VISIBILITY_SEC);
    expect(VISIBILITY_SEC).toBe(1800);
  });

  it('an empty queue is a clean no-op', async () => {
    const d = deps();
    d.queue.receive.mockResolvedValueOnce([]);
    await expect(consumeUploadCopy(d.deps)).resolves.toEqual({ received: 0, done: 0, retry: 0, poison: 0, no_work: 0 });
  });
});

describe('StorageQueue receive/remove (REST)', () => {
  const ACCOUNT = 'https://mmrphotosstaging.queue.core.windows.net';
  const text = Buffer.from(JSON.stringify(env1)).toString('base64');
  const body =
    '<?xml version="1.0" encoding="utf-8"?><QueueMessagesList><QueueMessage>' +
    '<MessageId>id-1</MessageId><InsertionTime>x</InsertionTime><ExpirationTime>x</ExpirationTime>' +
    '<PopReceipt>AgAAAA&amp;+/=</PopReceipt><TimeNextVisible>x</TimeNextVisible><DequeueCount>3</DequeueCount>' +
    `<MessageText>${text}</MessageText></QueueMessage></QueueMessagesList>`;

  it('parses a Get Messages body, unescaping the pop receipt', () => {
    expect(parseMessages(body)).toEqual([{ messageId: 'id-1', popReceipt: 'AgAAAA&+/=', dequeueCount: 3, envelope: env1 }]);
  });

  it('flags a message that is not a v1 envelope instead of throwing', () => {
    const bad = body.replace(text, Buffer.from('{"hello":1}').toString('base64'));
    const [m] = parseMessages(bad);
    expect(m?.envelope).toBeNull();
    expect(m?.parseError).toMatch(/v1 envelope/);
  });

  it('GETs with numofmessages + visibilitytimeout, DELETEs with the encoded pop receipt, and treats 404 as gone', async () => {
    const calls: Array<{ method: string; url: string }> = [];
    let deleteStatus = 204;
    const fetch: QueueFetch = async (url, init) => {
      calls.push({ method: init.method, url });
      if (init.method === 'GET') return { ok: true, status: 200, text: async () => body };
      return { ok: deleteStatus < 300, status: deleteStatus, text: async () => '' };
    };
    const q = new StorageQueue({ accountUrl: ACCOUNT, queue: 'upload-process', db: fakeStore, getToken: async () => 'T', fetch });
    const [m] = await q.receive(1, 1800);
    await q.remove(m!);
    deleteStatus = 404;
    await expect(q.remove(m!)).resolves.toBeUndefined();
    deleteStatus = 500;
    await expect(q.remove(m!)).rejects.toThrow(/delete 500/);
    expect(calls[0]).toEqual({ method: 'GET', url: `${ACCOUNT}/upload-process/messages?numofmessages=1&visibilitytimeout=1800` });
    expect(calls[1]).toEqual({ method: 'DELETE', url: `${ACCOUNT}/upload-process/messages/id-1?popreceipt=AgAAAA%26%2B%2F%3D` });
  });

  it('markPoison keeps the payload and records why', async () => {
    const db = fakeStore();
    const q = new StorageQueue({ accountUrl: ACCOUNT, queue: 'upload-process', db: () => db, getToken: async () => 'T', fetch: async () => ({ ok: true, status: 201, text: async () => '' }) });
    await q.enqueue({ name: 'b1', payload });
    await q.markPoison(env1, 'dequeueCount 6');
    const doc = (await db.collection('task_dispatch').doc(env1.ledgerId).get()).data();
    expect(doc).toMatchObject({ status: 'poison', poisonReason: 'dequeueCount 6', payload });
  });
});
