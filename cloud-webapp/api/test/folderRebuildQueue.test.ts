import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Unit test for the managed-folder rebuild queue (folderRebuildQueue.ts):
 * enqueue → drain (claim/rebuild each event) → done + one public-index refresh,
 * including a per-event failure. Firestore, the Drive-heavy rebuild fns, and the
 * public-index refresh are faked with an in-memory store.
 */

const state = vi.hoisted(() => {
  return {
    docs: new Map<string, Record<string, unknown>>(),
    seq: 0,
    rebuilt: [] as string[],
    failOn: new Set<string>(),
    publicRefreshed: 0,
    onRebuild: null as null | (() => void),
    seenAttempts: [] as number[],
    /** Every call to rebuildEventFoldersResumable, with what it was given. */
    resumableCalls: [] as Array<{ id: string; photos: boolean; kinds: string[]; cursor?: unknown; deadlineMs: number }>,
    /** Scripted outcomes for rebuildEventFoldersResumable (shifted per call);
     *  empty = complete normally. */
    resumableScript: [] as Array<{ completed: false; cursor: Record<string, unknown>; progressed: boolean }>,
    clone: <T>(o: T): T => JSON.parse(JSON.stringify(o)) as T,
    applyUpdate(cur: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
      const out: Record<string, unknown> = { ...cur };
      for (const [k, v] of Object.entries(patch)) {
        if (v && typeof v === 'object' && '__arrayUnion' in (v as Record<string, unknown>)) {
          const arr = Array.isArray(out[k]) ? [...(out[k] as unknown[])] : [];
          for (const item of (v as { __arrayUnion: unknown[] }).__arrayUnion) arr.push(item);
          out[k] = arr;
        } else {
          out[k] = v;
        }
      }
      return out;
    },
  };
});

vi.mock('@google-cloud/firestore', () => ({
  FieldValue: { arrayUnion: (...vals: unknown[]) => ({ __arrayUnion: vals }) },
}));

vi.mock('../src/lib/logger.js', () => ({
  logger: { info() {}, warn() {}, error() {}, debug() {} },
}));

vi.mock('../src/services/specialFoldersService.js', () => ({
  rebuildEventPhotoFolders: async (id: string) => {
    if (state.failOn.has(`photos:${id}`)) return { ok: false, message: `photos boom ${id}` };
    state.rebuilt.push(`photos:${id}`);
    return {
      ok: true,
      message: '',
      data: { targetFilesScanned: 1200, foldersTouched: 3, shortcutsCreated: 0, shortcutsExisting: 1200, warnings: [] },
    };
  },
  countEventMedia: async (_id: string) => ({ photos: 339, videos: 5, media: 344 }),
  // 'videos-albums' batches call it with photos:true; the full batch's videos /
  // albums steps call it with one kind each.
  rebuildEventFoldersResumable: async (
    id: string,
    opts: { photos: boolean; kinds: string[]; cursor?: unknown; deadlineMs: number },
  ) => {
    state.resumableCalls.push({ id, ...state.clone(opts) });
    const label = opts.photos ? id : `${opts.kinds.join('+')}:${id}`;
    if (opts.photos) state.onRebuild?.();
    if (state.failOn.has(label)) throw new Error(opts.photos ? `boom ${id}` : `${opts.kinds[0]} boom ${id}`);
    const agg = (n: number) => ({
      ok: true,
      scopesProcessed: 2,
      foldersTouched: 2,
      shortcutsCreated: n,
      shortcutsExisting: 0,
      filesScanned: n,
      warnings: [],
    });
    const scripted = state.resumableScript.shift();
    if (scripted) return { ...scripted, agg: agg(1) };
    state.rebuilt.push(label);
    return { completed: true, cursor: {}, progressed: true, agg: agg(opts.kinds[0] === 'videos' ? 5 : 9) };
  },
  migrateEventPhotoShortcutsToFiles: async (id: string) => {
    state.rebuilt.push(id);
    return { ok: true, message: '' };
  },
}));

