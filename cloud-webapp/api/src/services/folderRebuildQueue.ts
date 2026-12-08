/**
 * folderRebuildQueue.ts — async, scale-to-zero-safe runner for the "all events"
 * managed-folder rebuilds.
 *
 * Why a queue instead of running inline: the api is fronted by Firebase Hosting
 * (60s rewrite cap), and runs scale-to-zero
 * with CPU only during requests — so a single request can neither run a
 * Drive-heavy "rebuild every event" loop to completion (it 502s at 60s) nor do
 * background work after responding (CPU is throttled once the response is sent).
 *
 * Instead an enqueue request writes a *batch* doc to Firestore and returns 202
 * immediately. A Cloud Scheduler job (`findme-folder-rebuild`) POSTs
 * `/admin/folders/rebuild-drain` every couple of minutes; each drain claims
 * pending events one at a time (transactional, so overlapping drains never
 * double-process), rebuilds them until a soft time budget elapses, and the
 * drain that empties the batch refreshes the public folder index once and marks
 * the batch done. Progress lives in the batch doc so the web UI can poll it.
 *
 * Drive calls inside the rebuilds are already paced by driveRateLimit, so a big
 * batch simply spreads across several drain ticks rather than timing out.
 *
 * ONE event can also be too big for one drain: the Videos/Album work (the
 * 'videos-albums' kind, and a 'full' batch's videos/albums steps) is resumable.
 * After WORK_BUDGET_MS it saves a cursor (which club/tag/kind is next) and hands
 * the event back to the front of the queue; the next drain carries on from there.
 */

import { firestore } from '../lib/firestore.js';
import { logger } from '../lib/logger.js';
import { wakeJob } from '../lib/tasks/wake.js';
import {
  rebuildEventPhotoFolders,
  migrateEventPhotoShortcutsToFiles,
  rebuildEventFoldersResumable,
  countEventMedia,
  type ResumeCursor,
} from './specialFoldersService.js';
import { rebuildPublicFolderIndex } from './publicFolderIndexService.js';

/**
 * What a batch rebuilds.
 *   - The "all events" kinds ('photos' | 'videos-albums' | 'migrate-shortcuts')
 *     map 1:1 to the synchronous service fns and process a LIST OF EVENTS, one
 *     event per claim (see `pending`/`done`/`failed`).
 *   - 'full' is a SINGLE-event full rebuild broken into ordered STEPS
 *     (Photos_NNN → Videos → Albums → public sheet). It used to run inline and
 *     trip the 60s cap (HTTP 502); now it drains step-by-step like the batches
 *     and reports per-step progress in `steps` so the UI can show a progress bar.
 */
export type RebuildKind = 'photos' | 'videos-albums' | 'migrate-shortcuts' | 'full';

/** Kinds processed by the per-event drain loop (everything except 'full'). */
type EventLoopKind = Exclude<RebuildKind, 'full'>;

export type BatchStatus = 'running' | 'done';

/** The ordered steps of a single-event 'full' rebuild. 'count' is a quick
 *  read-only pre-pass that surfaces how many photos/videos the rebuild will
 *  touch and pre-fills the later steps' denominators. */
export type StepKey = 'count' | 'photos' | 'videos' | 'albums' | 'public';
export type StepStatus = 'pending' | 'running' | 'done' | 'failed';

export interface StepProgress {
  key: StepKey;
  status: StepStatus;
  /** Denominator for the step (photos found / scopes to process / index rows). */
  total?: number;
  /** Numerator (Photos_NNN folders built / Videos|Album folders touched). */
  done?: number;
  /** Short human summary shown under the step label. */
  note?: string;
  /** Failure message when status === 'failed'. */
  error?: string;
  /** When the current attempt was claimed — used for stale-lease reclaim. */
  startedAt?: string;
  /** How many times this step has been claimed (first claim = 1). */
  attempts?: number;
  /** Where a resumable step (videos / albums) left off when it handed back. */
  cursor?: ResumeCursor;
  /** Consecutive hand-backs that made no progress (see MAX_ATTEMPTS). */
  stalls?: number;
}

