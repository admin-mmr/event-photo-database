import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * driveFetch's FRESH TOKEN defence: every attempt sends the live token for the
 * caller's identity, and a 401 refreshes once and retries. On 2026-11-29 the
 * NYC Marathon's managed-folder rebuild died with "Drive walk 401" because it
 * held one token for a walk that outlived it.
 */

const cred = vi.hoisted(() => ({
  live: new Map<string, string>(),
  invalidated: [] as string[],
}));

vi.mock('../src/lib/googleCredentials.js', () => ({
  currentDwdToken: async (t: string) => cred.live.get(t) ?? t,
  invalidateDwdToken: (t: string) => {
    if (!t.startsWith('dwd-')) return false;
    cred.invalidated.push(t);
    cred.live.set(t, `${t}-refreshed`);
    return true;
  },
}));

vi.mock('../src/lib/logger.js', () => ({
  logger: { info() {}, warn() {}, error() {}, debug() {} },
}));

process.env.DRIVE_MIN_INTERVAL_MS = '0';
const { driveFetch, __resetDrivePacing } = await import('../src/services/driveRateLimit.js');

const sentAuth: string[] = [];
function stubFetch(statusFor: (auth: string) => number) {
  globalThis.fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get('authorization') ?? '';
    sentAuth.push(auth);
    return new Response('{}', { status: statusFor(auth) });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  cred.live.clear();
  cred.invalidated.length = 0;
  sentAuth.length = 0;
  __resetDrivePacing();
});

describe('driveFetch token handling', () => {
  it('sends the live token in place of a superseded one the caller is still holding', async () => {
    cred.live.set('dwd-old', 'dwd-new');
    stubFetch(() => 200);
    const res = await driveFetch('https://drive/x', { headers: { Authorization: 'Bearer dwd-old' } });
    expect(res.status).toBe(200);
    expect(sentAuth).toEqual(['Bearer dwd-new']);
  });

  it('refreshes once on a 401 and retries with the new token', async () => {
    stubFetch((auth) => (auth === 'Bearer dwd-a' ? 401 : 200));
    const res = await driveFetch('https://drive/x', { headers: { Authorization: 'Bearer dwd-a' } });
    expect(res.status).toBe(200);
    expect(cred.invalidated).toEqual(['dwd-a']);
    expect(sentAuth).toEqual(['Bearer dwd-a', 'Bearer dwd-a-refreshed']);
  });

  it('returns a second 401 to the caller instead of looping', async () => {
    stubFetch(() => 401);
    const res = await driveFetch('https://drive/x', { headers: { Authorization: 'Bearer dwd-a' } });
    expect(res.status).toBe(401);
    expect(sentAuth).toHaveLength(2);
  });

  it('does not retry a 401 for a token it cannot refresh', async () => {
    stubFetch(() => 401);
    const res = await driveFetch('https://drive/x', { headers: { Authorization: 'Bearer foreign' } });
    expect(res.status).toBe(401);
    expect(sentAuth).toEqual(['Bearer foreign']);
  });

  it('passes a request without a bearer token through untouched', async () => {
    stubFetch(() => 200);
    const init: RequestInit = { method: 'GET' };
    await driveFetch('https://drive/x', init);
    expect(sentAuth).toEqual(['']);
  });
});

describe('driveFetch header shape', () => {
  it('hands the caller its own init object when the token is already live', async () => {
    const seen: RequestInit[] = [];
    globalThis.fetch = vi.fn(async (_u: string, init: RequestInit) => {
      seen.push(init);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const init: RequestInit = { headers: { Authorization: 'Bearer dwd-live', 'X-Other': '1' } };
    await driveFetch('https://drive/x', init);
    expect(seen[0]).toBe(init);
  });

  it('keeps a plain-object header map plain when it swaps the token', async () => {
    cred.live.set('dwd-old', 'dwd-new');
    const seen: RequestInit[] = [];
    globalThis.fetch = vi.fn(async (_u: string, init: RequestInit) => {
      seen.push(init);
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    await driveFetch('https://drive/x', { headers: { Authorization: 'Bearer dwd-old', 'X-Other': '1' } });
    expect(seen[0]!.headers).toEqual({ Authorization: 'Bearer dwd-new', 'X-Other': '1' });
  });
});
