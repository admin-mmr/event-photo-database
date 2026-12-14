/**
 * cosmosDb.test.ts — the Cosmos adapter against the SAME contract as the
 * Firestore-shaped fake, plus the behaviours that are Cosmos-specific.
 *
 * The store runs over `helpers/fakeCosmos.ts`, which executes the generated SQL
 * in memory. That covers translation and semantics; it cannot cover RU cost,
 * index requirements, or real cross-partition ORDER BY — those need the emulator
 * or a live account and stay an AZ4 item.
 */

import { describe, it, expect } from 'vitest';

import {
  ConflictError,
  CosmosStore,
  PARTITION_KEYS,
  PreconditionFailedError,
  QUERY_PAGE_SIZE,
  TTL_FIELDS,
  decodeDocId,
  encodeDocId,
  partitionKeyPath,
  sdkOps,
  ttlSecondsUntil,
  type CosmosOps,
} from '../src/lib/db/cosmosDb.js';
import { runDocumentStoreContract } from './helpers/documentStoreContract.js';
import { FakeCosmos, cosmosHarness } from './helpers/fakeCosmos.js';

runDocumentStoreContract('CosmosStore', cosmosHarness);

describe('Cosmos adapter — partition keys', () => {
  it('derives the partition key from the id only when the key path is /id', () => {
    expect(partitionKeyPath('events')).toBe('/id');
    expect(partitionKeyPath('photos')).toBe('/eventId');
    // Unlisted containers fall back to /id.
    expect(partitionKeyPath('something_new')).toBe('/id');
  });

  it('point-reads a /eventId-partitioned document without knowing the event', async () => {
    // The real constraint: gallery/download do collection('photos').doc(id).get()
    // with no eventId in hand. This must still find the document.
    const h = cosmosHarness();
    h.seed('photos', { p1: { eventId: 'e1', name: 'a.jpg' } });
    const snap = await h.store.collection('photos').doc('p1').get();
    expect(snap.exists).toBe(true);
    expect(snap.data()).toEqual({ eventId: 'e1', name: 'a.jpg' });
  });

  it('deletes a /eventId-partitioned document without knowing the event', async () => {
    const h = cosmosHarness();
    h.seed('photos', { p1: { eventId: 'e1' } });
    await h.store.collection('photos').doc('p1').delete();
    expect(h.peek('photos', 'p1')).toBeUndefined();
  });

  it('every collection the api uses has an explicit partition key', () => {
    // Guards against a new collection silently defaulting to /id when its
    // queries filter on something else — an RU cliff that only shows up in prod.
    const used = [
      'admin_audit', 'auditLog', 'clubs', 'consents', 'emailPrefs', 'events',
      'match_feedback', 'match_runs', 'photos', 'rate_limits', 'specialFolders',
      'uploadLinks', 'users', 'upload_batches', 'upload_dedup', 'find_me_uploads',
      'folderRebuildBatches', 'duplicateRemovalBatches', 'task_dispatch',
    ];
    const missing = used.filter((c) => !(c in PARTITION_KEYS));
    expect(missing).toEqual([]);
  });
});

describe('Cosmos adapter — document ids', () => {
  it('round-trips ids containing characters Cosmos forbids', () => {
    for (const id of ['a/b', 'a\\b', 'a?b', 'a#b', 'plain-id', 'b:u1:1700000000']) {
      expect(decodeDocId(encodeDocId(id))).toBe(id);
    }
  });

  it('leaves ordinary ids untouched', () => {
    // Composite rate-limit ids and Drive file ids must not be rewritten.
    expect(encodeDocId('search:u1:1700000000')).toBe('search:u1:1700000000');
    expect(encodeDocId('1a2B_c-d')).toBe('1a2B_c-d');
  });

  it('exposes the decoded id on a snapshot', async () => {
    const h = cosmosHarness();
    await h.store.collection('events').doc('a#b').set({ n: 1 });
    const snap = await h.store.collection('events').doc('a#b').get();
    expect(snap.id).toBe('a#b');
    expect(snap.exists).toBe(true);
  });
});

