/**
 * storageQueue.ts — TaskQueue on Azure Storage Queue, with a dispatch ledger
 * (AZURE_MIGRATION_DEV_PLAN.md §6.3 G2, D12).
 *
 * Storage Queue has delay (`visibilitytimeout` on Put Message) and retries
 * (a message that is not deleted reappears; `dequeueCount` counts tries), but
 * NO task names. Names are what make a re-sent /complete harmless on GCP, so we
 * restore them with a ledger doc per task, `task_dispatch/<queue>__<name>`:
 *
 *   1. create() the doc as `pending`. ALREADY_EXISTS ⇒ someone enqueued this
 *      name ⇒ 'duplicate' — UNLESS that doc is still `pending` and older than
 *      LEDGER_STALE_MS: its dispatcher died between create and send, so nothing
 *      was ever queued. Take it over (in a transaction, so two takers can't both
 *      send) and send. Same shape as the upload_dedup stale-claim reclaim.
 *   2. Put Message. If it fails, delete the ledger doc (best effort) and throw,
 *      so the caller falls back to an inline copy and a later retry is free to
 *      enqueue — Cloud Tasks reserves no name for a failed create either.
 *   3. Mark the doc `sent`. If THAT write fails the message is already queued;
 *      the worst case is a stale-`pending` takeover sending it a second time,
 *      which the worker's md5 claim makes harmless (it is the authoritative
 *      duplicate check on both clouds).
 *
 * The PAYLOAD lives in the ledger doc, not the message: Storage Queue caps a
 * message at 64 KiB of base64, and a 400-object recovery chunk of object names
 * can pass that. The message carries only the ledger id; the consumer reads the
 * doc. (Cloud Tasks' 1 MB body never forced this on GCP.)
 *
 * The ledger costs one document write + one read per task and nothing idle, so
 * it fits D14 (no Service Bus Standard for duplicate detection). Docs carry
 * `expireAt` for a store TTL (Cosmos container TTL, step 3).
 *
 * The consumer (an event-driven Container Apps job, D12) uses receive(),
 * readPayload() and remove() below; the job itself is jobs/uploadCopyConsumer.ts.
 *
 * REST, not `@azure/storage-queue`: one Put Message call does not justify a
 * dependency, and the managed identity's bearer token works directly.
 */

import type { DocumentStore } from '../db/types.js';
import type { EnqueueOutcome, TaskQueue, TaskSpec } from './types.js';

export const TASK_DISPATCH_COLLECTION = 'task_dispatch';
/** A `pending` ledger doc older than this lost its dispatcher. A dispatch is
 *  two HTTP calls; minutes of headroom is plenty and keeps a lost batch short. */
export const LEDGER_STALE_MS = 5 * 60 * 1000;
/** Ledger docs outlive any re-sent /complete and every recovery stagger. */
export const LEDGER_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Storage Queue's ceiling for Put Message `visibilitytimeout`. */
export const MAX_DELAY_SEC = 7 * 24 * 60 * 60;
/** Undelivered messages live this long. Matches the 7-day visibility cap and
 *  stays inside the staging bucket's 14-day lifecycle, so a message never
 *  points at bytes the lifecycle already reclaimed. */
export const MESSAGE_TTL_SEC = 7 * 24 * 60 * 60;
/** Payload ceiling in the ledger doc: under Firestore's 1 MiB doc limit (and
 *  Cosmos's 2 MB), with room for the doc's other fields. */
export const MAX_PAYLOAD_BYTES = 900 * 1024;
export const QUEUE_API_VERSION = '2021-12-02';

/** The message body: a pointer to the ledger doc that holds the payload.
 *  Versioned so the consumer can refuse a shape it doesn't know. */
export interface QueueEnvelope {
  v: 1;
  queue: string;
  name: string;
  ledgerId: string;
}

/** What the ledger doc holds for a task. */
export interface LedgerDoc<P> {
  queue: string;
  name: string;
  status: 'pending' | 'sent' | 'poison';
  payload: P;
  createdAt: Date;
  expireAt: Date;
  sentAt?: Date;
  takenOver?: boolean;
}

export type QueueFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface StorageQueueOptions {
  /** e.g. https://mmrphotosstaging.queue.core.windows.net */
  accountUrl: string;
  queue: string;
  db: () => DocumentStore;
  getToken?: () => Promise<string>;
  fetch?: QueueFetch;
  now?: () => number;
}

