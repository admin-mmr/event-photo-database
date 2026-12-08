/**
 * jobs/main.ts — run one machine task and exit (AZURE_MIGRATION_DEV_PLAN.md D12).
 *
 *   node --conditions=production api/dist/jobs/main.js <job-name>
 *
 * Same image as the api; a Container Apps job sets this as its command. Exit 0
 * on success, 1 on failure, so the platform's execution status (and its retry)
 * means what it says. The result is logged as one JSON line.
 */

import '../lib/gaxiosNativeFetch.js'; // must run before any google-auth-library use
import { initDb } from '../lib/firestore.js';
import { logger } from '../lib/logger.js';
import { initStorage } from '../lib/storage.js';
import { JOBS, isJobName } from './registry.js';

export async function runJob(name: string | undefined): Promise<number> {
  if (!name || !isJobName(name)) {
    logger.error({ job: name, known: Object.keys(JOBS) }, 'unknown job name');
    return 2;
  }
  const started = Date.now();
  try {
    await Promise.all([initDb(), initStorage()]);
    const result = await JOBS[name]();
    logger.info({ job: name, durationMs: Date.now() - started, result }, 'job finished');
    return 0;
  } catch (err) {
    logger.error({ job: name, durationMs: Date.now() - started, err }, 'job failed');
    return 1;
  }
}

// Run only as the entrypoint, so tests can import runJob.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.exitCode = await runJob(process.argv[2]);
}
