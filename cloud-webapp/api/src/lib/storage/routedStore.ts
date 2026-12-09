/**
 * routedStore.ts — one ObjectStore over several Azure storage accounts (D11).
 *
 * On GCP every bucket lives in one project and one client serves them all. On
 * Azure, CORS, soft delete and the lifecycle policy are PER ACCOUNT, so D11
 * splits the three containers across two accounts: `derivatives` (soft delete
 * off, Cool/Cold tiering) and `staging` + `uploads` (soft delete on, delete
 * rules). Every ObjectStore method takes the bucket first, so routing is just
 * "pick the store for this bucket"; callers keep passing bucket names exactly
 * as they do on GCP.
 */

import type { ObjectStore } from './types.js';

export function routeByBucket(
  routes: Readonly<Record<string, ObjectStore>>,
  fallback: ObjectStore,
): ObjectStore {
  const pick = (bucket: string): ObjectStore => routes[bucket] ?? fallback;
  const all = [fallback, ...Object.values(routes)];
  if (all.some((s) => s.computesMd5 !== fallback.computesMd5)) {
    // `computesMd5` is one flag for the whole store, read by the upload worker.
    throw new Error('routeByBucket: every routed store must agree on computesMd5');
  }
  return {
    computesMd5: fallback.computesMd5,
    signReadUrl: (b, k, o) => pick(b).signReadUrl(b, k, o),
    write: (b, k, body, o) => pick(b).write(b, k, body, o),
    read: (b, k, r) => pick(b).read(b, k, r),
    head: (b, k) => pick(b).head(b, k),
    remove: (b, k) => pick(b).remove(b, k),
    recordMd5: (b, k, md5) => pick(b).recordMd5(b, k, md5),
    list: (b, o) => pick(b).list(b, o),
    createUploadSession: (b, k, o) => pick(b).createUploadSession(b, k, o),
  };
}
