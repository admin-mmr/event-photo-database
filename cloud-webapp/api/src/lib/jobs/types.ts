/**
 * jobs/types.ts — the JobRunner seam (AZURE_MIGRATION_DEV_PLAN.md §6.3 G1).
 *
 * The api starts batch work (today: the photo indexer) as a one-off execution of
 * a pre-deployed job, passing per-execution env overrides. GCP does it through
 * the Cloud Run Jobs API, Azure through the Container Apps `jobs/start` ARM call.
 * Callers stay provider-blind: they name the job and the env, nothing else.
 */

/** One env override, in order. Order is kept so the GCP request body is
 *  byte-identical to the pre-seam one. */
export interface JobEnvVar {
  name: string;
  value: string;
}

export interface JobStartResult {
  /** Provider's execution id: a Cloud Run execution resource name, or an ACA
   *  job execution name. Logged and returned to admins; never parsed. */
  execution: string;
}

export interface JobRunner {
  start(job: string, env: JobEnvVar[]): Promise<JobStartResult>;
}