vi.mock('../src/services/publicFolderIndexService.js', () => ({
  rebuildPublicFolderIndex: async () => {
    state.publicRefreshed++;
    return 0;
  },
}));

vi.mock('../src/lib/firestore.js', () => {
  const snap = (id: string) => {
    const data = state.docs.get(id);
    return {
      exists: data !== undefined,
      id,
      data: () => (data ? state.clone(data) : undefined),
      get: (field: string) => (data ? state.clone(data)[field] : undefined),
    };
  };
  const ref = (id: string) => ({
    id,
    set: async (d: Record<string, unknown>) => {
      state.docs.set(id, state.clone(d));
    },
    update: async (patch: Record<string, unknown>) => {
      state.docs.set(id, state.applyUpdate(state.docs.get(id) ?? {}, patch));
    },
    get: async () => snap(id),
  });
  const runningAsc = () =>
    [...state.docs.entries()]
      .filter(([, d]) => d.status === 'running')
      .sort((a, b) => String(a[1].createdAt).localeCompare(String(b[1].createdAt)));
  const allDesc = () =>
    [...state.docs.entries()].sort((a, b) => String(b[1].createdAt).localeCompare(String(a[1].createdAt)));
  const wrap = (entry?: [string, Record<string, unknown>]) => ({
    docs: entry ? [{ id: entry[0], data: () => state.clone(entry[1]) }] : [],
  });
  const collection = () => ({
    doc: (id?: string) => ref(id ?? `b${++state.seq}`),
    where: () => ({
      orderBy: () => ({ limit: () => ({ get: async () => wrap(runningAsc()[0]) }) }),
    }),
    orderBy: () => ({ limit: () => ({ get: async () => wrap(allDesc()[0]) }) }),
  });
  const db = {
    collection: () => collection(),
    runTransaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        get: async (r: { id: string }) => snap(r.id),
        update: (r: { id: string }, patch: Record<string, unknown>) => {
          state.docs.set(r.id, state.applyUpdate(state.docs.get(r.id) ?? {}, patch));
        },
      }),
  };
  return { firestore: () => db };
});

const q = await import('../src/services/folderRebuildQueue.js');