/** A resumable event's saved place between drains (the 'videos-albums' kind). */
export interface ResumeState {
  cursor: ResumeCursor;
  /** Consecutive hand-backs that made no progress (see MAX_ATTEMPTS). */
  stalls: number;
  /** Total hand-backs so far — for the progress log only. */
  yields: number;
}

/** An event claimed by a drain and not yet recorded. `attempts` counts claims
 *  (first = 1); absent on entries written before it existed, read as 1. */
export interface InFlight {
  eventId: string;
  startedAt: string;
  attempts?: number;
}

export interface RebuildBatch {
  id: string;
  kind: RebuildKind;
  status: BatchStatus;
  total: number;
  /** Event IDs not yet claimed. */
  pending: string[];
  /** Events claimed by a drain but not yet finished, with the claim time. A
   *  drain that dies mid-event (killed at the request timeout, or crashed) leaves
   *  its event here; once LEASE_MS expires another drain reclaims it instead of
   *  the event being lost — which used to strand a batch at "0 done, 0 failed". */
  inProgress?: InFlight[];
  /** Event IDs rebuilt successfully. */
  done: string[];
  /** Event IDs that failed, with the error message. */
  failed: Array<{ eventId: string; error: string }>;
  /** Refresh the public folder index once the batch empties. */
  refreshPublic: boolean;
  /** Single event a 'full' batch targets (undefined for the list kinds). */
  eventId?: string;
  /** Ordered step progress for a 'full' batch (undefined for the list kinds). */
  steps?: StepProgress[];
  /** Saved place of each event that handed back unfinished, keyed by eventId.
   *  Such an event goes back to the FRONT of `pending`; the next claim resumes
   *  it from here. Cleared when the event is recorded done or failed. */
  resume?: Record<string, ResumeState>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

const COLLECTION = 'folderRebuildBatches';

/** Soft budget for event processing in one drain call. Kept well under the
 *  60s Cloud Run/Hosting cap so the final public-index refresh + response have
 *  headroom; leftover events roll to the next scheduler tick. */
const DRAIN_BUDGET_MS = 40_000;

/** The api's Cloud Run request timeout (deploy-api.sh / deploy-api.yml assert
 *  1800s). This, not Hosting's 60s, is how long a drain can really live: the
 *  scheduler calls run.app directly, and even a browser drain that Hosting cuts
 *  off at 60s keeps running on Cloud Run until it finishes or hits this. */
const REQUEST_TIMEOUT_MS = 1_800_000;

/** How long a claimed event or step belongs to its drain before another drain
 *  may take it over. It MUST exceed REQUEST_TIMEOUT_MS: only then is the
 *  original drain provably dead when its work is reclaimed.
 *
 *  It used to be 2 min (events) / 90s (steps), written for a 60s request cap.
 *  But one event's rebuild runs 10–30 min on a big event, so every 2-min
 *  scheduler tick "reclaimed" an event that was still being rebuilt and started
 *  another copy of it. On 2026-11-29 that stacked rebuilds of one event on top
 *  of each other (each slowing the rest through the shared Drive pacing gate),
 *  28 drains in 4h died at the 1800s ceiling, and parallel rebuilds of one event
 *  are what race to create duplicate managed folders. The cost of the long
 *  lease: a drain that genuinely crashes holds its event ~35 min before the
 *  next drain picks it up. Rebuilds are idempotent, so the retry just resumes. */
export const LEASE_MS = REQUEST_TIMEOUT_MS + 5 * 60_000;

/** Claims allowed per event/step. A rebuild that never finishes inside the
 *  request timeout would otherwise be reclaimed and killed forever, holding its
 *  batch open; after this many claims it is recorded as failed instead. */
export const MAX_ATTEMPTS = 3;

/** How long one drain works on a resumable event (or step) before saving its
 *  place and handing it back. Well under REQUEST_TIMEOUT_MS so the hand-back
 *  always happens before Cloud Run kills the request: a killed request saves
 *  nothing, which is exactly how the NYC Marathon's Videos+Albums rebuild
 *  failed — three attempts, each restarted from the top and each killed at
 *  1800s. A hand-back is not an attempt (attempts count drains that DIED); only
 *  MAX_ATTEMPTS hand-backs in a row with no progress fail the event. */
export const WORK_BUDGET_MS = 15 * 60_000;

const now = (): string => new Date().toISOString();

function batchRef(id: string) {
  return firestore().collection(COLLECTION).doc(id);
}

/** What became of one event's turn in a drain. */
type EventOutcome =
  | { completed: true }
  | { completed: false; cursor: ResumeCursor; progressed: boolean };

/** Run one event through the rebuild for the given kind. Throws on failure so
 *  the caller can record it against the batch. 'videos-albums' is resumable: it
 *  stops at `deadlineMs` and returns where it got to (see WORK_BUDGET_MS). */
async function rebuildOne(
  kind: EventLoopKind,
  eventId: string,
  cursor: ResumeCursor | undefined,
  deadlineMs: number,
): Promise<EventOutcome> {
  if (kind === 'videos-albums') {
    const r = await rebuildEventFoldersResumable(eventId, {
      photos: true,
      kinds: ['videos', 'albums'],
      ...(cursor ? { cursor } : {}),
      deadlineMs,
    });
    return r.completed ? { completed: true } : { completed: false, cursor: r.cursor, progressed: r.progressed };
  }
  const r =
    kind === 'photos'
      ? await rebuildEventPhotoFolders(eventId)
      : await migrateEventPhotoShortcutsToFiles(eventId);
  if (!r.ok) throw new Error(r.message || `rebuild failed for ${eventId}`);
  return { completed: true };
}

/** A cursor with no `undefined` fields, safe to write to the document store. */
function storableCursor(c: ResumeCursor): ResumeCursor {
  const out: ResumeCursor = {};
  if (c.photosDone) out.photosDone = true;
  if (c.next) out.next = { clubName: c.next.clubName, tag: c.next.tag, kind: c.next.kind };
  return out;
}

const describeCursor = (c: ResumeCursor): string =>
  c.next ? `${c.next.clubName}/${c.next.tag || '(no tag)'} ${c.next.kind}` : c.photosDone ? 'after Photos_NNN' : 'start';

/**
 * Create a batch for `eventIds`. Returns the batch id + total. The work is done
 * later by drain ticks; nothing Drive-heavy runs here.
 */
export async function enqueueRebuild(
  kind: RebuildKind,
  eventIds: string[],
  opts: { createdBy: string; refreshPublic?: boolean },
): Promise<{ id: string; total: number }> {
  const ref = firestore().collection(COLLECTION).doc();
  const ts = now();
  const batch: Omit<RebuildBatch, 'id'> = {
    kind,
    status: 'running',
    total: eventIds.length,
    pending: [...eventIds],
    inProgress: [],
    done: [],
    failed: [],
    refreshPublic: opts.refreshPublic ?? true,
    createdBy: opts.createdBy,
    createdAt: ts,
    updatedAt: ts,
  };
  await ref.set(batch);
  logger.info({ batchId: ref.id, kind, total: eventIds.length, by: opts.createdBy }, 'rebuild batch enqueued');
  // Azure only (no-op on GCP, where the scheduler ticks): start the drain job.
  await wakeJob('folder-rebuild', `batch ${ref.id}`);
  return { id: ref.id, total: eventIds.length };
}

/** The fixed, ordered steps of a single-event full rebuild. */
const FULL_STEP_KEYS: readonly StepKey[] = ['count', 'photos', 'videos', 'albums', 'public'] as const;

/**
 * Create a single-event 'full' rebuild batch (Photos_NNN → Videos → Albums →
 * public sheet). Returns the batch id. Drain ticks run the steps; nothing
 * Drive-heavy runs here. Replaces the old inline `rebuildAllSpecialFoldersForEvent`
 * call that 502'd at the 60s cap.
 */
export async function enqueueFullRebuild(
  eventId: string,
  opts: { createdBy: string },
): Promise<{ id: string; total: number }> {
  const ref = firestore().collection(COLLECTION).doc();
  const ts = now();
  const steps: StepProgress[] = FULL_STEP_KEYS.map((key) => ({ key, status: 'pending' }));
  const batch: Omit<RebuildBatch, 'id'> = {
    kind: 'full',
    status: 'running',
    total: 1,
    pending: [],
    done: [],
    failed: [],
    // Public-index refresh is an explicit step here, not the post-drain hook.
    refreshPublic: false,
    eventId,
    steps,
    createdBy: opts.createdBy,
    createdAt: ts,
    updatedAt: ts,
  };
  await ref.set(batch);
  logger.info({ batchId: ref.id, eventId, by: opts.createdBy }, 'full rebuild batch enqueued');
  await wakeJob('folder-rebuild', `batch ${ref.id}`);
  return { id: ref.id, total: 1 };
}

/** The oldest still-running batch, or null. */
async function oldestRunningBatch(): Promise<RebuildBatch | null> {
  const snap = await firestore()
    .collection(COLLECTION)
    .where('status', '==', 'running')
    .orderBy('createdAt', 'asc')
    .limit(1)
    .get();
  const doc = snap.docs[0];
  return doc ? ({ id: doc.id, ...doc.data() } as RebuildBatch) : null;
}

/** Atomically claim the next event to process and record it as in-flight (with a
 *  claim timestamp) so no other drain picks it up. Prefers an in-flight event
 *  whose lease has expired (a previous drain died mid-event) and re-stamps it;
 *  otherwise pops the next pending event. Returns the claimed event id, or null
 *  if nothing is runnable right now. */
async function claimNext(id: string): Promise<{ eventId: string; cursor?: ResumeCursor } | null> {
  const { claimed, abandoned, cursor } = await firestore().runTransaction(async (tx) => {
    const snap = await tx.get(batchRef(id));
    if (!snap.exists) return { claimed: null, abandoned: [] as InFlight[], cursor: undefined };
    const pending = (snap.get('pending') as string[] | undefined) ?? [];
    const failed = (snap.get('failed') as Array<{ eventId: string; error: string }> | undefined) ?? [];
    let inProgress = (snap.get('inProgress') as InFlight[] | undefined) ?? [];
    const nowTs = now();
    const nowMs = Date.now();
    const isStale = (e: InFlight) => nowMs - Date.parse(e.startedAt) > LEASE_MS;
    // One write per transaction: everything below accumulates into this patch.
    const patch: Record<string, unknown> = { updatedAt: nowTs };

    // 0) An abandoned event that has used up its attempts is recorded as failed
    //    rather than reclaimed — it would only be killed at the ceiling again.
    const abandoned = inProgress.filter((e) => isStale(e) && (e.attempts ?? 1) >= MAX_ATTEMPTS);
    if (abandoned.length > 0) {
      inProgress = inProgress.filter((e) => !abandoned.includes(e));
      patch.inProgress = inProgress;
      patch.failed = [
        ...failed,
        ...abandoned
          .filter((e) => !failed.some((f) => f.eventId === e.eventId))
          .map((e) => ({
            eventId: e.eventId,
            error: `abandoned after ${e.attempts ?? 1} attempts: each drain died before the rebuild finished`,
          })),
      ];
    }

    let claimed: string | null = null;
    const staleIdx = inProgress.findIndex(isStale);
    if (staleIdx !== -1) {
      // 1) Reclaim the first abandoned in-flight event (lease expired), re-stamping it.
      claimed = inProgress[staleIdx]!.eventId;
      patch.inProgress = inProgress.map((e, i) =>
        i === staleIdx ? { eventId: e.eventId, startedAt: nowTs, attempts: (e.attempts ?? 1) + 1 } : e,
      );
    } else if (pending.length > 0) {
      // 2) Otherwise claim the next pending event and move it to in-flight.
      const [next, ...rest] = pending;
      claimed = next!;
      patch.pending = rest;
      patch.inProgress = [...inProgress, { eventId: claimed, startedAt: nowTs, attempts: 1 }];
    }

    if (claimed !== null || abandoned.length > 0) tx.update(batchRef(id), patch);
    const resume = (snap.get('resume') as Record<string, ResumeState> | undefined) ?? {};
    return { claimed, abandoned, cursor: claimed !== null ? resume[claimed]?.cursor : undefined };
  });
  for (const e of abandoned) {
    logger.warn({ batchId: id, eventId: e.eventId, attempts: e.attempts ?? 1 }, 'rebuild event abandoned');
  }
  if (claimed === null) return null;
  return cursor ? { eventId: claimed, cursor } : { eventId: claimed };
}

/**
 * Hand an unfinished event back: drop its in-flight entry, save where it got to
 * and put it at the FRONT of `pending`, so the next drain resumes it before
 * starting anything else. Not an attempt — the drain did not die. But a
 * hand-back that made no progress counts as a stall, and MAX_ATTEMPTS stalls in
 * a row fail the event (a unit that can never get past its own Drive listing
 * inside WORK_BUDGET_MS would otherwise be handed back forever).
 */
async function yieldEvent(id: string, eventId: string, cursor: ResumeCursor, progressed: boolean): Promise<void> {
  const failedNow = await firestore().runTransaction(async (tx) => {
    const snap = await tx.get(batchRef(id));
    if (!snap.exists) return false;
    const pending = (snap.get('pending') as string[] | undefined) ?? [];
    const inProgress = (snap.get('inProgress') as InFlight[] | undefined) ?? [];
    const failed = (snap.get('failed') as Array<{ eventId: string; error: string }> | undefined) ?? [];
    const resume = { ...((snap.get('resume') as Record<string, ResumeState> | undefined) ?? {}) };
    const prev = resume[eventId];
    const stalls = progressed ? 0 : (prev?.stalls ?? 0) + 1;
    const patch: Record<string, unknown> = {
      inProgress: inProgress.filter((e) => e.eventId !== eventId),
      updatedAt: now(),
    };
    if (stalls >= MAX_ATTEMPTS) {
      delete resume[eventId];
      if (!failed.some((f) => f.eventId === eventId)) {
        patch.failed = [
          ...failed,
          { eventId, error: `no progress in ${stalls} drains in a row (stuck at ${describeCursor(cursor)})` },
        ];
      }
    } else {
      resume[eventId] = { cursor: storableCursor(cursor), stalls, yields: (prev?.yields ?? 0) + 1 };
      patch.pending = [eventId, ...pending.filter((e) => e !== eventId)];
    }
    patch.resume = resume;
    tx.update(batchRef(id), patch);
    return stalls >= MAX_ATTEMPTS;
  });
  if (failedNow) logger.warn({ batchId: id, eventId, at: describeCursor(cursor) }, 'rebuild event stalled; failed');
  else logger.info({ batchId: id, eventId, at: describeCursor(cursor), progressed }, 'rebuild event handed back to resume');
}

/** Record a finished event against the batch and drop it from the in-flight
 *  list. Transactional (rather than arrayUnion) because in-flight entries carry
 *  a timestamp, and a reclaim may have produced more than one entry to clear. */
async function recordResult(id: string, eventId: string, error: string | null): Promise<void> {
  await firestore().runTransaction(async (tx) => {
    const snap = await tx.get(batchRef(id));
    if (!snap.exists) return;
    const inProgress = (snap.get('inProgress') as InFlight[] | undefined) ?? [];
    const done = (snap.get('done') as string[] | undefined) ?? [];
    const failed = (snap.get('failed') as Array<{ eventId: string; error: string }> | undefined) ?? [];
    const remainingInFlight = inProgress.filter((e) => e.eventId !== eventId);
    const patch: Record<string, unknown> = { inProgress: remainingInFlight, updatedAt: now() };
    const resume = (snap.get('resume') as Record<string, ResumeState> | undefined) ?? {};
    if (eventId in resume) {
      const rest = { ...resume };
      delete rest[eventId];
      patch.resume = rest;
    }
    if (error) {
      if (!failed.some((f) => f.eventId === eventId)) patch.failed = [...failed, { eventId, error }];
    } else if (!done.includes(eventId)) {
      patch.done = [...done, eventId];
    }
    tx.update(batchRef(id), patch);
  });
}

/** Flip a fully-processed batch to `done` exactly once. Returns true only for
 *  the caller that performed the transition (so just it refreshes the public
 *  index). */
async function finalizeIfComplete(id: string): Promise<{ justFinished: boolean; refreshPublic: boolean }> {
  return firestore().runTransaction(async (tx) => {
    const snap = await tx.get(batchRef(id));
    if (!snap.exists) return { justFinished: false, refreshPublic: false };
    const b = snap.data() as Omit<RebuildBatch, 'id'>;
    const processed = (b.done?.length ?? 0) + (b.failed?.length ?? 0);
    const empty = (b.pending?.length ?? 0) === 0 && (b.inProgress?.length ?? 0) === 0;
    if (b.status === 'running' && empty && processed >= b.total) {
      tx.update(batchRef(id), { status: 'done', finishedAt: now(), updatedAt: now() });
      return { justFinished: true, refreshPublic: b.refreshPublic ?? false };
    }
    return { justFinished: false, refreshPublic: false };
  });
}

// ─── 'full' single-event step drain ──────────────────────────────────────────

/** Claim the next runnable step (the first 'pending', or a 'running' one whose
 *  lease has expired) and mark it 'running'. Returns its key, or null if every
 *  step is terminal / freshly running. Transactional so overlapping drains never
 *  run the same step at once. */
async function claimNextStep(id: string): Promise<{ key: StepKey; cursor?: ResumeCursor } | null> {
  return firestore().runTransaction(async (tx) => {
    const snap = await tx.get(batchRef(id));
    if (!snap.exists) return null;
    const nowMs = Date.now();
    const isStale = (s: StepProgress) =>
      s.status === 'running' && s.startedAt != null && nowMs - Date.parse(s.startedAt) > LEASE_MS;
    // A stale step that has used up its attempts fails instead of being re-run
    // (see MAX_ATTEMPTS); it is folded into the same single write as the claim.
    let changed = false;
    const steps = ((snap.get('steps') as StepProgress[] | undefined) ?? []).map((s) => {
      if (!isStale(s) || (s.attempts ?? 1) < MAX_ATTEMPTS) return s;
      changed = true;
      return {
        ...s,
        status: 'failed' as StepStatus,
        error: `abandoned after ${s.attempts ?? 1} attempts: each drain died before the step finished`,
      };
    });
    const idx = steps.findIndex((s) => s.status === 'pending' || isStale(s));
    if (idx !== -1) {
      changed = true;
      const s = steps[idx]!;
      const attempts = s.status === 'pending' ? 1 : (s.attempts ?? 1) + 1;
      steps[idx] = { ...s, status: 'running', startedAt: now(), attempts };
    }
    if (changed) tx.update(batchRef(id), { steps, updatedAt: now() });
    if (idx === -1) return null;
    const { key, cursor } = steps[idx]!;
    return cursor ? { key, cursor } : { key };
  });
}

/** Hand a resumable step back as 'pending' with its saved place (the step-kind
 *  twin of yieldEvent: not an attempt, and MAX_ATTEMPTS no-progress hand-backs
 *  in a row fail it). */
async function yieldStep(
  id: string,
  key: StepKey,
  cursor: ResumeCursor,
  progressed: boolean,
  note: string,
): Promise<void> {
  await firestore().runTransaction(async (tx) => {
    const snap = await tx.get(batchRef(id));
    if (!snap.exists) return;
    const steps = ((snap.get('steps') as StepProgress[] | undefined) ?? []).map((s): StepProgress => {
      if (s.key !== key) return s;
      const stalls = progressed ? 0 : (s.stalls ?? 0) + 1;
      if (stalls >= MAX_ATTEMPTS) {
        return {
          ...s,
          status: 'failed',
          stalls,
          error: `no progress in ${stalls} drains in a row (stuck at ${describeCursor(cursor)})`,
        };
      }
      return { ...s, status: 'pending', cursor: storableCursor(cursor), stalls, note };
    });
    tx.update(batchRef(id), { steps, updatedAt: now() });
  });
  logger.info({ batchId: id, step: key, at: describeCursor(cursor), progressed }, 'rebuild step handed back to resume');
}

/** A step field patch. Values may be `undefined` (the runStep counts are
 *  optional); patchStep drops those so Firestore never sees an undefined. */
interface StepPatch {
  status?: StepStatus;
  total?: number | undefined;
  done?: number | undefined;
  note?: string | undefined;
  error?: string | undefined;
}

/** Merge a patch into one step (skipping `undefined` so Firestore never sees it). */
async function patchStep(id: string, key: StepKey, patch: StepPatch): Promise<void> {
  await firestore().runTransaction(async (tx) => {
    const snap = await tx.get(batchRef(id));
    if (!snap.exists) return;
    const steps = (snap.get('steps') as StepProgress[] | undefined) ?? [];
    const updated = steps.map((s) => {
      if (s.key !== key) return s;
      const merged: Record<string, unknown> = { ...s };
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) merged[k] = v;
      return merged as unknown as StepProgress;
    });
    tx.update(batchRef(id), { steps: updated, updatedAt: now() });
  });
}

