/**
 * indexerJob.ts — start one photo-indexer execution for an event (dev plan M1.4).
 *
 * We start the job directly with per-execution env overrides (no Pub/Sub /
 * Eventarc hop). The provider call lives behind the JobRunner seam
 * (`lib/jobs/`, AZURE_MIGRATION_DEV_PLAN.md §6.3 G1): Cloud Run Jobs on GCP,
 * Container Apps jobs on Azure. IAM prerequisites are in each runner.
 */

import { env } from '../lib/config.js';
import { getJobRunner, type JobEnvVar } from '../lib/jobs/index.js';

export interface TriggerResult {
  /** Provider execution id (Cloud Run: projects/…/jobs/photo-indexer/executions/<id>). */
  execution: string;
}

export async function triggerIndexJob(
  eventId: string,
  opts?: { force?: boolean },
): Promise<TriggerResult> {
  const envOverrides: JobEnvVar[] = [{ name: 'EVENT_ID', value: eventId }];
  if (opts?.force) envOverrides.push({ name: 'FORCE_REINDEX', value: '1' });
  return getJobRunner().start(env.INDEXER_JOB_NAME, envOverrides);
}