describe('folderRebuildQueue', () => {
  beforeEach(() => {
    state.docs.clear();
    state.seq = 0;
    state.rebuilt.length = 0;
    state.failOn.clear();
    state.publicRefreshed = 0;
    state.onRebuild = null;
    state.seenAttempts.length = 0;
    state.resumableCalls.length = 0;
    state.resumableScript.length = 0;
  });

  it('drains an all-events batch to done and refreshes the public index once', async () => {
    const { id, total } = await q.enqueueRebuild('videos-albums', ['e1', 'e2', 'e3'], {
      createdBy: 'admin@x',
      refreshPublic: true,
    });
    expect(total).toBe(3);

    const summary = await q.drainRebuildQueue(60_000);
    expect(summary.drained).toBe(true);
    expect(summary.processed).toBe(3);
    expect(summary.failed).toBe(0);
    expect(summary.finished).toBe(true);
    expect(summary.remaining).toBe(0);

    const batch = await q.getBatch(id);
    expect(batch?.status).toBe('done');
    expect([...(batch?.done ?? [])].sort()).toEqual(['e1', 'e2', 'e3']);
    expect(state.rebuilt.sort()).toEqual(['e1', 'e2', 'e3']);
    expect(state.publicRefreshed).toBe(1);
  });

  it('records per-event failures but still finishes the batch', async () => {
    state.failOn.add('e2');
    const { id } = await q.enqueueRebuild('videos-albums', ['e1', 'e2', 'e3'], { createdBy: 'admin@x' });

    const summary = await q.drainRebuildQueue(60_000);
    expect(summary.finished).toBe(true);
    expect(summary.failed).toBe(1);

    const batch = await q.getBatch(id);
    expect(batch?.status).toBe('done');
    expect(batch?.done.sort()).toEqual(['e1', 'e3']);
    expect(batch?.failed).toEqual([{ eventId: 'e2', error: 'boom e2' }]);
  });

  it('reclaims an abandoned in-flight event (lease expired) instead of stranding the batch', async () => {
    // Simulate a batch whose only event was claimed by a drain that then died:
    // it sits in `inProgress` with a stale timestamp, nothing in pending, and
    // nothing recorded — the bug that used to strand the bar at "0 done, 0 failed".
    const stale = new Date(Date.now() - q.LEASE_MS - 60_000).toISOString();
    state.docs.set('b1', {
      kind: 'videos-albums',
      status: 'running',
      total: 1,
      pending: [],
      inProgress: [{ eventId: 'e1', startedAt: stale }],
      done: [],
      failed: [],
      refreshPublic: true,
      createdBy: 'admin@x',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: stale,
    });

    const summary = await q.drainRebuildQueue(60_000);
    expect(summary.drained).toBe(true);
    expect(summary.processed).toBe(1);
    expect(summary.finished).toBe(true);
    expect(summary.remaining).toBe(0);

    const batch = await q.getBatch('b1');
    expect(batch?.status).toBe('done');
    expect(batch?.done).toEqual(['e1']);
    expect(batch?.inProgress ?? []).toEqual([]);
    expect(state.rebuilt).toEqual(['e1']);
  });

  it('outlasts the request timeout: never reclaims an event a live drain may still be rebuilding', async () => {
    // 2026-11-29: the lease was 2 min, a big event's rebuild runs 10-30 min,
    // and every 2-min tick started another copy of the same event's rebuild.
    expect(q.LEASE_MS).toBeGreaterThan(1_800_000);
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    state.docs.set('b1', {
      kind: 'videos-albums',
      status: 'running',
      total: 2,
      pending: [],
      inProgress: [{ eventId: 'e1', startedAt: tenMinAgo, attempts: 1 }],
      done: ['e0'],
      failed: [],
      refreshPublic: true,
      createdBy: 'admin@x',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: tenMinAgo,
    });

    const summary = await q.drainRebuildQueue(60_000);
    expect(summary.processed).toBe(0);
    expect(summary.finished).toBe(false);
    expect(state.rebuilt).toEqual([]);
    expect((await q.getBatch('b1'))?.inProgress).toEqual([{ eventId: 'e1', startedAt: tenMinAgo, attempts: 1 }]);
  });

  it('counts reclaims and fails an event that keeps dying instead of reclaiming it forever', async () => {
    const stale = new Date(Date.now() - q.LEASE_MS - 60_000).toISOString();
    state.docs.set('b1', {
      kind: 'videos-albums',
      status: 'running',
      total: 3,
      pending: ['e3'],
      inProgress: [
        { eventId: 'e1', startedAt: stale, attempts: q.MAX_ATTEMPTS },
        { eventId: 'e2', startedAt: stale, attempts: 1 },
      ],
      done: [],
      failed: [],
      refreshPublic: false,
      createdBy: 'admin@x',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: stale,
    });

    const summary = await q.drainRebuildQueue(60_000);
    expect(summary.finished).toBe(true);
    // e1 is out of attempts: recorded failed, never rebuilt again. e2 is
    // reclaimed (its 2nd attempt) and e3 claimed fresh.
    expect(state.rebuilt).toEqual(['e2', 'e3']);
    const batch = await q.getBatch('b1');
    expect(batch?.status).toBe('done');
    expect(batch?.done).toEqual(['e2', 'e3']);
    expect(batch?.failed.map((f) => f.eventId)).toEqual(['e1']);
    expect(batch?.failed[0]?.error).toContain(`abandoned after ${q.MAX_ATTEMPTS} attempts`);
  });

  it('stamps the attempt number on every claim (legacy entries count as one)', async () => {
    const stale = new Date(Date.now() - q.LEASE_MS - 60_000).toISOString();
    state.docs.set('b1', {
      kind: 'videos-albums',
      status: 'running',
      total: 1,
      pending: [],
      inProgress: [{ eventId: 'e1', startedAt: stale }],
      done: [],
      failed: [],
      refreshPublic: false,
      createdBy: 'admin@x',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: stale,
    });
    state.onRebuild = () => {
      const inFlight = state.docs.get('b1')?.inProgress as Array<{ attempts?: number }>;
      state.seenAttempts.push(inFlight[0]?.attempts ?? -1);
    };
    await q.drainRebuildQueue(60_000);
    expect(state.seenAttempts).toEqual([2]);
  });

  it('is a no-op when nothing is queued', async () => {
    const summary = await q.drainRebuildQueue(60_000);
    expect(summary).toEqual({ drained: false, processed: 0, failed: 0, remaining: 0, finished: false });
  });

  it('drains a single-event full batch through its 5 steps with counts', async () => {
    const { id, total } = await q.enqueueFullRebuild('e1', { createdBy: 'admin@x' });
    expect(total).toBe(1);

    const summary = await q.drainRebuildQueue(60_000);
    expect(summary.drained).toBe(true);
    expect(summary.processed).toBe(5);
    expect(summary.failed).toBe(0);
    expect(summary.finished).toBe(true);
    expect(summary.remaining).toBe(0);

    const batch = await q.getBatch(id);
    expect(batch?.kind).toBe('full');
    expect(batch?.status).toBe('done');
    const steps = batch?.steps ?? [];
    expect(steps.map((s) => s.key)).toEqual(['count', 'photos', 'videos', 'albums', 'public']);
    expect(steps.every((s) => s.status === 'done')).toBe(true);
    // The count step surfaces the media totals first.
    const count = steps.find((s) => s.key === 'count');
    expect(count?.total).toBe(344);
    expect(count?.note).toContain('339 photo');
    // It seeds the videos denominator (5) before the videos step overwrites it
    // with its own scope-based count once it runs.
    expect(steps.find((s) => s.key === 'photos')?.total).toBe(1200);
    expect(steps.find((s) => s.key === 'videos')?.done).toBe(2);
    expect(state.rebuilt).toEqual(['photos:e1', 'videos:e1', 'albums:e1']);
    // The public step runs the index refresh exactly once.
    expect(state.publicRefreshed).toBe(1);
  });

  it('leaves a fresh running step alone and fails one that has used up its attempts', async () => {
    const { id } = await q.enqueueFullRebuild('e1', { createdBy: 'admin@x' });
    const doc = state.docs.get(id)!;
    const stale = new Date(Date.now() - q.LEASE_MS - 60_000).toISOString();
    const fresh = new Date(Date.now() - 10 * 60_000).toISOString();
    doc.steps = (doc.steps as Array<Record<string, unknown>>).map((s) =>
      s.key === 'count'
        ? { ...s, status: 'done' }
        : s.key === 'photos'
          ? { ...s, status: 'running', startedAt: stale, attempts: q.MAX_ATTEMPTS }
          : s.key === 'videos'
            ? { ...s, status: 'running', startedAt: fresh, attempts: 1 }
            : s,
    );

    await q.drainRebuildQueue(60_000);
    const steps = (await q.getBatch(id))?.steps ?? [];
    expect(steps.find((s) => s.key === 'photos')?.status).toBe('failed');
    expect(steps.find((s) => s.key === 'photos')?.error).toContain('abandoned');
    // The videos step is still within its lease: nobody started a second copy.
    expect(steps.find((s) => s.key === 'videos')?.status).toBe('running');
    expect(state.rebuilt).not.toContain('videos:e1');
    expect(state.rebuilt).not.toContain('photos:e1');
    expect(state.rebuilt).toContain('albums:e1');
  });

  it('marks a failed step but still finishes the full batch', async () => {
    state.failOn.add('albums:e1');
    const { id } = await q.enqueueFullRebuild('e1', { createdBy: 'admin@x' });

    const summary = await q.drainRebuildQueue(60_000);
    expect(summary.finished).toBe(true);
    expect(summary.failed).toBe(1);

    const batch = await q.getBatch(id);
    expect(batch?.status).toBe('done');
    const steps = batch?.steps ?? [];
    const albums = steps.find((s) => s.key === 'albums');
    expect(albums?.status).toBe('failed');
    expect(albums?.error).toContain('albums boom e1');
    // Photos / videos / public still completed despite the album failure.
    expect(steps.find((s) => s.key === 'public')?.status).toBe('done');
  });

  // ── Resumable work: hand back before the request timeout, resume next drain ──
  // 2026-11-30: the NYC Marathon's Videos+Albums needed more than one 1800s
  // request; nothing was saved between attempts, so all three restarted from the
  // top, died at 1800s, and the batch abandoned the event.

  const cursorAt = { photosDone: true, next: { clubName: 'Misty_Mountain', tag: '', kind: 'albums' } };

  it('gives each event a work deadline well inside the request timeout', async () => {
    expect(q.WORK_BUDGET_MS).toBeLessThan(1_800_000 - 5 * 60_000);
    await q.enqueueRebuild('videos-albums', ['e1'], { createdBy: 'admin@x' });
    const before = Date.now();
    await q.drainRebuildQueue(60_000, 1234);
    const call = state.resumableCalls[0]!;
    expect(call.photos).toBe(true);
    expect(call.kinds).toEqual(['videos', 'albums']);
    expect(call.deadlineMs).toBeGreaterThanOrEqual(before + 1234);
    expect(call.deadlineMs).toBeLessThanOrEqual(Date.now() + 1234);
  });

  it('hands an unfinished event back to the front of the queue and resumes it from its cursor', async () => {
    state.resumableScript.push({ completed: false, cursor: cursorAt, progressed: true });
    const { id } = await q.enqueueRebuild('videos-albums', ['e1', 'e2'], { createdBy: 'admin@x' });

    const tick1 = await q.drainRebuildQueue(60_000);
    expect(tick1.finished).toBe(false);
    expect(tick1.failed).toBe(0);
    let batch = await q.getBatch(id);
    // Back at the FRONT (ahead of e2), not in flight, not failed, place saved.
    expect(batch?.pending).toEqual(['e1', 'e2']);
    expect(batch?.inProgress).toEqual([]);
    expect(batch?.failed).toEqual([]);
    expect(batch?.resume?.e1).toEqual({ cursor: cursorAt, stalls: 0, yields: 1 });
    // The drain stopped after the hand-back instead of claiming e2 too.
    expect(state.resumableCalls.map((c) => c.id)).toEqual(['e1']);

    const tick2 = await q.drainRebuildQueue(60_000);
    expect(tick2.finished).toBe(true);
    expect(state.resumableCalls[1]).toMatchObject({ id: 'e1', cursor: cursorAt });
    expect(state.resumableCalls[2]?.cursor).toBeUndefined(); // e2 starts fresh
    batch = await q.getBatch(id);
    expect(batch?.done).toEqual(['e1', 'e2']);
    expect(batch?.resume).toEqual({});
  });

  it('a hand-back is not an attempt: a new claim starts again at attempt 1', async () => {
    state.resumableScript.push({ completed: false, cursor: cursorAt, progressed: true });
    await q.enqueueRebuild('videos-albums', ['e1'], { createdBy: 'admin@x' });
    await q.drainRebuildQueue(60_000);
    state.onRebuild = () => {
      const inFlight = state.docs.get('b1')?.inProgress as Array<{ attempts?: number }>;
      state.seenAttempts.push(inFlight[0]?.attempts ?? -1);
    };
    await q.drainRebuildQueue(60_000);
    expect(state.seenAttempts).toEqual([1]);
  });

  it('fails an event that keeps handing back without progress, and progress resets the count', async () => {
    const stuck = { completed: false as const, cursor: cursorAt, progressed: false };
    // Two stalls, one productive hand-back (resets), then MAX_ATTEMPTS stalls.
    state.resumableScript.push(stuck, stuck, { ...stuck, progressed: true });
    for (let i = 0; i < q.MAX_ATTEMPTS; i++) state.resumableScript.push(stuck);
    const { id } = await q.enqueueRebuild('videos-albums', ['e1'], { createdBy: 'admin@x' });

    for (let i = 0; i < 2 + 1 + q.MAX_ATTEMPTS - 1; i++) {
      await q.drainRebuildQueue(60_000);
      expect((await q.getBatch(id))?.failed).toEqual([]);
    }
    const last = await q.drainRebuildQueue(60_000);
    expect(last.finished).toBe(true);
    const batch = await q.getBatch(id);
    expect(batch?.failed.map((f) => f.eventId)).toEqual(['e1']);
    expect(batch?.failed[0]?.error).toContain(`no progress in ${q.MAX_ATTEMPTS} drains`);
    expect(batch?.failed[0]?.error).toContain('Misty_Mountain/(no tag) albums');
    expect(batch?.resume).toEqual({});
  });

  it('keeps the saved place when a drain dies mid-resume (lease reclaim)', async () => {
    const stale = new Date(Date.now() - q.LEASE_MS - 60_000).toISOString();
    state.docs.set('b1', {
      kind: 'videos-albums',
      status: 'running',
      total: 1,
      pending: [],
      inProgress: [{ eventId: 'e1', startedAt: stale, attempts: 1 }],
      done: [],
      failed: [],
      resume: { e1: { cursor: cursorAt, stalls: 0, yields: 2 } },
      refreshPublic: false,
      createdBy: 'admin@x',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: stale,
    });
    await q.drainRebuildQueue(60_000);
    expect(state.resumableCalls[0]?.cursor).toEqual(cursorAt);
    expect((await q.getBatch('b1'))?.done).toEqual(['e1']);
  });

  it('resumes a handed-back full-batch step from its cursor', async () => {
    const stepCursor = { next: { clubName: 'Misty_Mountain', tag: 'mile5', kind: 'albums' } };
    const { id } = await q.enqueueFullRebuild('e1', { createdBy: 'admin@x' });
    // Mark count/photos/videos done so the albums step is the next to run.
    const doc = state.docs.get(id)!;
    doc.steps = (doc.steps as Array<Record<string, unknown>>).map((s) =>
      ['count', 'photos', 'videos'].includes(s.key as string) ? { ...s, status: 'done' } : s,
    );
    state.resumableScript.push({ completed: false, cursor: stepCursor, progressed: true });

    const tick1 = await q.drainRebuildQueue(60_000);
    expect(tick1.finished).toBe(false);
    let steps = (await q.getBatch(id))?.steps ?? [];
    const albums = steps.find((s) => s.key === 'albums');
    expect(albums?.status).toBe('pending');
    expect(albums?.cursor).toEqual(stepCursor);
    expect(albums?.note).toContain('resuming at Misty_Mountain/mile5 albums');
    expect(steps.find((s) => s.key === 'public')?.status).toBe('pending');

    const tick2 = await q.drainRebuildQueue(60_000);
    expect(tick2.finished).toBe(true);
    expect(state.resumableCalls[1]).toMatchObject({ kinds: ['albums'], cursor: stepCursor, photos: false });
    steps = (await q.getBatch(id))?.steps ?? [];
    expect(steps.every((s) => s.status === 'done')).toBe(true);
    expect(state.publicRefreshed).toBe(1);
  });
});
