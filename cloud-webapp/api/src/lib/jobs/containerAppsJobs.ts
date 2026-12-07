/**
 * containerAppsJobs.ts — JobRunner on Azure Container Apps jobs (ARM).
 *
 * `POST …/Microsoft.App/jobs/<job>/start` with a `JobExecutionTemplate`. That
 * template REPLACES the job's container list for this execution rather than
 * patching it, so a body carrying only env would start a container with no
 * image. We therefore GET the job first and resend each of its containers with
 * the overrides merged into `env` (override wins, by name). One extra ARM read
 * per start; starts are rare (index triggers), so it is not worth caching —
 * and a cache would pin a stale image across a deploy.
 *
 * Auth: the api's managed identity (DefaultAzureCredential) with a token for
 * `https://management.azure.com`. Grant it only `Microsoft.App/jobs/read` and
 * `Microsoft.App/jobs/start/action` on the jobs it starts (§6.5 step 3).
 *
 * The SDK is loaded lazily, like blobStore.ts, so the GCP image never imports it.
 */

import type { JobEnvVar, JobRunner, JobStartResult } from './types.js';

export const ARM_API_VERSION = '2024-03-01';
const ARM = 'https://management.azure.com';

/** Just enough of `fetch` to test against. */
export type ArmFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface ContainerAppsJobRunnerOptions {
  subscriptionId: string;
  resourceGroup: string;
  /** Returns an ARM bearer token. Defaults to DefaultAzureCredential. */
  getToken?: () => Promise<string>;
  fetch?: ArmFetch;
}

interface ArmContainer {
  name?: string;
  image?: string;
  command?: string[];
  args?: string[];
  env?: Array<{ name: string; value?: string; secretRef?: string }>;
  resources?: unknown;
}

/** Overrides replace same-named entries in place; new names append in order. */
export function mergeEnv(
  base: ArmContainer['env'],
  overrides: JobEnvVar[],
): NonNullable<ArmContainer['env']> {
  const out = (base ?? []).map((e) => ({ ...e }));
  for (const o of overrides) {
    const i = out.findIndex((e) => e.name === o.name);
    // An override is a plain value; drop any secretRef it shadows.
    if (i >= 0) out[i] = { name: o.name, value: o.value };
    else out.push({ name: o.name, value: o.value });
  }
  return out;
}

async function defaultToken(): Promise<string> {
  const { DefaultAzureCredential } = await import('@azure/identity');
  const t = await new DefaultAzureCredential().getToken(`${ARM}/.default`);
  if (!t?.token) throw new Error('could not get an ARM token from DefaultAzureCredential');
  return t.token;
}

export class ContainerAppsJobRunner implements JobRunner {
  private readonly getToken: () => Promise<string>;
  private readonly fetchImpl: ArmFetch;

  constructor(private readonly opts: ContainerAppsJobRunnerOptions) {
    this.getToken = opts.getToken ?? defaultToken;
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as ArmFetch);
  }

  private jobUrl(job: string, action = ''): string {
    const { subscriptionId, resourceGroup } = this.opts;
    return (
      `${ARM}/subscriptions/${encodeURIComponent(subscriptionId)}` +
      `/resourceGroups/${encodeURIComponent(resourceGroup)}` +
      `/providers/Microsoft.App/jobs/${encodeURIComponent(job)}${action}` +
      `?api-version=${ARM_API_VERSION}`
    );
  }

  async start(job: string, envOverrides: JobEnvVar[]): Promise<JobStartResult> {
    const headers = {
      Authorization: `Bearer ${await this.getToken()}`,
      'Content-Type': 'application/json',
    };

    const got = await this.fetchImpl(this.jobUrl(job), { method: 'GET', headers });
    if (!got.ok) {
      throw new Error(`ACA job ${job}: GET failed ${got.status}: ${(await got.text()).slice(0, 300)}`);
    }
    const def = (await got.json()) as {
      properties?: { template?: { containers?: ArmContainer[]; initContainers?: ArmContainer[] } };
    };
    const containers = def.properties?.template?.containers ?? [];
    if (containers.length === 0) throw new Error(`ACA job ${job}: definition has no containers`);

    const template: Record<string, unknown> = {
      containers: containers.map((c) => ({ ...c, env: mergeEnv(c.env, envOverrides) })),
    };
    const init = def.properties?.template?.initContainers;
    if (init && init.length > 0) template.initContainers = init;

    const res = await this.fetchImpl(this.jobUrl(job, '/start'), {
      method: 'POST',
      headers,
      body: JSON.stringify(template),
    });
    if (!res.ok) {
      throw new Error(`ACA job ${job}: start failed ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    // 202 with `{ id, name }` of the new execution (body may be empty on some
    // api-versions, in which case the Location header holds it; we only log it).
    let body: { name?: string; id?: string } = {};
    try {
      body = (await res.json()) as typeof body;
    } catch {
      /* empty 202 body */
    }
    return { execution: body.name ?? body.id ?? 'unknown' };
  }
}
