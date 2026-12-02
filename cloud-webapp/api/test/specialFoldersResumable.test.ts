import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * rebuildEventFoldersResumable: the Videos/Album rebuild cut into units that stop
 * at a deadline and resume from a cursor. Drive is a small in-memory tree and
 * the clock is fake, so "running out of time" is exact: every shortcut created
 * costs one second.
 */

const state = vi.hoisted(() => ({
  now: 0,
  /** folderId → child folders */
  children: new Map<string, Array<{ id: string; name: string }>>(),
  /** scope folderId → media files under it */
  media: new Map<string, Array<{ id: string; name: string; mimeType: string }>>(),
  /** managed folderId → shortcuts in it */
  shortcuts: new Map<string, Array<{ id: string; name: string; targetId: string }>>(),
  walks: [] as string[],
  linked: [] as string[],
  seq: 0,
}));

vi.mock('../src/lib/config.js', () => ({ env: { MASTER_SPREADSHEET_ID: 'sheet', MAX_PHOTOS_PER_BUCKET: 800 } }));
vi.mock('../src/lib/logger.js', () => ({ logger: { info() {}, warn() {}, error() {}, debug() {} } }));
vi.mock('../src/lib/firestore.js', () => ({
  firestore: () => ({
    collection: () => ({ doc: () => ({ get: async () => ({ data: () => ({ driveFolderId: 'EV', name: 'Event' }) }) }) }),
  }),
}));
vi.mock('../src/services/driveService.js', () => ({
  DRIVE_SCOPE_READWRITE: 'rw',
  getDriveToken: async () => 'tok',
  getFolderById: async () => null,
  listChildFolders: async (parent: string) => state.children.get(parent) ?? [],
  findSubfolder: async (parent: string, name: string) =>
    (state.children.get(parent) ?? []).find((c) => c.name === name) ?? null,
  findSubfoldersByName: async (parent: string, name: string) => [{ id: `${parent}>${name}`, name }],
  getOrCreateSubfolder: async (parent: string, name: string) => ({ id: `${parent}>${name}`, name }),
  walkMediaFiles: async (folderId: string, accept: (m: string) => boolean) => {
    state.walks.push(folderId);
    return (state.media.get(folderId) ?? []).filter((f) => accept(f.mimeType));
  },
}));
vi.mock('../src/services/driveShortcutClient.js', () => ({
  SOURCE_PHOTO_ID_PROPERTY: 'src',
  driveFolderUrl: (id: string) => `https://drive/${id}`,
  listShortcutsInFolder: async (folderId: string) => [...(state.shortcuts.get(folderId) ?? [])],
  createDriveShortcut: async (folderId: string, targetId: string, name: string) => {
    state.now += 1000;
    const list = state.shortcuts.get(folderId) ?? [];
    list.push({ id: `s${++state.seq}`, name, targetId });
    state.shortcuts.set(folderId, list);
    state.linked.push(`${folderId}:${targetId}`);
    return { ok: true, id: `s${state.seq}` };
  },
  listManagedCopiesInFolder: async () => [],
  setFileAppProperties: async () => ({ ok: true }),
  renameDriveFile: async () => ({ ok: true }),
  trashDriveFile: async () => ({ ok: true }),
  getDriveFileBasics: async () => null,
}));
vi.mock('../src/services/drivePermissionsService.js', () => ({
  grantAnyoneRead: async () => ({ ok: true }),
  tryGrantAnyoneRead: async () => undefined,
  foldBatchGrantSummary: () => ({}),
  EMPTY_BATCH_GRANT_SUMMARY: {},
}));
vi.mock('../src/services/imageConvertClient.js', () => ({
  convertImage: async () => null,
  isImageConvertConfigured: () => false,
}));
vi.mock('../src/services/specialFoldersStore.js', () => ({
  listAllSpecialFolders: async () => [],
  loadSpecialFolderRows: async () => [],
  upsertSpecialFolderRow: async () => undefined,
  deleteSpecialFolderRowsByFolderId: async () => 0,
  ensureSpecialFoldersTab: async () => undefined,
}));

const svc = await import('../src/services/specialFoldersService.js');

const jpg = (id: string) => ({ id, name: `${id}.jpg`, mimeType: 'image/jpeg' });
const mp4 = (id: string) => ({ id, name: `${id}.mp4`, mimeType: 'video/mp4' });

