'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createQueries } = require('../../src/persistence/queries');

function queryResult(result) {
  return {
    select() { return this; },
    order() { return this; },
    range() { return Promise.resolve(result); },
  };
}

test('/scan falls back to the base digest while PostgREST lacks the revision table in its schema cache', async () => {
  const db = {
    from(table) {
      if (table === 'scan_digests') {
        return queryResult({ data: [{ scan_date: '2026-12-09', text: 'digest initial' }], error: null });
      }
      if (table === 'scan_digest_revisions') {
        return queryResult({ data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.scan_digest_revisions' in the schema cache" } });
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  };

  const result = await createQueries(db).latestDigest();
  assert.deepEqual(result, { scanDate: '2026-12-09', text: 'digest initial' });
});

test('/scan does not hide unrelated digest revision database errors', async () => {
  const db = {
    from(table) {
      if (table === 'scan_digests') {
        return queryResult({ data: [{ scan_date: '2026-12-09', text: 'digest initial' }], error: null });
      }
      if (table === 'scan_digest_revisions') {
        return queryResult({ data: null, error: { code: '42501', message: 'permission denied' } });
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  };

  await assert.rejects(createQueries(db).latestDigest(), /permission denied/);
});
