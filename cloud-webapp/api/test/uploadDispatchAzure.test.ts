/**
 * uploadDispatchAzure.test.ts — dispatch on CLOUD_PROVIDER=azure (§6.3 G2).
 * The GCP request shape stays pinned by uploadDispatch.test.ts, unchanged.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

async function load(extra: Record<string, string | undefined>) {
  vi.resetModules();
  const base: Record<string, string | undefined> = {
    NODE_ENV: 'test',
    CLOUD_PROVIDER: 'azure',
    GCP_PROJECT_ID: 'proj-x',
    GOOGLE_SA_KEY_JSON: JSON.stringify({ type: 'service_account', client_email: 'a@b', private_key: 'PK' }),
    COSMOS_ENDPOINT: 'https://acct.documents.azure.com:443/',
    AZURE_STORAGE_ACCOUNT_URL: 'https://acct.blob.core.windows.net',
    AZURE_SUBSCRIPTION_ID: '00000000-0000-0000-0000-000000000000',
    UPLOAD_DISPATCH_TO_WORKER: 'true',
    UPLOAD_TASKS_QUEUE: 'upload-process',
    AZURE_QUEUE_ACCOUNT_URL: 'https://mmrphotosstaging.queue.core.windows.net',
    UPLOAD_WORKER_URL: undefined,
    SYNC_TRIGGER_TOKEN: undefined,
  };
  for (const [k, v] of Object.entries({ ...base, ...extra })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return {
    dispatch: await import('../src/services/uploadDispatch.js'),
    tasks: await import('../src/lib/tasks/index.js'),
  };
}

beforeEach(() => vi.unstubAllGlobals());

describe('upload dispatch on Azure', () => {
  it('is configured by flag + queue name + queue account, without a worker URL or sync token', async () => {
    const { dispatch } = await load({});
    expect(dispatch.isUploadDispatchConfigured()).toBe(true);
  });

  it('is off without the queue account, so /complete copies inline', async () => {
    const { dispatch } = await load({ AZURE_QUEUE_ACCOUNT_URL: undefined });
    expect(dispatch.isUploadDispatchConfigured()).toBe(false);
  });

  it('is off when the flag is off', async () => {
    const { dispatch } = await load({ UPLOAD_DISPATCH_TO_WORKER: 'false' });
    expect(dispatch.isUploadDispatchConfigured()).toBe(false);
  });

  it('enqueues by batchId and forwards scheduleTime through the seam', async () => {
    const { dispatch, tasks } = await load({});
    const enqueue = vi.fn(async () => 'queued' as const);
    tasks.setUploadTaskQueueForTest({ enqueue });
    const payload = { linkId: 'l1', batchId: 'b-rec1', objectNames: ['vol/e/b/x.jpg'] };
    await dispatch.enqueueProcessBatchTask(payload, { scheduleTime: '2026-12-07T13:00:00Z' });
    expect(enqueue).toHaveBeenCalledWith({ name: 'b-rec1', payload, scheduleTime: '2026-12-07T13:00:00Z' });
  });

  it('builds a StorageQueue, not Cloud Tasks', async () => {
    const { tasks } = await load({});
    const { StorageQueue } = await import('../src/lib/tasks/storageQueue.js');
    expect(tasks.getUploadTaskQueue()).toBeInstanceOf(StorageQueue);
  });
});
