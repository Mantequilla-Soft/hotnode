const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ejs = require('ejs');
const sqlite3 = require('sqlite3');
require('./helpers');
const { Database } = require('../../utils/database');
const { schema } = require('../../scripts/initDatabase');
const { s3FilterSql, rejectionLabel, REPLACED_BY_SQL } = require('../../utils/s3Labels');

describe('rejectionLabel', () => {
  const label = (pin) => rejectionLabel(pin).label;
  test('uses what cleanup recorded', () => {
    assert.equal(label({ s3_error_code: 'not_in_mongo', notes: 'Unpinned (rejected by migrator): replaced: post plays QmX (copied to S3)' }), 'replaced by newer file');
    assert.equal(label({ s3_error_code: 'not_ready', notes: 'Unpinned (rejected by migrator): expired story (player shows the placeholder)' }), 'expired story');
    assert.equal(label({ s3_error_code: 'not_ready', notes: 'Unpinned (rejected by migrator): encoding failed (player shows the placeholder)' }), 'encoding failed');
  });
  test('ignores an old failure message that mentions the same words', () => {
    for (const text of ['encoding failed while reading source', 'expired story', 'replaced: post plays QmX']) {
      assert.equal(label({ s3_error_code: 'not_in_mongo', notes: `S3 copy failed: unknown: ${text}` }), 'file not in Mongo');
    }
  });
  test('a newer pin alone does not claim what the player plays', () => {
    const { detail } = rejectionLabel({ s3_error_code: 'not_in_mongo', replaced_by: 'QmNew' });
    assert.match(detail, /QmNew/);
    assert.doesNotMatch(detail, /play/);
  });
  test('claims no more than is known for a pin still here', () => {
    assert.equal(label({ s3_error_code: 'not_in_mongo', replaced_by: 'QmNew' }), 'replaced by newer file');
    assert.equal(label({ s3_error_code: 'not_in_mongo' }), 'file not in Mongo');
    assert.equal(label({ s3_error_code: 'not_ready' }), 'not ready');
    assert.equal(label({ s3_error_code: 'conflict' }), 'conflict: needs a look');
    assert.equal(label({ s3_error_code: 'new_code' }), 'new_code');
    assert.equal(label({}), 'unknown reason');
  });
  test('the badge renders it, escaped', async () => {
    const html = await ejs.renderFile(path.join(__dirname, '../../views/partials/s3state.ejs'),
      { pin: { s3_state: 'rejected', s3_error_code: 'conflict', s3_error: '<b>x</b>' }, rejectionLabel });
    assert.match(html, /not copied: conflict: needs a look/);
    assert.doesNotMatch(html, /<b>/);
  });
});

describe('pins queries', () => {
  let db;
  beforeEach(async () => {
    db = new Database();
    db.db = new sqlite3.Database(':memory:');
    await new Promise((ok, no) => db.db.exec(schema, (e) => (e ? no(e) : ok())));
    const add = (cid, day, state, unpinned, permlink) => db.run(
      'INSERT INTO pins (cid, added_at, status, s3_state, unpinned, owner, permlink) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [cid, `2026-12-0${day} 00:00:00`, 'valid', state, unpinned, 'bob', permlink]);
    await add('old', 1, 'rejected', 0, 'v1');
    await add('new', 2, 'copied', 0, 'v1');
    await add('gone', 3, 'rejected', 1, 'v2');
    await add('arch', 4, 'archived', 1, 'v3');
    await add('fresh', 5, null, 0, 'v4');
  });
  afterEach(() => new Promise((r) => db.db.close(r)));

  test('filters', async () => {
    const cids = async (s3) => {
      const f = s3FilterSql(s3);
      return (await db.all(`SELECT cid FROM pins WHERE 1=1${f.sql} ORDER BY added_at`, f.params)).map((p) => p.cid);
    };
    assert.deepEqual(await cids('in_s3'), ['new', 'arch']);
    assert.deepEqual(await cids('copied'), ['new']);
    assert.deepEqual(await cids('rejected'), ['old', 'gone']);
    assert.deepEqual(await cids('rejected_held'), ['old']);
    assert.deepEqual(await cids('none'), ['fresh']);
    assert.deepEqual(await cids("x' OR 1=1 --"), []);
    assert.equal((await cids(undefined)).length, 5);
  });
  test('replaced_by is the newer file, for rejected pins only', async () => {
    const rows = await db.all(`SELECT *, ${REPLACED_BY_SQL} FROM pins ORDER BY added_at`);
    assert.deepEqual(rows.map((r) => r.replaced_by), ['new', null, null, null, null]);
  });
  test('replaced_by includes a newer file that was itself rejected', async () => {
    await db.run("UPDATE pins SET s3_state = 'rejected', s3_error_code = 'conflict' WHERE cid = 'new'");
    assert.equal((await db.get(`SELECT ${REPLACED_BY_SQL} FROM pins WHERE cid = 'old'`)).replaced_by, 'new');
  });
  test('stats count held rejections apart from all of them', async () => {
    const s = await db.getPinStats();
    assert.deepEqual([s.s3_rejected, s.s3_rejected_held], [2, 1]);
  });
});
