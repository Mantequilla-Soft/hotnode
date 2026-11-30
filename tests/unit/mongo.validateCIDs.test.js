const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { loadFresh } = require('./helpers');

// validateCIDs runs on every validator pass and behind the public batch API.
// It must answer from exact/indexed queries only: never one joined `(a|b)`
// regex (full index walk) and never user input unescaped in a pattern.

const config = loadFresh('utils/config');
const { MongoDBClient } = loadFresh('utils/mongo');

function fakeClient({ legacy = [], embed = [] }) {
  const seen = { legacyFilters: [], embedFilters: [] };
  const match = (doc, filter) => filter.video_v2.$in.some(p => (p instanceof RegExp ? p.test(doc.video_v2) : p === doc.video_v2));
  const db = {
    collection: name => name === config.mongodb.collection_legacy
      ? { findOne: async f => { seen.legacyFilters.push(f); return legacy.find(d => match(d, f)) || null; } }
      : { find: f => { seen.embedFilters.push(f); return { toArray: async () => embed.filter(d => f.manifest_cid.$in.includes(d.manifest_cid)) }; } }
  };
  const c = new MongoDBClient();
  c.db = db; c.connected = true;
  return { c, seen };
}

describe('MongoDBClient.validateCIDs', () => {
  test('finds CIDs in either collection, in input order', async () => {
    const { c } = fakeClient({
      legacy: [{ video_v2: 'ipfs://QmLegacy/manifest.m3u8' }, { video_v2: 'ipfs://QmBare' }],
      embed: [{ manifest_cid: 'QmEmbed' }]
    });
    const r = await c.validateCIDs(['QmEmbed', 'QmLegacy', 'QmBare', 'QmNope']);
    assert.deepEqual(r, [
      { cid: 'QmEmbed', valid: true },
      { cid: 'QmLegacy', valid: true },
      { cid: 'QmBare', valid: true },
      { cid: 'QmNope', valid: false }
    ]);
  });

  test('a CID that only prefixes another is not a match', async () => {
    const { c } = fakeClient({ legacy: [{ video_v2: 'ipfs://QmAbcdef/manifest.m3u8' }] });
    const [r] = await c.validateCIDs(['QmAbc']);
    assert.equal(r.valid, false);
  });

  test('regex metacharacters in input are escaped, not interpreted', async () => {
    const { c, seen } = fakeClient({ legacy: [{ video_v2: 'ipfs://QmReal/manifest.m3u8' }] });
    const r = await c.validateCIDs(['.*', 'Qm.*|x']);
    assert.ok(r.every(x => x.valid === false));
    for (const f of seen.legacyFilters) {
      const re = f.video_v2.$in.find(p => p instanceof RegExp);
      assert.ok(!re.source.includes('|') || re.source.includes('\\|'), re.source);
    }
  });

  test('legacy lookups skip CIDs already found in embed-video', async () => {
    const { c, seen } = fakeClient({ embed: [{ manifest_cid: 'QmEmbed' }] });
    await c.validateCIDs(['QmEmbed', 'QmOther']);
    assert.equal(seen.legacyFilters.length, 1);
    assert.equal(seen.embedFilters.length, 1);
  });
});
