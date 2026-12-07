/**
 * jobRunner.test.ts — the JobRunner seam (AZURE_MIGRATION_DEV_PLAN.md §6.3 G1).
 *
 * The GCP request must stay byte-identical to the pre-seam `triggerIndexJob`
 * (step 2's rule: GCP behaviour unchanged). The ACA runner is checked against a
 * fake ARM: a real start needs a live Container Apps job (§6.5 step 4).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const request = vi.fn();
vi.mock('../src/lib/googleCredentials.js', () => ({
  getProjectId: async () => 'proj-x',
  getAuthedClient: async () => ({ request }),
}));

import { CloudRunJobRunner } from '../src/lib/jobs/cloudRunJobs.js';
import {
  ARM_API_VERSION,
  ContainerAppsJobRunner,
  mergeEnv,
  type ArmFetch,
} from '../src/lib/jobs/containerAppsJobs.js';
import { setJobRunnerForTest, type JobRunner } from '../src/lib/jobs/index.js';
import { triggerIndexJob } from '../src/services/indexerJob.js';

beforeEach(() => {
  request.mockReset();
  setJobRunnerForTest(null);
});

describe('CloudRunJobRunner', () => {
  it('sends the same request the pre-seam trigger sent', async () => {
    request.mockResolvedValue({ data: { metadata: { name: 'projects/p/jobs/photo-indexer/executions/e1' } } });
    const out = await new CloudRunJobRunner().start('photo-indexer', [
      { name: 'EVENT_ID', value: 'ev1' },
      { name: 'FORCE_REINDEX', value: '1' },
    ]);
    expect(out).toEqual({ execution: 'projects/p/jobs/photo-indexer/executions/e1' });
    expect(request).toHaveBeenCalledWith({
      url: 'https://run.googleapis.com/v2/projects/proj-x/locations/us-central1/jobs/photo-indexer:run',
      method: 'POST',
      data: {
        overrides: {
          containerOverrides: [
            { env: [{ name: 'EVENT_ID', value: 'ev1' }, { name: 'FORCE_REINDEX', value: '1' }] },
          ],
        },
      },
    });
  });

  it('falls back to the operation name, then "unknown"', async () => {
    request.mockResolvedValueOnce({ data: { name: 'op-1' } }).mockResolvedValueOnce({ data: {} });
    const r = new CloudRunJobRunner();
    expect((await r.start('j', [])).execution).toBe('op-1');
    expect((await r.start('j', [])).execution).toBe('unknown');
  });
});

describe('triggerIndexJob', () => {
  it('passes EVENT_ID, then FORCE_REINDEX only when forced, to the indexer job', async () => {
    const start = vi.fn(async () => ({ execution: 'x' }));
    setJobRunnerForTest({ start } satisfies JobRunner);
    await triggerIndexJob('ev1');
    await triggerIndexJob('ev2', { force: true });
    expect(start).toHaveBeenNthCalledWith(1, 'photo-indexer', [{ name: 'EVENT_ID', value: 'ev1' }]);
    expect(start).toHaveBeenNthCalledWith(2, 'photo-indexer', [
      { name: 'EVENT_ID', value: 'ev2' },
      { name: 'FORCE_REINDEX', value: '1' },
    ]);
  });
});

describe('mergeEnv', () => {
  it('replaces by name in place, drops a shadowed secretRef, appends new names in order', () => {
    expect(
      mergeEnv(
        [
          { name: 'A', value: '1' },
          { name: 'EVENT_ID', secretRef: 'nope' },
          { name: 'B', secretRef: 'b-secret' },
        ],
        [
          { name: 'EVENT_ID', value: 'ev1' },
          { name: 'FORCE_REINDEX', value: '1' },
        ],
      ),
    ).toEqual([
      { name: 'A', value: '1' },
      { name: 'EVENT_ID', value: 'ev1' },
      { name: 'B', secretRef: 'b-secret' },
      { name: 'FORCE_REINDEX', value: '1' },
    ]);
  });

  it('does not mutate the job definition', () => {
    const base = [{ name: 'A', value: '1' }];
    mergeEnv(base, [{ name: 'A', value: '2' }]);
    expect(base).toEqual([{ name: 'A', value: '1' }]);
  });
});

/** A fake ARM that serves one job definition and records calls. */
function fakeArm(opts: {
  def?: unknown;
  getStatus?: number;
  startStatus?: number;
  startBody?: unknown;
}) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
  const fetch: ArmFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const isStart = url.includes('/start?');
    const status = isStart ? (opts.startStatus ?? 202) : (opts.getStatus ?? 200);
    const payload = isStart ? opts.startBody : opts.def;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        if (payload === undefined) throw new SyntaxError('Unexpected end of JSON input');
        return payload;
      },
      text: async () => JSON.stringify(payload ?? ''),
    };
  };
  return { fetch, calls };
}

