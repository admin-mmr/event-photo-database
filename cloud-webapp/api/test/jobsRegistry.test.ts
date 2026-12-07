/**
 * jobsRegistry.test.ts — each Azure job runs the same service call, with the
 * same arguments, as the GCP scheduler's HTTP request (D12).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.MASTER_SPREADSHEET_ID = 'sheet-1';

const calls: Record<string, unknown[]> = {};
const spy = (name: string, ret: unknown = { ok: 1 }) =>
  vi.fn(async (...args: unknown[]) => {
    calls[name] = args;
    return ret;
  });

const sweepOut = { objects: 2, tasks: 1, candidates: [{ eventId: 'ev1', batchId: 'b1' }] };
const mocks = {
  runIndexScan: spy('runIndexScan'),
  drainDuplicateRemovalQueue: spy('drainDuplicateRemovalQueue'),
  drainRebuildQueue: spy('drainRebuildQueue'),
  sweepNeverCompletedUploads: spy('sweepNeverCompletedUploads', sweepOut),
  runDeletedFilesPurge: spy('runDeletedFilesPurge'),
  runDailyDigest: spy('runDailyDigest'),
  reconcile: spy('reconcile'),
  sweepExpiredReferences: spy('sweepExpiredReferences', { deleted: 1, failed: 0, kept: 3 }),
  recordAudit: spy('recordAudit'),
  recordAdminAudit: spy('recordAdminAudit'),
};

vi.mock('../src/services/indexScanService.js', () => ({ runIndexScan: mocks.runIndexScan }));
vi.mock('../src/services/duplicateRemovalQueue.js', () => ({ drainDuplicateRemovalQueue: mocks.drainDuplicateRemovalQueue }));
vi.mock('../src/services/folderRebuildQueue.js', () => ({ drainRebuildQueue: mocks.drainRebuildQueue }));
vi.mock('../src/services/uploadSweepService.js', () => ({ sweepNeverCompletedUploads: mocks.sweepNeverCompletedUploads }));
vi.mock('../src/services/deletedFilesPurgeService.js', () => ({ runDeletedFilesPurge: mocks.runDeletedFilesPurge }));
vi.mock('../src/services/dailyDigestService.js', () => ({ runDailyDigest: mocks.runDailyDigest }));
vi.mock('../src/services/reconcileService.js', () => ({ reconcile: mocks.reconcile }));
vi.mock('../src/services/referenceRetention.js', () => ({ sweepExpiredReferences: mocks.sweepExpiredReferences }));
vi.mock('../src/services/auditStore.js', () => ({ recordAudit: mocks.recordAudit }));
vi.mock('../src/services/adminAudit.js', () => ({ recordAdminAudit: mocks.recordAdminAudit }));
vi.mock('../src/services/processBatchService.js', () => ({ processStagedBatch: vi.fn() }));

const { JOBS, JOB_ACTOR, isJobName } = await import('../src/jobs/registry.js');
const { runJob } = await import('../src/jobs/main.js');
const { env } = await import('../src/lib/config.js');

beforeEach(() => {
  for (const k of Object.keys(calls)) delete calls[k];
  vi.clearAllMocks();
});

describe('job registry', () => {
  it('covers exactly the machine-triggered work', () => {
    expect(Object.keys(JOBS).sort()).toEqual([
      'deleted-purge', 'drive-sync', 'duplicates-drain', 'email-daily', 'folder-rebuild',
      'index-scan', 'reference-retention', 'upload-copy', 'upload-sweep',
    ]);
    expect(isJobName('index-scan')).toBe(true);
    expect(isJobName('toString')).toBe(false);
  });

  it('index-scan uses the route defaults the scheduler body ({}) gets', async () => {
    await JOBS['index-scan']();
    expect(calls.runIndexScan).toEqual([{ activeWithinDays: 21, limit: 25, by: 'cron' }]);
  });

  it('sheet-scoped jobs pass MASTER_SPREADSHEET_ID', async () => {
    await JOBS['deleted-purge']();
    await JOBS['email-daily']();
    await JOBS['drive-sync']();
    expect(calls.runDeletedFilesPurge).toEqual(['sheet-1']);
    expect(calls.runDailyDigest).toEqual(['sheet-1']);
    expect(calls.reconcile).toEqual(['sheet-1']);
  });

  it('upload-sweep applies, like the scheduler body {"apply":true}, and audits as the job', async () => {
    await JOBS['upload-sweep']();
    expect(calls.sweepNeverCompletedUploads).toEqual([{ apply: true }]);
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      'sheet-1',
      expect.objectContaining({ actorEmail: JOB_ACTOR, action: 'UPLOAD_SWEEP_DISPATCHED', resourceId: 'ev1' }),
    );
  });

  it('reference-retention applies and writes the admin audit row when it acted', async () => {
    await JOBS['reference-retention']();
    expect(calls.sweepExpiredReferences).toEqual([{ apply: true }]);
    expect(mocks.recordAdminAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'findme_retention_sweep' }));
  });

  it('folder-rebuild is a quiet no-op while managed folders are off, as the route is', async () => {
    expect(env.MANAGED_FOLDERS_ENABLED).not.toBe('true');
    await expect(JOBS['folder-rebuild']()).resolves.toMatchObject({ skipped: 'not_enabled' });
    expect(mocks.drainRebuildQueue).not.toHaveBeenCalled();
  });

  it('upload-copy refuses to run on GCP, where Cloud Tasks delivers to the route', async () => {
    await expect(JOBS['upload-copy']()).rejects.toThrow(/Storage Queue/);
  });
});

describe('runJob exit codes', () => {
  it('0 on success, 1 on failure, 2 on an unknown name', async () => {
    await expect(runJob('duplicates-drain')).resolves.toBe(0);
    mocks.drainDuplicateRemovalQueue.mockRejectedValueOnce(new Error('boom'));
    await expect(runJob('duplicates-drain')).resolves.toBe(1);
    await expect(runJob('nope')).resolves.toBe(2);
    await expect(runJob(undefined)).resolves.toBe(2);
  });
});
