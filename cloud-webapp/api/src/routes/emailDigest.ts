/**
 * emailDigest.ts — daily digest of admin activity (dev plan G4.1). Cloud
 * Scheduler (or an admin) POSTs this once a day; it summarizes the last 24h of
 * Audit_Log entries and emails opted-in admins (DAILY_REPORT, default OFF).
 *
 * Authorized by allowCronOrAdmin (machine X-Sync-Token or Firebase admin), like
 * the indexing cron. Sending no-ops unless EMAIL_ENABLED='true', so this is safe
 * to wire up before the Gmail scope is live.
 */

import { Router } from 'express';

import { env } from '../lib/config.js';
import { allowCronOrAdmin } from '../middleware/cronAuth.js';
import { runDailyDigest } from '../services/dailyDigestService.js';

export const emailDigestRouter = Router();

emailDigestRouter.post('/admin/email/daily', allowCronOrAdmin, async (_req, res, next) => {
  try {
    const sid = env.MASTER_SPREADSHEET_ID;
    if (!sid) {
      res.status(503).json({ ok: false, error: 'not_configured', message: 'MASTER_SPREADSHEET_ID is not set' });
      return;
    }
    const out = await runDailyDigest(sid);
    res.json({ ok: true, ...out });
  } catch (err) {
    next(err);
  }
});
