import { describe, it, expect, vi } from 'vitest';
import {
  driveDownloadUrl,
  drivePreviewUrl,
  driveThumbnailUrl,
  driveViewUrl,
  formatDuration,
  formatSize,
  startDownloads,
} from './driveVideo.js';

describe('Drive video URLs', () => {
  it('go straight to Google Drive, never through the api', () => {
    for (const url of [drivePreviewUrl('abc'), driveViewUrl('abc'), driveDownloadUrl('abc'), driveThumbnailUrl('abc')]) {
      expect(url).toMatch(/^https:\/\/drive(\.usercontent)?\.google\.com\//);
      expect(url).not.toMatch(/\/api\//);
    }
    expect(drivePreviewUrl('abc')).toBe('https://drive.google.com/file/d/abc/preview');
  });

  it('skips the large-file virus-scan page on download', () => {
    expect(driveDownloadUrl('abc')).toContain('confirm=t');
    expect(driveDownloadUrl('abc')).toContain('id=abc');
  });

  it('encodes the id', () => {
    expect(drivePreviewUrl('a/b?c')).toBe('https://drive.google.com/file/d/a%2Fb%3Fc/preview');
  });
});

describe('formatDuration', () => {
  it.each([
    [undefined, ''],
    [0, ''],
    [5_000, '0:05'],
    [65_000, '1:05'],
    [3_723_000, '1:02:03'],
  ])('%s → %s', (ms, out) => expect(formatDuration(ms)).toBe(out));
});

describe('formatSize', () => {
  it.each([
    [0, ''],
    [500, '500 B'],
    [1536, '1.5 KB'],
    [12.4 * 1024 * 1024, '12.4 MB'],
    [250 * 1024 * 1024, '250 MB'],
    [1.25 * 1024 ** 3, '1.3 GB'],
  ])('%s → %s', (b, out) => expect(formatSize(b)).toBe(out));
});

describe('startDownloads', () => {
  it('clicks one Drive download link per id, spaced out', async () => {
    const clicked: string[] = [];
    const spy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.href);
    });
    const waits: number[] = [];
    await startDownloads(['v1', 'v2', 'v3'], { gapMs: 500, sleep: async (ms) => void waits.push(ms) });
    expect(clicked).toEqual([driveDownloadUrl('v1'), driveDownloadUrl('v2'), driveDownloadUrl('v3')]);
    expect(waits).toEqual([500, 500]);
    expect(document.querySelectorAll('a').length).toBe(0); // cleaned up
    spy.mockRestore();
  });
});
