/**
 * videos.ts — an event's video files, for the gallery's Videos page.
 *
 * Videos get no face recognition and no derivatives. The list comes from ONE
 * Firestore doc, `event_videos/<eventId>`, that the indexer rewrites on every
 * run from the Drive walk it is already doing (indexer/job.py `event_videos`).
 * The api never walks Drive here: a big event's tree takes minutes to list.
 *
 * Playback and download go straight to Google Drive by file id (the web page
 * builds the URLs), so no video byte is streamed through this service — see
 * CLAUDE.md "Never serve photo bytes through the Firebase Hosting rewrite".
 * A video plays for a guest only once its Drive file is shared "anyone with the
 * link", which the managed Videos-folder rebuild does for every video it links.
 */

import { Router } from 'express';
import { EventVideoSchema, type EventVideo, type ListVideosResponse } from '@cloud-webapp/shared';

import { firestore } from '../lib/firestore.js';
import { logger } from '../lib/logger.js';
import { requireAuth } from '../middleware/auth.js';

export const videosRouter = Router();

/** Written by the indexer; see indexer/job.py EVENT_VIDEOS_COLLECTION. */
export const EVENT_VIDEOS_COLLECTION = 'event_videos';

/** Keep the rows that parse; one malformed entry must not blank the page. */
export function parseVideos(raw: unknown): EventVideo[] {
  if (!Array.isArray(raw)) return [];
  const out: EventVideo[] = [];
  for (const row of raw) {
    const parsed = EventVideoSchema.safeParse(row);
    if (parsed.success && parsed.data.id) out.push(parsed.data);
  }
  return out;
}

videosRouter.get('/events/:id/videos', requireAuth, async (req, res, next) => {
  try {
    const eventId = String(req.params.id);
    const [eventDoc, videosDoc] = await Promise.all([
      firestore().collection('events').doc(eventId).get(),
      firestore().collection(EVENT_VIDEOS_COLLECTION).doc(eventId).get(),
    ]);
    if (!eventDoc.exists) {
      res.status(404).json({ ok: false, error: 'not_found', message: `Unknown event '${eventId}'` });
      return;
    }
    const event = (eventDoc.data() ?? {}) as Record<string, unknown>;
    const data = (videosDoc.exists ? videosDoc.data() : undefined) as Record<string, unknown> | undefined;
    const videos = parseVideos(data?.videos);
    if (data && Array.isArray(data.videos) && videos.length < data.videos.length) {
      logger.warn({ eventId, dropped: data.videos.length - videos.length }, 'event_videos: malformed rows dropped');
    }
    const total = typeof data?.total === 'number' ? Math.max(data.total, videos.length) : videos.length;
    const body: ListVideosResponse = {
      ok: true,
      eventId,
      eventName: typeof event.name === 'string' ? event.name : '',
      videos,
      total,
      truncated: data?.truncated === true,
      updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : null,
    };
    res.json(body);
  } catch (err) {
    next(err);
  }
});
