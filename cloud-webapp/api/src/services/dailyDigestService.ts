/**
 * dailyDigestService.ts — email opted-in admins the last 24h of Audit_Log
 * (cron: findme-email-daily).
 *
 * Moved out of routes/emailDigest.ts unchanged so the GCP route and the Azure
 * job entrypoint (`jobs/`, D12) run the same code.
 */

import { logger } from '../lib/logger.js';
import { listAudit } from './auditStore.js';
import { optedInAmong } from './emailPrefsStore.js';
import { sendToMany } from './emailService.js';
import { dailyDigest, type DigestLine } from './emailTemplates.js';
import { listUsers } from './userStore.js';

export async function runDailyDigest(
  sid: string,
): Promise<{ changes: number; recipients: number; sent: number }> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const records = await listAudit(sid, { since, limit: 500 });
  const lines: DigestLine[] = records.map((r) => ({
    action: r.action,
    resourceId: r.resourceId,
    actorEmail: r.actorEmail,
  }));

  // Active admins are the candidate recipients; digest is opt-in (default OFF).
  const admins = (await listUsers(sid, { status: 'active' }))
    .filter((u) => u.role !== 'api_client')
    .map((u) => u.email);
  const recipients = await optedInAmong(sid, 'dailyReport', admins);

  const sent = await sendToMany(recipients, dailyDigest(lines, since));
  logger.info({ changes: lines.length, recipients: recipients.length, sent }, 'daily digest run');
  return { changes: lines.length, recipients: recipients.length, sent };
}
