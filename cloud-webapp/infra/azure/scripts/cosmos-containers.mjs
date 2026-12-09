#!/usr/bin/env node
/**
 * cosmos-containers.mjs — print the Cosmos containers bootstrap.sh creates, one
 * per line: "<name> <partitionKeyPath> <on|off>" (container TTL).
 *
 * Read straight from `api/src/lib/db/cosmosDb.ts` (PARTITION_KEYS, TTL_FIELDS),
 * so the infra can never disagree with the adapter about which containers exist,
 * how they are partitioned (fixed at creation), or which ones expire. The api's
 * own test pins PARTITION_KEYS as the complete list of collections.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../../../api/src/lib/db/cosmosDb.ts');
const src = readFileSync(SRC, 'utf8');

function block(name) {
  const m = new RegExp(`export const ${name}[^=]*=\\s*\\{([\\s\\S]*?)\\n\\};`).exec(src);
  if (!m) throw new Error(`${name} not found in ${SRC}`);
  const out = {};
  for (const line of m[1].split('\n')) {
    const kv = /^\s*([A-Za-z_]+):\s*'([^']+)'/.exec(line);
    if (kv) out[kv[1]] = kv[2];
  }
  return out;
}

const pks = block('PARTITION_KEYS');
const ttl = block('TTL_FIELDS');
for (const c of Object.keys(ttl)) {
  if (!(c in pks)) throw new Error(`TTL_FIELDS names ${c}, which PARTITION_KEYS does not`);
}
if ('find_me_uploads' in ttl) throw new Error('find_me_uploads must never have a TTL');
if (Object.keys(pks).length < 15) throw new Error('PARTITION_KEYS parse looks wrong');
for (const [name, pk] of Object.entries(pks)) {
  process.stdout.write(`${name} ${pk} ${name in ttl ? 'on' : 'off'}\n`);
}
