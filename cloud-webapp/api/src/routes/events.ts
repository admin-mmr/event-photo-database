import { Router } from 'express';
import {
  EventSummarySchema,
  TriggerIndexRequestSchema,
  type ListEventsResponse,
  type GetEventResponse,
  type TriggerIndexResponse,
} from '@cloud-webapp/shared';

import { firestore } from '../lib/firestore.js';
import { env } from '../lib/config.js';
import { logger } from '../lib/logger.js';
import { requireAuth } from '../middleware/auth.js';
import { attachRole, requireAnyAdmin } from '../middleware/rbac.js';
import { allowCronOrAdmin } from '../middleware/cronAuth.js';
import { triggerIndexJob } from '../services/indexerJob.js';
import { triggerIndexJobUnlessInFlight } from '../services/indexTrigger.js';
import { isIndexInFlight } from '../lib/indexState.js';
import { computeDriveSig, runIndexScan } from '../services/indexScanService.js';

export const eventsRouter = Router();

// The Drive-walk interval lives with the scan in indexScanService (D12); kept
// exported here for existing importers.
export { DRIVE_WALK_INTERVAL_MS } from '../services/indexScanService.js';

/**
 * GET /api/events — list events visible to a signed-in user (M1 minimal:
 * all events; per-event visibility rules land with the gallery in M3).
 */