const JOB_DEF = {
  properties: {
    template: {
      containers: [
        {
          name: 'indexer',
          image: 'ghcr.io/admin-mmr/indexer:abc',
          resources: { cpu: 4, memory: '8Gi' },
          env: [
            { name: 'CLOUD_PROVIDER', value: 'azure' },
            { name: 'INDEX_CONCURRENCY', value: '4' },
          ],
        },
      ],
    },
  },
};

describe('ContainerAppsJobRunner', () => {
  const base = { subscriptionId: 'sub-1', resourceGroup: 'mmr-resources', getToken: async () => 'TOKEN' };

  it('reads the job, then starts it with its own image and the overrides merged', async () => {
    const arm = fakeArm({ def: JOB_DEF, startBody: { id: '/subs/.../executions/photo-indexer-abc12', name: 'photo-indexer-abc12' } });
    const out = await new ContainerAppsJobRunner({ ...base, fetch: arm.fetch }).start('photo-indexer', [
      { name: 'EVENT_ID', value: 'ev1' },
      { name: 'FORCE_REINDEX', value: '1' },
    ]);
    expect(out).toEqual({ execution: 'photo-indexer-abc12' });

    const jobPath =
      'https://management.azure.com/subscriptions/sub-1/resourceGroups/mmr-resources' +
      '/providers/Microsoft.App/jobs/photo-indexer';
    expect(arm.calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', `${jobPath}?api-version=${ARM_API_VERSION}`],
      ['POST', `${jobPath}/start?api-version=${ARM_API_VERSION}`],
    ]);
    expect(arm.calls.every((c) => c.headers.Authorization === 'Bearer TOKEN')).toBe(true);
    expect(arm.calls[1]!.body).toEqual({
      containers: [
        {
          name: 'indexer',
          image: 'ghcr.io/admin-mmr/indexer:abc',
          resources: { cpu: 4, memory: '8Gi' },
          env: [
            { name: 'CLOUD_PROVIDER', value: 'azure' },
            { name: 'INDEX_CONCURRENCY', value: '4' },
            { name: 'EVENT_ID', value: 'ev1' },
            { name: 'FORCE_REINDEX', value: '1' },
          ],
        },
      ],
    });
  });

  it('carries init containers through unchanged', async () => {
    const def = {
      properties: { template: { ...JOB_DEF.properties.template, initContainers: [{ name: 'init', image: 'busybox' }] } },
    };
    const arm = fakeArm({ def, startBody: { name: 'e' } });
    await new ContainerAppsJobRunner({ ...base, fetch: arm.fetch }).start('photo-indexer', []);
    expect((arm.calls[1]!.body as { initContainers: unknown }).initContainers).toEqual([{ name: 'init', image: 'busybox' }]);
  });

  it('tolerates an empty 202 body', async () => {
    const arm = fakeArm({ def: JOB_DEF });
    const out = await new ContainerAppsJobRunner({ ...base, fetch: arm.fetch }).start('photo-indexer', []);
    expect(out.execution).toBe('unknown');
  });

  it('throws with the status when the job cannot be read, and never starts', async () => {
    const arm = fakeArm({ def: { error: { code: 'AuthorizationFailed' } }, getStatus: 403 });
    await expect(
      new ContainerAppsJobRunner({ ...base, fetch: arm.fetch }).start('photo-indexer', []),
    ).rejects.toThrow(/GET failed 403.*AuthorizationFailed/);
    expect(arm.calls).toHaveLength(1);
  });

  it('refuses a definition with no containers rather than start an imageless execution', async () => {
    const arm = fakeArm({ def: { properties: { template: { containers: [] } } } });
    await expect(
      new ContainerAppsJobRunner({ ...base, fetch: arm.fetch }).start('photo-indexer', []),
    ).rejects.toThrow(/no containers/);
    expect(arm.calls).toHaveLength(1);
  });

  it('throws with the status when the start is refused', async () => {
    const arm = fakeArm({ def: JOB_DEF, startStatus: 409, startBody: { error: { code: 'Conflict' } } });
    await expect(
      new ContainerAppsJobRunner({ ...base, fetch: arm.fetch }).start('photo-indexer', []),
    ).rejects.toThrow(/start failed 409/);
  });
});