describe('Cosmos adapter — optimistic concurrency', () => {
  /** Ops that fail the first write with the given error, then behave normally. */
  function flaky(base: CosmosOps, err: Error): CosmosOps {
    let thrown = false;
    return {
      ...base,
      readById: (c, i, p) => base.readById(c, i, p),
      query: (c, s) => base.query(c, s),
      remove: (c, i, p) => base.remove(c, i, p),
      upsert: async (c, b, m) => {
        if (!thrown) {
          thrown = true;
          throw err;
        }
        return base.upsert(c, b, m);
      },
      create: async (c, b) => {
        if (!thrown) {
          thrown = true;
          throw err;
        }
        return base.create(c, b);
      },
    };
  }

  it('retries a transaction when the ETag no longer matches', async () => {
    const ops = new FakeCosmos();
    const store = new CosmosStore(flaky(ops, new PreconditionFailedError('etag mismatch')));
    let bodyRuns = 0;

    const result = await store.runTransaction(async (tx) => {
      bodyRuns += 1;
      const ref = store.collection('rate_limits').doc('k');
      const snap = await tx.get(ref);
      const n = ((snap.data()?.count as number | undefined) ?? 0) + 1;
      tx.set(ref, { count: n }, { merge: true });
      return n;
    });

    // The body re-ran against fresh state rather than the write being lost.
    expect(bodyRuns).toBe(2);
    expect(result).toBe(1);
    expect(ops.containers.get('rate_limits')?.get('k')?.count).toBe(1);
  });

  it('retries when a concurrent writer created the document first', async () => {
    // The read said "absent", so the commit uses create(); a 409 means someone
    // else won the race and the body must re-run — this is the claim path that
    // the 2026-07-27 upload loss turned on.
    const ops = new FakeCosmos();
    const store = new CosmosStore(flaky(ops, new ConflictError('already exists')));
    let bodyRuns = 0;

    await store.runTransaction(async (tx) => {
      bodyRuns += 1;
      const ref = store.collection('upload_dedup').doc('md5');
      await tx.get(ref);
      tx.set(ref, { owner: 'me' }, { merge: true });
    });

    expect(bodyRuns).toBe(2);
  });

  it('refuses a transaction that writes two different documents', async () => {
    // Cosmos has no cross-partition atomicity; failing loudly beats pretending.
    const store = new CosmosStore(new FakeCosmos());
    await expect(
      store.runTransaction(async (tx) => {
        tx.set(store.collection('events').doc('a'), { x: 1 });
        tx.set(store.collection('events').doc('b'), { x: 2 });
      }),
    ).rejects.toThrow(/only single-document transactions/);
  });

  it('set+merge retries rather than losing a concurrent write', async () => {
    const ops = new FakeCosmos();
    const store = new CosmosStore(flaky(ops, new PreconditionFailedError('etag mismatch')));
    await ops.create('events', { id: 'e1', a: 1 });
    await store.collection('events').doc('e1').set({ b: 2 }, { merge: true });
    const row = ops.containers.get('events')?.get('e1');
    expect(row?.a).toBe(1);
    expect(row?.b).toBe(2);
  });
});

