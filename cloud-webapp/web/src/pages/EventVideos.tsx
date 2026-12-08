/**
 * EventVideos.tsx — an event's video files: watch, pick, download.
 *
 * No face recognition and no derivatives: the list is what the indexer saw in
 * Drive (`GET /api/events/:id/videos`), and every play / download link goes
 * straight to Google Drive by file id (lib/driveVideo.ts), so no video byte
 * passes through the api.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import type { EventVideo, ListVideosResponse } from '@cloud-webapp/shared';

import { apiGet } from '../lib/api.js';
import { eventLabel } from '../lib/eventLabel.js';
import { useSelection } from '../lib/selection.js';
import { useStrings } from '../lib/i18n.js';
import {
  driveDownloadUrl,
  drivePreviewUrl,
  driveThumbnailUrl,
  driveViewUrl,
  formatDuration,
  formatSize,
  startDownloads,
  videoFolders,
} from '../lib/driveVideo.js';
import { FolderFilter } from '../components/FolderFilter.js';

const STR = {
  en: {
    back: '← Back to photos',
    breadcrumbAria: 'Breadcrumb',
    videos: 'Videos',
    loading: 'Loading videos…',
    couldNotLoad: 'Could not load videos',
    none: 'No videos in this event yet.',
    notListedYet:
      'Videos appear here after the event is next indexed. Check back a little later.',
    noneInFilter: 'No videos in this folder.',
    countLine: (n: number) => `${n} video${n === 1 ? '' : 's'}`,
    truncated: (shown: number, total: number) =>
      `Showing the first ${shown} of ${total} videos — open the event's Drive folder for the rest.`,
    select: 'Select videos',
    done: 'Done',
    selectAll: 'Select all',
    selectNone: 'Clear',
    selectedCount: (n: number) => `${n} selected`,
    downloadSelected: (n: number) => `⬇ Download ${n}`,
    downloadStarted: (n: number) =>
      n === 1
        ? 'Download started from Google Drive.'
        : `Started ${n} downloads from Google Drive. If your browser asks, allow multiple downloads — or use the links below.`,
    selectedLinks: 'Download links for your selection',
    play: (name: string) => `Play ${name}`,
    download: '⬇ Download',
    openInDrive: 'Open in Google Drive ↗',
    close: 'Close',
    playerTitle: (name: string) => `Video player: ${name}`,
    playerNote:
      'Playing from Google Drive. If it says you need access, the video has not been shared yet — please try again later.',
  },
  zh: {
    back: '← 返回照片',
    breadcrumbAria: '导航',
    videos: '视频',
    loading: '正在加载视频…',
    couldNotLoad: '无法加载视频',
    none: '此活动暂无视频。',
    notListedYet: '视频将在活动下次索引后显示，请稍后再来查看。',
    noneInFilter: '此文件夹中没有视频。',
    countLine: (n: number) => `${n} 个视频`,
    truncated: (shown: number, total: number) =>
      `仅显示前 ${shown} 个（共 ${total} 个）视频，其余请在活动的 Drive 文件夹中查看。`,
    select: '选择视频',
    done: '完成',
    selectAll: '全选',
    selectNone: '清除',
    selectedCount: (n: number) => `已选 ${n} 个`,
    downloadSelected: (n: number) => `⬇ 下载 ${n} 个`,
    downloadStarted: (n: number) =>
      n === 1
        ? '已开始从 Google Drive 下载。'
        : `已开始从 Google Drive 下载 ${n} 个视频。如浏览器询问，请允许多个下载，或使用下方链接。`,
    selectedLinks: '所选视频的下载链接',
    play: (name: string) => `播放 ${name}`,
    download: '⬇ 下载',
    openInDrive: '在 Google Drive 中打开 ↗',
    close: '关闭',
    playerTitle: (name: string) => `视频播放器：${name}`,
    playerNote: '正在从 Google Drive 播放。如提示需要访问权限，说明该视频尚未共享，请稍后再试。',
  },
};

function VideoThumb({ video }: { video: EventVideo }): JSX.Element {
  const [failed, setFailed] = useState(false);
  // Drive has no poster for an unshared or still-processing video: keep the
  // dark frame and let the play button speak for it.
  return failed ? (
    <span className="video-thumb-fallback" aria-hidden="true" />
  ) : (
    <img
      src={driveThumbnailUrl(video.id)}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

export function EventVideos(): JSX.Element {
  const t = useStrings(STR);
  const { eventId = '' } = useParams<{ eventId: string }>();
  const [params, setParams] = useSearchParams();
  const club = params.get('club') ?? '';
  const tag = params.get('tag') ?? '';

  const [data, setData] = useState<ListVideosResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState<EventVideo | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    apiGet<ListVideosResponse>(`/api/events/${encodeURIComponent(eventId)}/videos`)
      .then((r) => !cancelled && setData(r))
      .catch((err: unknown) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, [eventId]);

  const all = useMemo(() => data?.videos ?? [], [data]);
  const folders = useMemo(() => videoFolders(all), [all]);
  const list = useMemo(
    () => all.filter((v) => (!club || v.clubName === club) && (!tag || v.tag === tag)),
    [all, club, tag],
  );
  const ids = useMemo(() => list.map((v) => v.id), [list]);
  const sel = useSelection(ids);
  const selected = list.filter((v) => sel.isSelected(v.id));

  // Esc closes the player.
  useEffect(() => {
    if (!playing) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setPlaying(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playing]);

  function setFolderFilter(nextClub: string, nextTag: string): void {
    const next = new URLSearchParams(params);
    if (nextClub) next.set('club', nextClub);
    else next.delete('club');
    if (nextTag) next.set('tag', nextTag);
    else next.delete('tag');
    setParams(next, { replace: true });
    sel.selectNone();
  }

  async function downloadSelected(): Promise<void> {
    const pick = selected.map((v) => v.id);
    if (pick.length === 0) return;
    setStatus(t.downloadStarted(pick.length));
    await startDownloads(pick);
  }

  const title = eventLabel({ name: data?.eventName, id: eventId, hasPhotos: true });
  const galleryHref = `/events/${encodeURIComponent(eventId)}${params.toString() ? `?${params}` : ''}`;

  return (
    <div>
      <nav className="breadcrumb" aria-label={t.breadcrumbAria}>
        <Link to={galleryHref}>{t.back}</Link>
      </nav>

      <div className="gallery-header">
        <h2>
          {title} · {t.videos}
        </h2>
        <div className="gallery-actions">
          {folders.length > 0 && (
            <FolderFilter folders={folders} club={club} tag={tag} onChange={setFolderFilter} />
          )}
          <button
            className={`btn btn-sm ${selectMode ? 'btn-primary' : 'btn-light'}`}
            onClick={() => {
              setSelectMode((m) => !m);
              sel.selectNone();
              setStatus(null);
            }}
            disabled={list.length === 0}
          >
            {selectMode ? t.done : t.select}
          </button>
        </div>
      </div>

      {error && (
        <p className="error-text">
          {t.couldNotLoad}: {error}
        </p>
      )}
      {!data && !error && <p className="status-text">{t.loading}</p>}
      {data && all.length === 0 && (
        <p className="status-text">{data.updatedAt ? t.none : t.notListedYet}</p>
      )}
      {data && all.length > 0 && (
        <p className="video-count">{list.length === 0 ? t.noneInFilter : t.countLine(list.length)}</p>
      )}
      {data?.truncated && <p className="status-text">{t.truncated(all.length, data.total)}</p>}

      {selectMode && (
        <div className="video-select-bar" role="toolbar">
          <span>{t.selectedCount(sel.count)}</span>
          <button className="btn btn-light btn-sm" onClick={sel.selectAll}>
            {t.selectAll}
          </button>
          <button className="btn btn-light btn-sm" onClick={sel.selectNone} disabled={sel.count === 0}>
            {t.selectNone}
          </button>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => void downloadSelected()}
            disabled={sel.count === 0}
          >
            {t.downloadSelected(sel.count)}
          </button>
        </div>
      )}

      {status && (
        <p className="status-text" role="status" aria-live="polite">
          {status}
        </p>
      )}

      {selectMode && status && selected.length > 1 && (
        <details className="video-links" open>
          <summary>{t.selectedLinks}</summary>
          <ul>
            {selected.map((v) => (
              <li key={v.id}>
                <a href={driveDownloadUrl(v.id)} rel="noopener noreferrer">
                  {v.name || v.id}
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="video-grid">
        {list.map((v) => {
          const checked = sel.isSelected(v.id);
          const duration = formatDuration(v.durationMs);
          const meta = [formatSize(v.size), v.clubName && [v.clubName, v.tag].filter(Boolean).join(' / ')]
            .filter(Boolean)
            .join(' · ');
          return (
            <div key={v.id} className={`video-card${selectMode && checked ? ' selected' : ''}`}>
              <button
                className="video-thumb"
                aria-pressed={selectMode ? checked : undefined}
                aria-label={selectMode ? v.name : t.play(v.name)}
                onClick={() => (selectMode ? sel.toggle(v.id) : setPlaying(v))}
              >
                <VideoThumb video={v} />
                {!selectMode && <span className="video-play" aria-hidden="true">▶</span>}
                {duration && <span className="video-duration">{duration}</span>}
                {selectMode && <span className="select-tick">{checked ? '✓' : ''}</span>}
              </button>
              <div className="video-info">
                <div className="video-name" title={v.name}>
                  {v.name}
                </div>
                {meta && <div className="video-meta">{meta}</div>}
                <div className="video-actions">
                  <a className="btn btn-light btn-sm" href={driveDownloadUrl(v.id)} rel="noopener noreferrer">
                    {t.download}
                  </a>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {playing && (
        <div
          className="video-player"
          role="dialog"
          aria-modal="true"
          aria-label={t.playerTitle(playing.name)}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPlaying(null);
          }}
        >
          <button className="lightbox-close" onClick={() => setPlaying(null)} aria-label={t.close}>
            ✕
          </button>
          <div className="video-player-frame">
            <iframe
              key={playing.id}
              src={drivePreviewUrl(playing.id)}
              title={t.playerTitle(playing.name)}
              allow="autoplay; fullscreen; picture-in-picture"
              allowFullScreen
            />
          </div>
          <div className="video-player-bar">
            <span className="video-player-name">{playing.name}</span>
            <a className="btn btn-primary btn-sm" href={driveDownloadUrl(playing.id)} rel="noopener noreferrer">
              {t.download}
            </a>
            <a className="btn btn-light btn-sm" href={driveViewUrl(playing.id)} target="_blank" rel="noopener noreferrer">
              {t.openInDrive}
            </a>
          </div>
          <p className="video-player-note">{t.playerNote}</p>
        </div>
      )}
    </div>
  );
}