type StepOutcome = {
  total?: number;
  done?: number;
  note?: string;
  /** Totals to pre-fill on OTHER steps (the count step seeds the denominators). */
  siblingTotals?: Partial<Record<StepKey, number>>;
  /** Set when a resumable step ran out of time: hand it back, don't finish it. */
  unfinished?: { cursor: ResumeCursor; progressed: boolean };
};

/** Run one step's Drive work. Throws only on a fundamental failure (missing
 *  Sheet / event); per-scope hiccups are folded into the note as warnings. */
async function runStep(
  eventId: string,
  key: StepKey,
  cursor: ResumeCursor | undefined,
  deadlineMs: number,
): Promise<StepOutcome> {
  if (key === 'count') {
    const c = await countEventMedia(eventId);
    return {
      total: c.media,
      done: c.media,
      note: `${c.photos} photo(s), ${c.videos} video(s)`,
      siblingTotals: { photos: c.photos, videos: c.videos, albums: c.media },
    };
  }
  if (key === 'photos') {
    const r = await rebuildEventPhotoFolders(eventId);
    if (!r.ok) throw new Error(r.message || 'photo rebuild failed');
    const d = r.data;
    return { total: d?.targetFilesScanned ?? 0, done: d?.foldersTouched ?? 0, note: r.message };
  }
  if (key === 'videos' || key === 'albums') {
    const res = await rebuildEventFoldersResumable(eventId, {
      photos: false,
      kinds: [key],
      ...(cursor ? { cursor } : {}),
      deadlineMs,
    });
    const r = res.agg;
    const warn = r.warnings.length ? `, ${r.warnings.length} warning(s)` : '';
    const note = `${r.shortcutsCreated} new, ${r.shortcutsExisting} existing${warn}`;
    if (!res.completed) {
      return {
        note: `${note}; resuming at ${describeCursor(res.cursor)}`,
        unfinished: { cursor: res.cursor, progressed: res.progressed },
      };
    }
    return { total: r.scopesProcessed, done: r.foldersTouched, note };
  }
  // key === 'public'
  const rows = await rebuildPublicFolderIndex();
  return { total: rows, done: rows, note: `${rows} row(s)` };
}

