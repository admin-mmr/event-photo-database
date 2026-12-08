/**
 * indexScanService.ts — the index-scan tick: find events whose photos changed
 * and start an indexer run for each (cron: findme-index-scan, ~every 10 min).
 *
 * Moved out of routes/events.ts unchanged so the GCP route and the Azure job
 * entrypoint (`jobs/`, AZURE_MIGRATION_DEV_PLAN.md D12) run the same code.
 */

import { env } from '../lib/config.js';
import { firestore } from '../lib/firestore.js';
import { isIndexInFlight } from '../lib/indexState.js';
import { logger } from '../lib/logger.js';
import { listEventImages } from './driveService.js';
import { triggerIndexJobUnlessInFlight } from './indexTrigger.js';
import { tryRebuildPublicFolderIndex } from './publicFolderIndexService.js';
import { rebuildAllSpecialFoldersForEvent } from './specialFoldersService.js';

/**
 * How often index-scan may list an event's whole Drive tree. Changes made by
 * the app itself never wait for this — a trigger that finds a run in flight
 * stamps `indexPendingAt` (indexTrigger.ts) and the next tick acts on it. The
 * walk is only the backstop for files added or removed in Drive by hand.
 */
export const DRIVE_WALK_INTERVAL_MS = 60 * 60 * 1000;

/**
 * A cheap fingerprint of an event's Drive image set: total image count plus the
 * latest `modifiedTime` across all images (listEventImages recurses, so nested
 * upload buckets are covered). The value changes whenever a photo is added,
 * removed, or modified — exactly the cases that warrant a re-index. The scan
 * compares this against the `lastIndexSig` we persisted on the previous trigger
 * to skip events whose Drive content hasn't changed since they were last
 * indexed, avoiding a redundant Cloud Run execution per scan tick.
 */
export async function computeDriveSig(folderId: string): Promise<string> {
  const images = await listEventImages(folderId);
  let maxModified = '';
  for (const img of images) {
    if (img.modifiedTime && img.modifiedTime > maxModified) maxModified = img.modifiedTime;
  }
  return `${images.length}:${maxModified}`;
}

export interface IndexScanOptions {
  /** Skip events dated more than this many days ago (default 21). */
  activeWithinDays: number;
  /** Start at most this many runs per tick (default 25). */
  limit: number;
  /** Who asked, for the log line: an admin's email or 'cron'. */
  by: string;
}

export interface IndexScanResult {
  scanned: number;
  triggered: string[];
  skipped: { eventId: string; reason: string }[];
  foldersRebuilt: number;
}

export async function runIndexScan({ activeWithinDays, limit, by }: IndexScanOptions): Promise<IndexScanResult> {
  const cutoffMs = Number.isFinite(activeWithinDays)
    ? Date.now() - activeWithinDays * 24 * 60 * 60 * 1000
    : 0;

  const snap = await firestore().collection('events').get();
  const triggered: string[] = [];
  const skipped: { eventId: string; reason: string }[] = [];

  for (const doc of snap.docs) {
    if (triggered.length >= limit) break;
    const data = doc.data();
    const eventId = doc.id;

    if (!data?.driveFolderId) {
      skipped.push({ eventId, reason: 'no_drive_folder' });
      continue;
    }
    if (isIndexInFlight(data?.indexState)) {
      skipped.push({ eventId, reason: 'already_running' });
      continue;
    }
    // Bound cost: skip events whose date is older than the active window.
    const dateStr = typeof data?.date === 'string' ? data.date : '';
    if (cutoffMs && dateStr) {
      const t = Date.parse(dateStr);
      if (Number.isFinite(t) && t < cutoffMs) {
        skipped.push({ eventId, reason: 'outside_active_window' });
        continue;
      }
    }

    // A run the app owes (a trigger found one in flight) starts without
    // looking at Drive. Otherwise Drive is walked at most once per
    // DRIVE_WALK_INTERVAL_MS per event — it is the slow part (a whole-tree
    // listing; ~80s on a 27k-photo event) and usually finds nothing. A run
    // that did not reach 'done' is always re-checked, so failed/never-run
    // events still get picked up.
    const pending = Boolean(data?.indexPendingAt);
    const lastRunDone = data?.indexState?.status === 'done';
    const checkedMs = Date.parse(typeof data?.lastDriveCheckAt === 'string' ? data.lastDriveCheckAt : '');
    const walkDue =
      !lastRunDone || !Number.isFinite(checkedMs) || Date.now() - checkedMs >= DRIVE_WALK_INTERVAL_MS;
    if (!pending && !walkDue) {
      skipped.push({ eventId, reason: 'checked_recently' });
      continue;
    }

    // Skip events whose Drive content is unchanged since the last completed
    // index. A Drive read failure falls through to triggering, to be safe.
    let driveSig = '';
    if (walkDue) {
      try {
        driveSig = await computeDriveSig(String(data.driveFolderId));
      } catch (err) {
        logger.warn({ err, eventId }, 'index-scan: drive fingerprint failed; triggering to be safe');
      }
    }
    const lastSig = typeof data?.lastIndexSig === 'string' ? data.lastIndexSig : '';
    if (!pending && driveSig && lastSig && driveSig === lastSig && lastRunDone) {
      await firestore()
        .collection('events')
        .doc(eventId)
        .set({ lastDriveCheckAt: new Date().toISOString() }, { merge: true });
      skipped.push({ eventId, reason: 'unchanged' });
      continue;
    }

    try {
      // Claimed, not just started: the in-flight check above read a snapshot
      // taken when the scan began, and the Drive fingerprints in between can
      // take a minute on a big event. On 2026-11-02 an upload worker claimed
      // and started a run 8s before this loop reached the marathon event, and
      // a second 8-vCPU execution was stacked on it.
      const out = await triggerIndexJobUnlessInFlight(eventId);
      if (!out.triggered) {
        skipped.push({ eventId, reason: 'already_running' });
        continue;
      }
      const { execution } = out;
      if (driveSig) {
        await firestore()
          .collection('events')
          .doc(eventId)
          .set({ lastIndexSig: driveSig, lastDriveCheckAt: new Date().toISOString() }, { merge: true });
      }
      triggered.push(eventId);
      logger.info({ eventId, execution }, 'index-scan triggered event');
    } catch (err) {
      logger.warn({ err, eventId }, 'index-scan trigger failed (non-fatal)');
      skipped.push({ eventId, reason: 'trigger_failed' });
    }
  }

  // Managed folders (gas-app migration): rebuild Photos_NNN / Videos / Album
  // for the events whose Drive content changed this scan, then refresh the
  // public folder index once. Best-effort — never fails the scan. Walks Drive,
  // so it is gated behind MANAGED_FOLDERS_ENABLED and scoped to changed events;
  // all Drive calls are paced by driveRateLimit so the burst stays under quota.
  let foldersRebuilt = 0;
  if (env.MANAGED_FOLDERS_ENABLED === 'true' && triggered.length > 0) {
    for (const eventId of triggered) {
      try {
        await rebuildAllSpecialFoldersForEvent(eventId);
        foldersRebuilt++;
      } catch (err) {
        logger.warn({ err, eventId }, 'index-scan: special-folders rebuild failed (non-fatal)');
      }
    }
    await tryRebuildPublicFolderIndex();
  }

  logger.info(
    { triggered: triggered.length, scanned: snap.size, foldersRebuilt, by },
    'index-scan complete',
  );
  return { scanned: snap.size, triggered, skipped, foldersRebuilt };
}
