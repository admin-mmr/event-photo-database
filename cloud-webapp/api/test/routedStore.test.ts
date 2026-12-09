import { describe, it, expect } from 'vitest';

import { routeByBucket } from '../src/lib/storage/routedStore.js';
import { fakeObjectStore } from './helpers/fakeObjectStore.js';

describe('routeByBucket (D11: two Azure storage accounts)', () => {
  it('sends each bucket to its account and the rest to the fallback', async () => {
    const deriv = fakeObjectStore();
    const staging = fakeObjectStore();
    const store = routeByBucket({ staging: staging, uploads: staging }, deriv);

    await store.write('derivatives', 'photos/web/p1', Buffer.from('w'), { contentType: 'image/jpeg' });
    await store.write('staging', 'e1/a.jpg', Buffer.from('s'), { contentType: 'image/jpeg' });
    await store.write('uploads', 'u/selfie.jpg', Buffer.from('u'), { contentType: 'image/jpeg' });

    expect(await deriv.head('derivatives', 'photos/web/p1')).not.toBeNull();
    expect(await deriv.head('staging', 'e1/a.jpg')).toBeNull();
    expect(await staging.head('staging', 'e1/a.jpg')).not.toBeNull();
    expect(await staging.head('uploads', 'u/selfie.jpg')).not.toBeNull();
    expect((await store.list('staging', { prefix: 'e1/' })).map((o) => o.key)).toEqual(['e1/a.jpg']);
    await store.remove('uploads', 'u/selfie.jpg');
    expect(await staging.head('uploads', 'u/selfie.jpg')).toBeNull();
  });

  it('refuses stores that disagree on computesMd5 (one flag for the whole store)', () => {
    const a = fakeObjectStore();
    const b = Object.assign(fakeObjectStore(), { computesMd5: false });
    expect(() => routeByBucket({ staging: b }, a)).toThrow(/computesMd5/);
  });
});
