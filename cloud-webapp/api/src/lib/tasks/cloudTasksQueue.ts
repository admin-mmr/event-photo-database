/**
 * cloudTasksQueue.ts — TaskQueue on Cloud Tasks (GCP).
 *
 * The task is an HTTP-target task that POSTs the payload to a worker URL with
 * the `X-Sync-Token` shared secret. We call the REST API with a cloud-platform
 * token rather than `@google-cloud/tasks`, to keep the image lean. This is the
 * pre-seam `enqueueProcessBatchTask` request, unchanged.
 */

import { getAccessToken } from '../googleCredentials.js';
import type { EnqueueOutcome, TaskQueue, TaskSpec } from './types.js';

export interface CloudTasksQueueOptions {
  projectId: string;
  location: string;
  queue: string;
  /** Absolute URL the task POSTs to. */
  targetUrl: string;
  syncToken: string;
  /** Seconds; ≤ the target service's request timeout. */
  dispatchDeadlineSec: number;
}

export class CloudTasksQueue implements TaskQueue {
  constructor(private readonly opts: CloudTasksQueueOptions) {}

  async enqueue<P>(task: TaskSpec<P>): Promise<EnqueueOutcome> {
    const { projectId, location, queue, targetUrl, syncToken, dispatchDeadlineSec } = this.opts;
    const parent = `projects/${projectId}/locations/${location}/queues/${queue}`;
    const url = `https://cloudtasks.googleapis.com/v2/${parent}/tasks`;
    const accessToken = await getAccessToken();

    const body = {
      task: {
        name: `${parent}/tasks/${task.name}`,
        dispatchDeadline: `${dispatchDeadlineSec}s`,
        ...(task.scheduleTime ? { scheduleTime: task.scheduleTime } : {}),
        httpRequest: {
          httpMethod: 'POST',
          url: targetUrl,
          headers: { 'Content-Type': 'application/json', 'X-Sync-Token': syncToken },
          body: Buffer.from(JSON.stringify(task.payload)).toString('base64'),
        },
      },
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 409) return 'duplicate';
    if (!res.ok) throw new Error(`Cloud Tasks create ${res.status}: ${await res.text()}`);
    return 'queued';
  }
}