eventsRouter.get('/events', requireAuth, async (_req, res, next) => {
  try {
    const snap = await firestore().collection('events').get();
    const events = snap.docs.map((d) =>
      // Strip unknown gas-app-era fields; tolerate partial docs.
      EventSummarySchema.parse({ id: d.id, ...d.data() }),
    );
    const body: ListEventsResponse = { ok: true, events };
    res.json(body);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/events/:id — a single event's summary. Cheap (one Firestore doc
 * read, no photo signing) so the gallery can render the event title
 * immediately rather than waiting for the photo list to load.
 */
eventsRouter.get('/events/:id', requireAuth, async (req, res, next) => {
  try {
    const eventId = String(req.params.id);
    const doc = await firestore().collection('events').doc(eventId).get();
    if (!doc.exists) {
      res.status(404).json({ ok: false, error: 'not_found', message: `Unknown event '${eventId}'` });
      return;
    }
    const event = EventSummarySchema.parse({ id: eventId, ...doc.data() });
    const body: GetEventResponse = { ok: true, event };
    res.json(body);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/managed-albums — the world-readable "Managed Albums" index sheet
 * (PUBLIC_FOLDER_INDEX_SHEET_ID) as a clickable URL, so the gallery and the
 * admin page can link people to the full Photo/Video/Album folder listing
 * (every row a raw Drive folder link). Returns `url: null` when the public
 * index is unconfigured so callers can simply hide the link. requireAuth keeps
 * it on the same footing as the other gallery reads. Declared before
 * `/events/:id` would never match it, but kept here for proximity to the other
 * managed-folder reads.
 */
eventsRouter.get('/managed-albums', requireAuth, (_req, res) => {
  const id = env.PUBLIC_FOLDER_INDEX_SHEET_ID;
  const url = id ? `https://docs.google.com/spreadsheets/d/${id}/` : null;
  res.json({ ok: true, url });
});

/**
 * GET /api/events/:id/album-folders — public-facing list of the event's managed
 * Album folders (Drive links) so the gallery can offer "Open album in Drive".
 * Reads the `specialFolders` Firestore cache (mirrors the Special_Folders sheet,
 * written on every rebuild) — no Sheets quota on this user-facing path. The
 * folders are shared anyone-with-link, so exposing the URL is safe. One equality
 * filter (eventId) uses an automatic index; scope is filtered in memory.
 */
eventsRouter.get('/events/:id/album-folders', requireAuth, async (req, res, next) => {
  try {
    const eventId = String(req.params.id);
    const snap = await firestore().collection('specialFolders').where('eventId', '==', eventId).get();
    const folders = snap.docs
      .map((d) => d.data() as Record<string, unknown>)
      .filter((r) => r.scope === 'albums' && typeof r.folderUrl === 'string' && r.folderUrl)
      .map((r) => ({
        clubName: String(r.clubName ?? ''),
        tag: String(r.tag ?? ''),
        folderUrl: String(r.folderUrl),
        fileCount: typeof r.fileCount === 'number' ? r.fileCount : 0,
      }))
      .sort((a, b) => a.clubName.localeCompare(b.clubName) || a.tag.localeCompare(b.tag));
    res.json({ ok: true, folders });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/events/:id/duplicates — admin audit of de-duplicated photos
 * (B6 / FR-2c). Reports how many byte-identical duplicates the indexer collapsed
 * and which canonical photos absorbed them, so an admin can verify dedup is
 * working without digging into the GCS manifest.
 */
eventsRouter.get('/events/:id/duplicates', requireAuth, attachRole, requireAnyAdmin, async (req, res, next) => {
  try {
    const eventId = String(req.params.id);
    const snap = await firestore().collection('photos').where('eventId', '==', eventId).get();

    let duplicatesRemoved = 0;
    const byPhoto: Array<{ photoId: string; name: string; duplicateCount: number }> = [];
    for (const d of snap.docs) {
      const n = Number(d.data().duplicateCount ?? 0);
      if (n > 0) {
        duplicatesRemoved += n;
        byPhoto.push({ photoId: d.id, name: String(d.data().name ?? ''), duplicateCount: n });
      }
    }
    byPhoto.sort((a, b) => b.duplicateCount - a.duplicateCount);

    res.json({
      ok: true,
      eventId,
      uniquePhotos: snap.size,
      duplicatesRemoved,
      byPhoto,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/events/:id/index — trigger the indexer Job (M1.4).
 * Body: { force?: boolean }. Responds 202 with the execution name; progress
 * lands in the event doc's `indexState` (written by the job itself).
 *
 * Authorized by `allowCronOrAdmin`: a Firebase admin (the web "Index event"
 * button) OR a machine caller with the `X-Sync-Token` secret. The machine
 * path is what lets the gas-app fire this automatically at the end of an
 * upload batch (no-touch indexing) — see AUTOMATED_INDEXING_IMPLEMENTATION.md.
 */
eventsRouter.post('/events/:id/index', allowCronOrAdmin, async (req, res, next) => {
  try {
    const eventId = String(req.params.id);
    const { force } = TriggerIndexRequestSchema.parse(req.body ?? {});

    const doc = await firestore().collection('events').doc(eventId).get();
    if (!doc.exists) {
      res.status(404).json({ ok: false, error: 'not_found', message: `Unknown event '${eventId}'` });
      return;
    }
    if (!doc.data()?.driveFolderId) {
      res.status(409).json({
        ok: false,
        error: 'no_drive_folder',
        message: `Event '${eventId}' has no driveFolderId — set it before indexing`,
      });
      return;
    }
    if (isIndexInFlight(doc.data()?.indexState) && !force) {
      res.status(409).json({
        ok: false,
        error: 'already_running',
        message: 'An index run is already in progress for this event',
      });
      return;
    }

    // Capture the Drive fingerprint we're about to index so the scan can skip
    // this event next tick if nothing changed. Best-effort: a Drive read
    // failure must not block an explicitly requested index.
    let driveSig = '';
    try {
      driveSig = await computeDriveSig(String(doc.data()?.driveFolderId));
    } catch (err) {
      logger.warn({ err, eventId }, 'index trigger: drive fingerprint failed (non-fatal)');
    }

    // `force` is the admin override (and FORCE_REINDEX): it starts a run
    // regardless. Otherwise the check above is only a cheap early-out — the
    // Drive fingerprint takes seconds, and the state can change under it — so
    // the start itself goes through the transactional claim.
    let execution: string;
    if (force) {
      ({ execution } = await triggerIndexJob(eventId, { force }));
      await firestore()
        .collection('events')
        .doc(eventId)
        .set({ indexState: { status: 'queued', updatedAt: new Date().toISOString() } }, { merge: true });
    } else {
      const out = await triggerIndexJobUnlessInFlight(eventId);
      if (!out.triggered) {
        res.status(409).json({
          ok: false,
          error: 'already_running',
          message: 'An index run is already in progress for this event',
        });
        return;
      }
      execution = out.execution;
    }
    if (driveSig) {
      await firestore().collection('events').doc(eventId).set({ lastIndexSig: driveSig }, { merge: true });
    }

    logger.info({ eventId, execution, admin: req.user?.email ?? 'machine' }, 'index job triggered');
    const body: TriggerIndexResponse = { ok: true, eventId, execution };
    res.status(202).json(body);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/admin/index-scan — safety-net automation (dev plan §7.1 "scheduled
 * Drive change scan"). Cloud Scheduler hits this every 10 minutes; it starts
 * the indexer for an event that isn't already running when either the app owes
 * it a run (`indexPendingAt`: an upload/delete trigger found a run in flight —
 * picked up on the next tick) or Drive changed. Drive is walked at most once
 * per DRIVE_WALK_INTERVAL_MS per event, which catches files added or removed
 * in Drive by hand within the hour. A run started for `indexPendingAt` leaves
 * the stored fingerprint behind, so the next walk may start one more run that
 * finds nothing new — idempotent (md5 + modelVersion diff), and at most hourly.
 *
 * Query/body params (all optional):
 *   activeWithinDays — only scan events whose `date` is within this many days
 *                      (default 21; events with no date are always included).
 *   limit            — cap the number of events triggered per scan (default 25).
 *
 * Authorized by `allowCronOrAdmin` (machine token or Firebase admin).
 */
eventsRouter.post('/admin/index-scan', allowCronOrAdmin, async (req, res, next) => {
  try {
    const out = await runIndexScan({
      activeWithinDays: Number(req.query.activeWithinDays ?? req.body?.activeWithinDays ?? 21),
      limit: Number(req.query.limit ?? req.body?.limit ?? 25),
      by: req.user?.email ?? 'cron',
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    next(err);
  }
});
