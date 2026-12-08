/**
 * <EventVideos /> — the Videos page. What matters: it lists the indexer's
 * videos, plays one in Drive's own player, and every play/download link goes
 * to Google Drive (never through /api), including a multi-select download.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('../lib/firebase.js', () => ({ idToken: async () => 'fake-token' }));

const { EventVideos } = await import('./EventVideos.js');
const { videoFolders } = await import('../lib/driveVideo.js');

const VIDEOS = {
  ok: true,
  eventId: 'ev1',
  eventName: '2026 NYC Marathon',
  videos: [
    { id: 'v1', name: 'finish.mp4', mimeType: 'video/mp4', clubName: 'MMR', tag: '10K', size: 12_000_000, addedAt: '', durationMs: 65_000 },
    { id: 'v2', name: 'start.mov', mimeType: 'video/quicktime', clubName: 'Harriers', tag: 'ALL', size: 0, addedAt: '' },
  ],
  total: 2,
  truncated: false,
  updatedAt: '2026-11-02T00:00:00Z',
};

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

function renderAt(path: string, body: unknown = VIDEOS): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => json(body));
  vi.stubGlobal('fetch', fetchMock);
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/events/:eventId/videos" element={<EventVideos />} />
      </Routes>
    </MemoryRouter>,
  );
  return fetchMock;
}

describe('<EventVideos />', () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.restoreAllMocks());

  it('lists the videos with duration and a direct Drive download link', async () => {
    const fetchMock = renderAt('/events/ev1/videos');
    expect(await screen.findByText('finish.mp4')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/api/events/ev1/videos', expect.anything());
    expect(screen.getByText('start.mov')).toBeTruthy();
    expect(screen.getByText('1:05')).toBeTruthy();
    const downloads = screen.getAllByRole('link', { name: /Download/ }) as HTMLAnchorElement[];
    expect(downloads).toHaveLength(2);
    for (const a of downloads) expect(a.href).toMatch(/^https:\/\/drive\.usercontent\.google\.com\/download\?id=v[12]/);
  });

  it("plays a video in Google Drive's player", async () => {
    renderAt('/events/ev1/videos');
    fireEvent.click(await screen.findByRole('button', { name: 'Play finish.mp4' }));
    const frame = screen.getByTitle('Video player: finish.mp4') as HTMLIFrameElement;
    expect(frame.src).toBe('https://drive.google.com/file/d/v1/preview');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByTitle('Video player: finish.mp4')).toBeNull();
  });

  it('downloads the selected videos straight from Drive', async () => {
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.href);
    });
    renderAt('/events/ev1/videos');
    fireEvent.click(await screen.findByRole('button', { name: 'Select videos' }));
    fireEvent.click(screen.getByRole('button', { name: 'finish.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: '⬇ Download 1' }));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(clicked[0]).toContain('drive.usercontent.google.com/download?id=v1');
    expect(clicked.some((u) => u.includes('/api/'))).toBe(false);
  });

  it('filters by club from the URL', async () => {
    renderAt('/events/ev1/videos?club=MMR');
    expect(await screen.findByText('finish.mp4')).toBeTruthy();
    expect(screen.queryByText('start.mov')).toBeNull();
  });

  it('says videos are coming when the event has not been listed yet', async () => {
    renderAt('/events/ev1/videos', { ...VIDEOS, videos: [], total: 0, updatedAt: null });
    expect(await screen.findByText(/after the event is next indexed/)).toBeTruthy();
  });
});

describe('videoFolders', () => {
  it('counts per (club, tag) and skips root-level videos', () => {
    expect(
      videoFolders([
        { ...VIDEOS.videos[0]! },
        { ...VIDEOS.videos[0]!, id: 'v3' },
        { ...VIDEOS.videos[1]!, clubName: '' },
      ]),
    ).toEqual([{ clubName: 'MMR', tag: '10K', count: 2 }]);
  });
});