/** Event EV: clubs "b" and "A" (listed out of order), "A" has tag "t". */
function seedTree(): void {
  state.children.set('EV', [
    { id: 'b', name: 'b' },
    { id: 'A', name: 'A' },
  ]);
  state.children.set('A', [{ id: 'A/t', name: 't' }]);
  state.media.set('A', [jpg('a1'), jpg('a2'), mp4('av')]);
  state.media.set('A/t', [jpg('t1')]);
  state.media.set('b', [jpg('b1'), jpg('b2'), jpg('b3')]);
}

describe('rebuildEventFoldersResumable', () => {
  beforeEach(() => {
    state.now = 1_000_000;
    state.children.clear();
    state.media.clear();
    state.shortcuts.clear();
    state.walks.length = 0;
    state.linked.length = 0;
    state.seq = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => state.now);
    seedTree();
  });
  afterEach(() => vi.restoreAllMocks());

  it('runs every scope in code-point order, each kind in the order given', async () => {
    const r = await svc.rebuildEventFoldersResumable('ev', {
      photos: false,
      kinds: ['videos', 'albums'],
      deadlineMs: state.now + 3_600_000,
    });
    expect(r.completed).toBe(true);
    expect(r.agg.ok).toBe(true);
    // "A" < "b" by code point (uppercase first), and (A, '') < (A, 't').
    expect(state.walks).toEqual(['A', 'A', 'A/t', 'A/t', 'b', 'b']);
    expect(state.linked).toEqual([
      'A>Videos:av',
      'A>Album:a1',
      'A>Album:a2',
      'A>Album:av',
      'A/t>Album:t1',
      'b>Album:b1',
      'b>Album:b2',
      'b>Album:b3',
    ]);
  });

  it('stops at the deadline mid-scope and resumes there without redoing anything', async () => {
    // Each shortcut costs 1s: the deadline lands after the 3rd one (A's Album, a2).
    const first = await svc.rebuildEventFoldersResumable('ev', {
      photos: false,
      kinds: ['videos', 'albums'],
      deadlineMs: state.now + 3_000,
    });
    expect(first.completed).toBe(false);
    expect(first.progressed).toBe(true);
    expect(first.cursor.next).toEqual({ clubName: 'A', tag: '', kind: 'albums' });
    expect(state.linked).toEqual(['A>Videos:av', 'A>Album:a1', 'A>Album:a2']);

    state.walks.length = 0;
    const second = await svc.rebuildEventFoldersResumable('ev', {
      photos: false,
      kinds: ['videos', 'albums'],
      cursor: first.cursor,
      deadlineMs: state.now + 3_600_000,
    });
    expect(second.completed).toBe(true);
    // A's Videos (finished) is not walked again; A's Album is re-walked but
    // only its one missing target is linked.
    expect(state.walks[0]).toBe('A');
    expect(state.walks).toEqual(['A', 'A/t', 'A/t', 'b', 'b']);
    expect(state.linked.filter((l) => l.startsWith('A>Album:'))).toEqual(['A>Album:a1', 'A>Album:a2', 'A>Album:av']);
    expect(state.linked).toHaveLength(8);
  });

  it('hands back at a unit boundary when time runs out between units', async () => {
    const r = await svc.rebuildEventFoldersResumable('ev', {
      photos: false,
      kinds: ['albums'],
      deadlineMs: state.now + 3_000, // A's Album (3 shortcuts) uses it exactly
    });
    expect(r.completed).toBe(false);
    expect(r.cursor.next).toEqual({ clubName: 'A', tag: 't', kind: 'albums' });
    expect(r.progressed).toBe(true);
  });

  it('reports no progress when the deadline has already passed', async () => {
    const r = await svc.rebuildEventFoldersResumable('ev', {
      photos: false,
      kinds: ['albums'],
      cursor: { next: { clubName: 'A', tag: 't', kind: 'albums' } },
      deadlineMs: state.now,
    });
    expect(r.completed).toBe(false);
    expect(r.progressed).toBe(false);
    expect(r.cursor.next).toEqual({ clubName: 'A', tag: 't', kind: 'albums' });
    expect(state.linked).toEqual([]);
  });

  it('resumes at the next scope when the one it stopped in has since been removed', async () => {
    const r = await svc.rebuildEventFoldersResumable('ev', {
      photos: false,
      kinds: ['albums'],
      cursor: { next: { clubName: 'Gone', tag: '', kind: 'albums' } },
      deadlineMs: state.now + 3_600_000,
    });
    expect(r.completed).toBe(true);
    // "A" sorts before "Gone" (finished earlier); "b" sorts after it.
    expect(state.walks).toEqual(['b']);
  });
});
