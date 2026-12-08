/**
 * driveVideo.ts — Google Drive URLs for an event's video files.
 *
 * Videos are played and downloaded straight from Google Drive by file id, so
 * no video byte ever crosses Cloud Run, the Firebase Hosting `/api/**`
 * rewrite, or GCS egress (CLAUDE.md: never serve media bytes through the api).
 * They work for a guest once the file is shared "anyone with the link", which
 * the managed Videos-folder rebuild grants on every video it links.
 */

import type { EventVideo, GalleryFolder } from '@cloud-webapp/shared';

const enc = (id: string): string => encodeURIComponent(id);

/** Drive's embeddable player (an <iframe> src). */
export function drivePreviewUrl(id: string): string {
  return `https://drive.google.com/file/d/${enc(id)}/preview`;
}

/** The file's page in Google Drive (play / download / add to My Drive). */
export function driveViewUrl(id: string): string {
  return `https://drive.google.com/file/d/${enc(id)}/view`;
}

/**
 * A direct download. `confirm=t` skips the "can't scan this file for viruses"
 * interstitial Drive shows for files over ~100 MB — most race videos — which
 * would otherwise swallow a download started from a hidden link.
 */
export function driveDownloadUrl(id: string): string {
  return `https://drive.usercontent.google.com/download?id=${enc(id)}&export=download&confirm=t`;
}

/** A poster frame Drive renders for the video; may 404 until Drive processes it. */
export function driveThumbnailUrl(id: string, width = 480): string {
  return `https://drive.google.com/thumbnail?id=${enc(id)}&sz=w${width}`;
}

/** "1:05", "12:03", "1:02:03". Empty for an unknown duration. */
export function formatDuration(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** "850 KB", "12.4 MB", "1.2 GB". Empty for an unknown size. */
export function formatSize(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/**
 * Start each download by clicking a temporary link, spaced out so the browser
 * does not drop them. Drive answers with `Content-Disposition: attachment`, so
 * the page stays put. Browsers may ask once to "allow multiple downloads"; the
 * page also lists every selected file's own link for when they don't.
 */
export async function startDownloads(
  ids: readonly string[],
  opts: { gapMs?: number; doc?: Document; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const doc = opts.doc ?? document;
  const gap = opts.gapMs ?? 800;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; i < ids.length; i++) {
    if (i > 0) await sleep(gap);
    const a = doc.createElement('a');
    a.href = driveDownloadUrl(ids[i]!);
    a.rel = 'noopener';
    a.style.display = 'none';
    doc.body.appendChild(a);
    a.click();
    a.remove();
  }
}

/** Per-(club, tag) counts, in the shape the gallery's FolderFilter takes. */
export function videoFolders(videos: readonly EventVideo[]): GalleryFolder[] {
  const counts = new Map<string, GalleryFolder>();
  for (const v of videos) {
    if (!v.clubName) continue;
    const key = `${v.clubName}\u0000${v.tag}`;
    const f = counts.get(key) ?? { clubName: v.clubName, tag: v.tag, count: 0 };
    f.count++;
    counts.set(key, f);
  }
  return [...counts.values()];
}
