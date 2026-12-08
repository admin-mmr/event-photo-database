/**
 * logShape.test.ts — the log line both clouds' alerts read (G7 logger mapping).
 *
 * No provider switch is needed in the logger, and this pins why. Cloud Run
 * parses each stdout JSON line and files it by its `severity`; Azure Container
 * Apps ships the same line to Log Analytics as a raw string, and the G6 KQL
 * alerts parse it (`parse_json(Log_s).severity`, `.alert`). Both depend on this
 * exact shape, so a change here silences alerts on one cloud or the other:
 *   - one JSON object per line;
 *   - `severity` = the upper-case pino label (ERROR, WARN, …);
 *   - the text under `message`, not pino's default `msg`;
 *   - fields like `alert` passed through at the top level.
 */

import { describe, it, expect } from 'vitest';
import { pino, type Logger } from 'pino';
import { Writable } from 'node:stream';

import { loggerOptions } from '../src/lib/logger.js';

function capture(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(String(chunk));
      cb();
    },
  });
  return { log: pino({ ...loggerOptions, level: 'trace' }, sink), lines };
}

describe('log line shape (read by Cloud Logging and by Azure KQL alerts)', () => {
  it('is one JSON object per line with severity, message and top-level fields', () => {
    const { log, lines } = capture();
    log.error({ alert: 'recaptcha_broken', status: 400 }, 'reCAPTCHA key rejected');
    expect(lines).toHaveLength(1);
    expect(lines[0]!.trimEnd().includes('\n')).toBe(false);
    const line = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(line).toMatchObject({ severity: 'ERROR', message: 'reCAPTCHA key rejected', alert: 'recaptcha_broken', status: 400 });
    expect(line).not.toHaveProperty('msg');
    expect(line).not.toHaveProperty('level');
    expect(typeof line.time).toBe('string');
  });

  it('maps every pino level to the upper-case label the alerts filter on', () => {
    const { log, lines } = capture();
    log.trace('t');
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    log.fatal('f');
    expect(lines.map((l) => (JSON.parse(l) as { severity: string }).severity)).toEqual([
      'TRACE',
      'DEBUG',
      'INFO',
      'WARN',
      'ERROR',
      'FATAL',
    ]);
  });

  it('serializes an error under `err` with its message and stack', () => {
    const { log, lines } = capture();
    log.error({ err: new Error('boom') }, 'failed');
    const line = JSON.parse(lines[0]!) as { err: { message: string; stack: string } };
    expect(line.err.message).toBe('boom');
    expect(line.err.stack).toContain('boom');
  });
});
