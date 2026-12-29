const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, loadFresh, fakeRes, routeHandler } = require('./helpers');

let pin, ready, unpinned, forced;
stubModule('utils/database', { getDatabase: () => ({ getPin: async () => pin, updatePin: async () => {} }) });
stubModule('utils/ipfs', { getIPFSClient: () => ({ pinRm: async (cid) => { unpinned.push(cid); } }) });
stubModule('workers/s3Worker', { getS3Worker: () => ({
  isOn: async () => true,
  checkBeforeUnpin: async (_, opts) => { forced = opts.force; return ready(); },
  archiveAfterUnpin: async () => true,
}) });
const router = loadFresh('routes/api');

const unpin = async () => {
  const res = fakeRes();
  await routeHandler(router, 'post', '/pins/remove')({ body: { cid: 'QmX' } }, res);
  return res;
};
beforeEach(() => { pin = { cid: 'QmX', s3_state: 'copied' }; unpinned = []; });

test('manual unpin goes ahead when every post is in S3', async () => {
  ready = () => ({ ok: true });
  assert.equal((await unpin()).statusCode, 200);
  assert.deepEqual([unpinned, forced], [['QmX'], true]);
});

test('manual unpin keeps the file when a repost is not covered or the migrator is down', async () => {
  ready = () => ({ ok: false, reason: 'a newer post of the same file has no S3 link yet' });
  const res = await unpin();
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /newer post/);
  ready = () => { throw new Error('migrator unreachable'); };
  assert.equal((await unpin()).statusCode, 503);
  assert.deepEqual(unpinned, []);
});