/** Cosmos ids may not contain / \ ? #; Firestore ids may not contain /. */
export function ledgerId(queue: string, name: string): string {
  return `${queue}__${encodeURIComponent(name)}`;
}

function isAlreadyExists(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 6 || code === 'already-exists') return true;
  return /already[ _]exists/i.test(String((err as { message?: unknown } | null)?.message ?? ''));
}

function millis(v: unknown): number | null {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  const maybe = v as { toMillis?: () => number } | null;
  if (maybe && typeof maybe.toMillis === 'function') return maybe.toMillis();
  return null;
}

/** Delay in whole seconds until `scheduleTime`, clamped to [0, MAX_DELAY_SEC]. */
export function delaySeconds(scheduleTime: string | undefined, nowMs: number): number {
  if (!scheduleTime) return 0;
  const at = Date.parse(scheduleTime);
  if (Number.isNaN(at)) throw new Error(`invalid scheduleTime: ${scheduleTime}`);
  return Math.min(MAX_DELAY_SEC, Math.max(0, Math.ceil((at - nowMs) / 1000)));
}

export interface ReceivedMessage {
  messageId: string;
  popReceipt: string;
  dequeueCount: number;
  envelope: QueueEnvelope | null;
  /** Set when the text is not a valid envelope (it is then poison by definition). */
  parseError?: string;
}

function xmlField(block: string, tag: string): string {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return m?.[1] ?? '';
}