/** Flip a 'full' batch to done once every step is terminal (done/failed). */
async function finalizeFullIfComplete(id: string): Promise<boolean> {
  return firestore().runTransaction(async (tx) => {
    const snap = await tx.get(batchRef(id));
    if (!snap.exists) return false;
    const b = snap.data() as Omit<RebuildBatch, 'id'>;
    const steps = b.steps ?? [];
    const allTerminal = steps.length > 0 && steps.every((s) => s.status === 'done' || s.status === 'failed');
    if (b.status === 'running' && allTerminal) {
      tx.update(batchRef(id), { status: 'done', finishedAt: now(), updatedAt: now() });
      return true;
    }
    return false;
  });
}

/** Drain a single-event 'full' batch step-by-step within the budget. Each step
 *  is bounded Drive work that fits the 60s cap, so the request never 502s. */
async function drainFullBatch(batch: RebuildBatch, budgetMs: number, workBudgetMs: number): Promise<DrainSummary> {
  const eventId = batch.eventId ?? '';
  const start = Date.now();
  let processed = 0;
  let failed = 0;

  while (Date.now() - start < budgetMs) {
    const claim = await claimNextStep(batch.id);
    if (!claim) break;
    const { key } = claim;
    try {
      const out = await runStep(eventId, key, claim.cursor, Date.now() + workBudgetMs);
      if (out.unfinished) {
        await yieldStep(batch.id, key, out.unfinished.cursor, out.unfinished.progressed, out.note ?? '');
        processed++;
        break;
      }
      await patchStep(batch.id, key, { status: 'done', total: out.total, done: out.done, note: out.note });
      // Seed the later steps' denominators from the count pre-pass.
      if (out.siblingTotals) {
        for (const [sibling, total] of Object.entries(out.siblingTotals)) {
          await patchStep(batch.id, sibling as StepKey, { total });
        }
      }
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ err, batchId: batch.id, eventId, step: key }, 'full rebuild step failed');
      await patchStep(batch.id, key, { status: 'failed', error: msg });
    }
    processed++;
  }

  const justFinished = await finalizeFullIfComplete(batch.id);
  const after = await batchRef(batch.id).get();
  const steps = (after.get('steps') as StepProgress[] | undefined) ?? [];
  const remaining = steps.filter((s) => s.status === 'pending' || s.status === 'running').length;
  logger.info({ batchId: batch.id, eventId, processed, failed, remaining, finished: justFinished }, 'full rebuild drain tick');
  return { drained: true, batchId: batch.id, processed, failed, remaining, finished: justFinished };
}