// G7: Firestore expires rate_limits / task_dispatch by a TTL policy on
// `expireAt`. Cosmos expires an item `ttl` seconds after its last write, so the
// adapter writes `ttl` from `expireAt` on every write.
describe('Cosmos TTL from expireAt (G7)', () => {
  it('ttlSecondsUntil: whole seconds, at least 1, null for a non-time', () => {
    const now = Date.parse('2026-12-08T00:00:00Z');
    expect(ttlSecondsUntil(new Date(now + 90_500), now)).toBe(91);
    expect(ttlSecondsUntil('2026-12-08T01:00:00Z', now)).toBe(3600);
    expect(ttlSecondsUntil({ toMillis: () => now + 10_000 }, now)).toBe(10);
    expect(ttlSecondsUntil(new Date(now - 5_000), now)).toBe(1);
    expect(ttlSecondsUntil(undefined, now)).toBeNull();
    expect(ttlSecondsUntil('not a date', now)).toBeNull();
  });

  it('writes ttl on set, create, update and transactions — and never shows it on read', async () => {
    const ops = new FakeCosmos();
    const db = new CosmosStore(ops);
    const soon = new Date(Date.now() + 3_600_000);
    const raw = (c: string, id: string) => ops.containers.get(c)?.get(id) as Record<string, unknown>;

    await db.collection('rate_limits').doc('a').set({ count: 1, expireAt: soon });
    expect(raw('rate_limits', 'a').ttl).toBeGreaterThan(3500);
    expect((await db.collection('rate_limits').doc('a').get()).data()).not.toHaveProperty('ttl');

    await db.collection('task_dispatch').doc('b').create({ status: 'pending', expireAt: soon });
    expect(raw('task_dispatch', 'b').ttl).toBeGreaterThan(3500);

    // An update that does not touch expireAt keeps a ttl computed from the stored value.
    await db.collection('rate_limits').doc('a').update({ count: 2 });
    expect(raw('rate_limits', 'a').ttl).toBeGreaterThan(3500);

    const ref = db.collection('rate_limits').doc('c');
    await db.runTransaction(async (tx) => {
      await tx.get(ref);
      tx.set(ref, { count: 1, expireAt: soon });
    });
    expect(raw('rate_limits', 'c').ttl).toBeGreaterThan(3500);
  });

  it('a doc without a usable expireAt gets no ttl (never expires), as on Firestore', async () => {
    const ops = new FakeCosmos();
    const db = new CosmosStore(ops);
    await db.collection('rate_limits').doc('a').set({ count: 1 });
    expect(ops.containers.get('rate_limits')?.get('a')).not.toHaveProperty('ttl');
  });

  it('only the listed collections — and NEVER find_me_uploads (a TTL would strand selfies)', async () => {
    expect(Object.keys(TTL_FIELDS).sort()).toEqual(['rate_limits', 'task_dispatch']);
    const ops = new FakeCosmos();
    const db = new CosmosStore(ops);
    const soon = new Date(Date.now() + 3_600_000);
    await db.collection('find_me_uploads').doc('u').set({ uid: 'x', expireAt: soon, expiresAt: soon.toISOString() });
    await db.collection('photos').doc('p').set({ eventId: 'e', expireAt: soon });
    expect(ops.containers.get('find_me_uploads')?.get('u')).not.toHaveProperty('ttl');
    expect(ops.containers.get('photos')?.get('p')).not.toHaveProperty('ttl');
  });
});

// bootstrap.sh creates one Cosmos container per PARTITION_KEYS entry, so a
// collection missing from the map would have no container on Azure.
describe('PARTITION_KEYS is the complete container list', () => {
  it('lists every collection the api and the Python services use', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = new URL('../..', import.meta.url).pathname;
    const files: string[] = [];
    const walk = (dir: string, ext: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name.startsWith('.')) continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p, ext);
        else if (p.endsWith(ext) && !/test_|\.test\./.test(name)) files.push(p);
      }
    };
    walk(join(root, 'api/src'), '.ts');
    for (const svc of ['indexer', 'matcher', 'outfit-tagger']) walk(join(root, svc), '.py');
    const used = new Set<string>();
    const patterns = [
      /collection\(\s*['"]([A-Za-z_]+)['"]/g,
      /COLLECTION\w*\s*=\s*['"]([A-Za-z_]+)['"]/g,
    ];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const re of patterns) for (const m of src.matchAll(re)) used.add(m[1]!);
    }
    expect(used.size).toBeGreaterThan(15); // the scan itself works
    const missing = [...used].filter((c) => !(c in PARTITION_KEYS)).sort();
    expect(missing).toEqual([]);
  });
});

describe('Cosmos adapter — query page size', () => {
  // maxItemCount -1 + ORDER BY / OFFSET / TOP hangs @azure/cosmos 4.10.0 against
  // the real service with the event loop blocked (2026-12-14 scratch run).
  it('never asks the SDK for maxItemCount -1', async () => {
    const seen: unknown[] = [];
    const db = {
      container: () => ({
        items: {
          query: (_sql: unknown, opts: unknown) => {
            seen.push(opts);
            return { fetchAll: async () => ({ resources: [] }) };
          },
        },
      }),
    };
    await sdkOps(db as unknown as Parameters<typeof sdkOps>[0]).query('photos', {
      query: 'SELECT * FROM c ORDER BY c.createdAt ASC OFFSET 0 LIMIT 5',
      parameters: [],
    });
    expect(seen).toEqual([{ maxItemCount: QUERY_PAGE_SIZE }]);
    expect(QUERY_PAGE_SIZE).toBeGreaterThan(0);
  });
});