function xmlUnescape(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** Parse a Get Messages response body. Exported for tests. */
export function parseMessages(xml: string): ReceivedMessage[] {
  const out: ReceivedMessage[] = [];
  for (const m of xml.matchAll(/<QueueMessage>([\s\S]*?)<\/QueueMessage>/g)) {
    const block = m[1] ?? '';
    const msg: ReceivedMessage = {
      messageId: xmlField(block, 'MessageId'),
      popReceipt: xmlUnescape(xmlField(block, 'PopReceipt')),
      dequeueCount: Number(xmlField(block, 'DequeueCount')) || 0,
      envelope: null,
    };
    try {
      const env = JSON.parse(Buffer.from(xmlUnescape(xmlField(block, 'MessageText')), 'base64').toString('utf8')) as QueueEnvelope;
      if (env?.v !== 1 || typeof env.ledgerId !== 'string' || typeof env.name !== 'string') throw new Error('not a v1 envelope');
      msg.envelope = env;
    } catch (err) {
      msg.parseError = err instanceof Error ? err.message : String(err);
    }
    out.push(msg);
  }
  return out;
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function defaultToken(): Promise<string> {
  const { DefaultAzureCredential } = await import('@azure/identity');
  const t = await new DefaultAzureCredential().getToken('https://storage.azure.com/.default');
  if (!t?.token) throw new Error('could not get a Storage token from DefaultAzureCredential');
  return t.token;
}

export class StorageQueue implements TaskQueue {
  private readonly getToken: () => Promise<string>;
  private readonly fetchImpl: QueueFetch;
  private readonly now: () => number;

  constructor(private readonly opts: StorageQueueOptions) {
    this.getToken = opts.getToken ?? defaultToken;
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as QueueFetch);
    this.now = opts.now ?? Date.now;
  }

  async enqueue<P>(task: TaskSpec<P>): Promise<EnqueueOutcome> {
    // Size-check and build everything before touching the ledger, so a task
    // that cannot be sent never reserves its name.
    const payloadBytes = Buffer.byteLength(JSON.stringify(task.payload));
    if (payloadBytes > MAX_PAYLOAD_BYTES) {
      throw new Error(`task ${task.name}: payload is ${payloadBytes} bytes, over the ${MAX_PAYLOAD_BYTES} ledger limit`);
    }
    const delay = delaySeconds(task.scheduleTime, this.now());
    const id = ledgerId(this.opts.queue, task.name);
    const envelope: QueueEnvelope = { v: 1, queue: this.opts.queue, name: task.name, ledgerId: id };
    const text = Buffer.from(JSON.stringify(envelope)).toString('base64');

    const ref = this.opts.db().collection(TASK_DISPATCH_COLLECTION).doc(id);
    const fresh = (): LedgerDoc<P> => {
      const nowMs = this.now();
      return {
        queue: this.opts.queue,
        name: task.name,
        status: 'pending',
        payload: task.payload,
        createdAt: new Date(nowMs),
        expireAt: new Date(nowMs + LEDGER_TTL_MS),
      };
    };
    try {
      await ref.create(fresh());
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
      if (!(await this.takeOverIfStale(ref, fresh))) return 'duplicate';
    }

    try {
      await this.put(text, delay);
    } catch (err) {
      await ref.delete().catch(() => undefined);
      throw err;
    }
    await ref.update({ status: 'sent', sentAt: new Date(this.now()) }).catch(() => undefined);
    return 'queued';
  }

  /** True when the existing ledger doc was an abandoned `pending` and we now own it. */
  private async takeOverIfStale<P>(
    ref: ReturnType<ReturnType<DocumentStore['collection']>['doc']>,
    fresh: () => LedgerDoc<P>,
  ): Promise<boolean> {
    return this.opts.db().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        // Deleted after a failed send — the name is free again.
        tx.set(ref, fresh());
        return true;
      }
      const data = snap.data() ?? {};
      if (data.status !== 'pending') return false;
      const created = millis(data.createdAt);
      // Unknown age must not license a second send.
      if (created === null || this.now() - created < LEDGER_STALE_MS) return false;
      // Our payload replaces the dead dispatcher's: same name ⇒ same batch.
      tx.set(ref, { ...fresh(), takenOver: true });
      return true;
    });
  }

  /**
   * Consumer side: the payload a message points at, or null when the ledger
   * doc is gone (expired, or deleted after a failed send — either way there is
   * no work to do). The job entrypoint (D12) calls this, then runs the handler.
   */
  async readPayload<P>(envelope: QueueEnvelope): Promise<P | null> {
    if (envelope.v !== 1 || envelope.queue !== this.opts.queue) {
      throw new Error(`unexpected queue envelope: ${JSON.stringify(envelope).slice(0, 200)}`);
    }
    const snap = await this.opts.db().collection(TASK_DISPATCH_COLLECTION).doc(envelope.ledgerId).get();
    if (!snap.exists) return null;
    return ((snap.data() ?? {}) as LedgerDoc<P>).payload ?? null;
  }

  // ── consumer side (the Azure job, D12) ────────────────────────────────────

  /**
   * Take up to `max` messages, hiding each for `visibilitySec`. A message that is
   * not removed within that window reappears with `dequeueCount + 1`, which is
   * Storage Queue's retry (Cloud Tasks retries a task past its dispatch
   * deadline the same way).
   */
  async receive(max: number, visibilitySec: number): Promise<ReceivedMessage[]> {
    const url =
      `${this.queueUrl()}/messages?numofmessages=${Math.max(1, Math.min(32, max))}` +
      `&visibilitytimeout=${visibilitySec}`;
    const res = await this.fetchImpl(url, { method: 'GET', headers: await this.headers() });
    if (!res.ok) throw new Error(`Storage Queue get ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return parseMessages(await res.text());
  }

  /** Delete a received message. A 404 (already gone) is success. */
  async remove(msg: ReceivedMessage): Promise<void> {
    const url =
      `${this.queueUrl()}/messages/${encodeURIComponent(msg.messageId)}` +
      `?popreceipt=${encodeURIComponent(msg.popReceipt)}`;
    const res = await this.fetchImpl(url, { method: 'DELETE', headers: await this.headers() });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Storage Queue delete ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
  }

  /** Mark a task's ledger doc after the consumer gave up on it. */
  async markPoison(envelope: QueueEnvelope, reason: string): Promise<void> {
    await this.opts
      .db()
      .collection(TASK_DISPATCH_COLLECTION)
      .doc(envelope.ledgerId)
      .set({ status: 'poison', poisonedAt: new Date(this.now()), poisonReason: reason.slice(0, 500) }, { merge: true });
  }

  private queueUrl(): string {
    return `${this.opts.accountUrl.replace(/\/$/, '')}/${encodeURIComponent(this.opts.queue)}`;
  }

  private async headers(): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${await this.getToken()}`, 'x-ms-version': QUEUE_API_VERSION };
  }

  private async put(text: string, delaySec: number): Promise<void> {
    const url = `${this.queueUrl()}/messages?visibilitytimeout=${delaySec}&messagettl=${MESSAGE_TTL_SEC}`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { ...(await this.headers()), 'Content-Type': 'application/xml' },
      body: `<QueueMessage><MessageText>${xmlEscape(text)}</MessageText></QueueMessage>`,
    });
    if (!res.ok) throw new Error(`Storage Queue put ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}