export interface DrainSummary {
  drained: boolean;
  batchId?: string;
  processed: number;
  failed: number;
  remaining: number;
  finished: boolean;
}

/**
 * Process the oldest running batch for up to DRAIN_BUDGET_MS, then return. Cheap
 * no-op (one indexed query) when nothing is queued, so a frequent scheduler tick
 * costs almost nothing while idle.
 */
export async function drainRebuildQueue(
  budgetMs = DRAIN_BUDGET_MS,
  workBudgetMs = WORK_BUDGET_MS,
): Promise<DrainSummary> {
  const batch = await oldestRunningBatch();
  if (!batch) return { drained: false, processed: 0, failed: 0, remaining: 0, finished: false };

  // Single-event 'full' rebuilds drain by ordered step, not by event.
  if (batch.kind === 'full') return drainFullBatch(batch, budgetMs, workBudgetMs);

  const start = Date.now();
  let processed = 0;
  let failed = 0;

  while (Date.now() - start < budgetMs) {
    const claim = await claimNext(batch.id);
    if (!claim) break;
    const { eventId } = claim;
    try {
      const out = await rebuildOne(batch.kind, eventId, claim.cursor, Date.now() + workBudgetMs);
      if (!out.completed) {
        // Out of time, not failed: save the place and let the next drain resume.
        // This request has spent its long budget, so stop claiming.
        await yieldEvent(batch.id, eventId, out.cursor, out.progressed);
        processed++;
        break;
      }
      await recordResult(batch.id, eventId, null);
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ err, batchId: batch.id, eventId, kind: batch.kind }, 'rebuild batch event failed');
      await recordResult(batch.id, eventId, msg);
    }
    processed++;
  }

  const { justFinished, refreshPublic } = await finalizeIfComplete(batch.id);
  if (justFinished && refreshPublic) {
    try {
      await rebuildPublicFolderIndex();
    } catch (err) {
      logger.warn({ err, batchId: batch.id }, 'rebuild batch: public index refresh failed (non-fatal)');
    }
  }

  const after = await batchRef(batch.id).get();
  const remaining =
    ((after.get('pending') as string[] | undefined) ?? []).length +
    ((after.get('inProgress') as unknown[] | undefined) ?? []).length;
  logger.info(
    { batchId: batch.id, kind: batch.kind, processed, failed, remaining, finished: justFinished },
    'rebuild drain tick',
  );
  return { drained: true, batchId: batch.id, processed, failed, remaining, finished: justFinished };
}

/** Read one batch (for UI polling). */
export async function getBatch(id: string): Promise<RebuildBatch | null> {
  const doc = await batchRef(id).get();
  return doc.exists ? ({ id: doc.id, ...doc.data() } as RebuildBatch) : null;
}

/** Most recently created batch, or null (for a UI with no batch id in hand). */
export async function latestBatch(): Promise<RebuildBatch | null> {
  const snap = await firestore().collection(COLLECTION).orderBy('createdAt', 'desc').limit(1).get();
  const doc = snap.docs[0];
  return doc ? ({ id: doc.id, ...doc.data() } as RebuildBatch) : null;
}
