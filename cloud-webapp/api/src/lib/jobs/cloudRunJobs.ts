/**
 * cloudRunJobs.ts — JobRunner on the Cloud Run Jobs API (GCP).
 *
 * This is the pre-seam `triggerIndexJob` request, unchanged: POST `…/jobs/<job>:run`
 * with `overrides.containerOverrides[0].env`.
 *
 * IAM prerequisite: the api's service account needs roles/run.developer on each
 * job it starts. Per-execution env overrides make the platform check
 * run.jobs.runWithOverrides, which roles/run.invoker does NOT grant:
 *
 *   gcloud run jobs add-iam-policy-binding photo-indexer --region=us-central1 \
 *     --member="serviceAccount:api-runtime@mmr-data-pipeline.iam.gserviceaccount.com" \
 *     --role="roles/run.developer"
 */

import { env } from '../config.js';
import { getAuthedClient, getProjectId } from '../googleCredentials.js';
import type { JobEnvVar, JobRunner, JobStartResult } from './types.js';

export class CloudRunJobRunner implements JobRunner {
  async start(job: string, envOverrides: JobEnvVar[]): Promise<JobStartResult> {
    const project = await getProjectId();
    const url =
      `https://run.googleapis.com/v2/projects/${project}/locations/${env.GCP_REGION}` +
      `/jobs/${job}:run`;

    const client = await getAuthedClient();
    const res = await client.request<{ metadata?: { name?: string }; name?: string }>({
      url,
      method: 'POST',
      data: { overrides: { containerOverrides: [{ env: envOverrides }] } },
    });

    // The Jobs API returns a long-running operation; metadata.name is the execution.
    return { execution: res.data.metadata?.name ?? res.data.name ?? 'unknown' };
  }
}
