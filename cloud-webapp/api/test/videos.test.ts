import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import type { Request, Response, NextFunction } from 'express';

import { fakeStore } from './helpers/fakeDb.js';

vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: (req: Request, res: Response, next: NextFunction) => {
    const raw = req.headers['x-test-user'];
    if (!raw) {
      res.status(401).json({ ok: false, error: 'unauthorized', message: 'Missing bearer token' });
      return;
    }
    req.user = JSON.parse(String(raw));
    next();
  },
}));

const store = fakeStore();
vi.mock('../src/lib/firestore.js', () => ({ firestore: () => store }));

const { buildServer } = await import('../src/server.js');

const USER = JSON.stringify({ uid: 'u1', email: 'member@mmrunners.org', emailVerified: true });

describe('GET /api/events/:id/videos', () => {
  const app = buildServer();

  beforeEach(() => {
    store.data.get('events')?.clear();
    store.data.get('event_videos')?.clear();
    store.seed('events', { ev1: { name: 'NYC Marathon', driveFolderId: 'f1' } });
  });

  it('requires auth', async () => {
    const res = await request(app).get('/api/events/ev1/videos');
    expect(res.status).toBe(401);
  });

  it('404s an unknown event', async () => {
    const res = await request(app).get('/api/events/nope/videos').set('x-test-user', USER);
    expect(res.status).toBe(404);
  });

  it('returns an empty list (updatedAt null) before the indexer has listed videos', async () => {
    const res = await request(app).get('/api/events/ev1/videos').set('x-test-user', USER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      eventId: 'ev1',
      eventName: 'NYC Marathon',
      videos: [],
      total: 0,
      truncated: false,
      updatedAt: null,
    });
  });

  it("returns the indexer's list, dropping malformed rows", async () => {
    store.seed('event_videos', {
      ev1: {
        eventId: 'ev1',
        videos: [
          { id: 'v1', name: 'finish.mp4', mimeType: 'video/mp4', clubName: 'MMR', tag: '10K', size: 2048, addedAt: '2026-11-01T10:00:00Z', durationMs: 61000 },
          { name: 'no-id.mp4' },
          'garbage',
          { id: 'v2', name: 'start.mov' },
        ],
        total: 3,
        truncated: false,
        updatedAt: '2026-11-02T00:00:00Z',
      },
    });
    const res = await request(app).get('/api/events/ev1/videos').set('x-test-user', USER);
    expect(res.status).toBe(200);
    expect(res.body.videos.map((v: { id: string }) => v.id)).toEqual(['v1', 'v2']);
    expect(res.body.videos[0]).toMatchObject({ clubName: 'MMR', tag: '10K', durationMs: 61000 });
    expect(res.body.videos[1]).toMatchObject({ clubName: '', tag: '', size: 0, addedAt: '' });
    expect(res.body.total).toBe(3);
    expect(res.body.updatedAt).toBe('2026-11-02T00:00:00Z');
  });

  it('never returns a URL that would route bytes through the api', async () => {
    store.seed('event_videos', { ev1: { videos: [{ id: 'v1', name: 'a.mp4' }] } });
    const res = await request(app).get('/api/events/ev1/videos').set('x-test-user', USER);
    expect(JSON.stringify(res.body)).not.toMatch(/\/api\//);
  });
});
