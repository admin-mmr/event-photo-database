/**
 * jobs/index.ts — pick the JobRunner for CLOUD_PROVIDER (§6.3 G1).
 */

import { env } from '../config.js';
import { CloudRunJobRunner } from './cloudRunJobs.js';
import { ContainerAppsJobRunner } from './containerAppsJobs.js';
import type { JobRunner } from './types.js';

export type { JobEnvVar, JobRunner, JobStartResult } from './types.js';

let runner: JobRunner | null = null;

export function getJobRunner(): JobRunner {
  if (runner) return runner;
  runner =
    env.CLOUD_PROVIDER === 'azure'
      ? new ContainerAppsJobRunner({
          // Presence is enforced by the config superRefine when provider=azure.
          subscriptionId: env.AZURE_SUBSCRIPTION_ID ?? '',
          resourceGroup: env.AZURE_RESOURCE_GROUP,
        })
      : new CloudRunJobRunner();
  return runner;
}

/** Test hook. */
export function setJobRunnerForTest(r: JobRunner | null): void {
  runner = r;
}
