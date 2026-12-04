const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, loadFresh } = require('./helpers');

stubModule('workers/syncLastServedWorker', { LAST_SYNC_OK_KEY: 'last_sync_ok' });
let s3On = true;
stubModule('workers/s3Worker', { getS3Worker: () => ({ isOn: async () => s3On }) });

const { classifyPlayerAnswer, checkPlayback } = loadFresh('utils/playerCheck');
const { getCleanupWorker, decideRejected } = loadFresh('workers/cleanupWorker');

const CID = 'QmTNCa3wGHPerwUZzAhrc6xrz3YVvXGfp6mX7sCX8a7fq1';
const NEW_CID = 'QmWaURuwV73mxGKNgfvM9qsj9RqcmvBNmBviRdhPUScSvU';
const PLACEHOLDER = 'https://play.3speak.tv/assets/story-expired-v2/manifest.m3u8';
const proxied = (cid) => `https://play.3speak.tv/hls?u=${encodeURIComponent(`https://hotipfs-3speak-1.b-cdn.net/ipfs/${cid}/manifest.m3u8`)}&s3=1`;

describe('classifyPlayerAnswer', () => {
  test('expired story placeholder', () => {
    const r = classifyPlayerAnswer({ success: true, status: 'published', isPlaceholder: true, storyExpired: true, videoUrl: PLACEHOLDER }, CID);
    assert.deepEqual(r, { verdict: 'placeholder', status: 'published', storyExpired: true });
  });

  test('plays this CID through the HLS proxy (URL-encoded)', () => {
    const r = classifyPlayerAnswer({ success: true, status: 'published', isPlaceholder: false, videoUrl: proxied(CID) }, CID);
    assert.equal(r.verdict, 'plays_this');
  });

  test('plays this CID in a fallback URL only', () => {
    const r = classifyPlayerAnswer({ success: true, isPlaceholder: false, videoUrl: proxied(NEW_CID), videoUrlFallback2: `https://ipfs.3speak.tv/ipfs/${CID}/manifest.m3u8` }, CID);
    assert.equal(r.verdict, 'plays_this');
  });

  test('plays another CID', () => {
    const r = classifyPlayerAnswer({ success: true, status: 'published', isPlaceholder: false, videoUrl: proxied(NEW_CID) }, CID);
    assert.equal(r.verdict, 'plays_other');
    assert.deepEqual(r.otherCids, [NEW_CID]);
  });

  test('a placeholder flag wins over unrelated CIDs, but never over this CID', () => {
    assert.equal(classifyPlayerAnswer({ success: true, isPlaceholder: true, videoUrl: proxied(CID) }, CID).verdict, 'plays_this');
  });

  test('failure or empty answers are unknown', () => {
    assert.equal(classifyPlayerAnswer({ success: false }, CID).verdict, 'unknown');
    assert.equal(classifyPlayerAnswer(null, CID).verdict, 'unknown');
    assert.equal(classifyPlayerAnswer({ success: true, isPlaceholder: false, videoUrl: 'https://example.com/x.m3u8' }, CID).verdict, 'unknown');
  });
});

describe('checkPlayback', () => {
  test('no owner/permlink: unknown, no request', async () => {
    let called = false;
    const r = await checkPlayback(null, 'x', CID, { get: async () => { called = true; } });
    assert.equal(r.verdict, 'unknown');
    assert.equal(called, false);
  });

  test('asks /api/embed with owner/permlink', async () => {
    let url;
    await checkPlayback('dilshadi4', 'f8qeyfra', CID, { baseUrl: 'https://player.test/', get: async (u) => { url = u; return { status: 200, data: { success: true, isPlaceholder: true, storyExpired: true } }; } });
    assert.equal(url, 'https://player.test/api/embed?v=dilshadi4/f8qeyfra');
  });

  test('HTTP error and network error are unknown', async () => {
    assert.equal((await checkPlayback('a', 'b', CID, { get: async () => ({ status: 502, data: '<html>' }) })).verdict, 'unknown');
    assert.equal((await checkPlayback('a', 'b', CID, { get: async () => { throw new Error('ETIMEDOUT'); } })).verdict, 'unknown');
  });
});

describe('decideRejected', () => {
  const none = () => null;
  test('expired story: unpin', () => assert.equal(decideRejected({ verdict: 'placeholder', status: 'published', storyExpired: true }, none).unpin, true));
  test('failed encode: unpin', () => assert.equal(decideRejected({ verdict: 'placeholder', status: 'failed' }, none).unpin, true));
  test('still processing: keep', () => assert.equal(decideRejected({ verdict: 'placeholder', status: 'processing' }, none).unpin, false));
  test('player still plays it: keep', () => assert.equal(decideRejected({ verdict: 'plays_this' }, none).unpin, false));
  test('unknown: keep', () => assert.equal(decideRejected({ verdict: 'unknown', reason: 'x' }, none).unpin, false));
  test('replaced by a CID copied to S3: unpin', () => {
    assert.equal(decideRejected({ verdict: 'plays_other', otherCids: [NEW_CID] }, () => 'copied').unpin, true);
    assert.equal(decideRejected({ verdict: 'plays_other', otherCids: [NEW_CID] }, () => 'archived').unpin, true);
  });
  test('replaced by a CID not yet safe in S3 (or not tracked here): keep', () => {
    assert.equal(decideRejected({ verdict: 'plays_other', otherCids: [NEW_CID] }, () => 'failed').unpin, false);
    assert.equal(decideRejected({ verdict: 'plays_other', otherCids: [NEW_CID] }, none).unpin, false);
  });
});

describe('unpinDeadRejectedContent', () => {
  let worker, removed, updates, pins, answers;

  beforeEach(() => {
    s3On = true;
    removed = [];
    updates = [];
    worker = getCleanupWorker();
    worker.unpinRejected = true;
    pins = [
      { cid: 'QmStory', owner: 'a', permlink: 'story', s3_error_code: 'not_ready', size_bytes: 10 },
      { cid: 'QmBusy', owner: 'b', permlink: 'busy', s3_error_code: 'not_ready', size_bytes: 20 },
      { cid: 'QmOld', owner: 'c', permlink: 'reup', s3_error_code: 'not_in_mongo', size_bytes: 40 },
      { cid: 'QmOrphan', owner: null, permlink: null, s3_error_code: 'not_in_mongo', size_bytes: 80 }
    ];
    answers = {
      'a/story': { verdict: 'placeholder', status: 'published', storyExpired: true },
      'b/busy': { verdict: 'placeholder', status: 'processing' },
      'c/reup': { verdict: 'plays_other', otherCids: [NEW_CID] }
    };
    worker.db = {
      getRejectedPinsForCleanup: async () => pins,
      getPin: async (cid) => (cid === NEW_CID ? { cid, s3_state: 'copied' } : null),
      updatePin: async (cid, u) => updates.push([cid, u])
    };
    worker.ipfs = { pinRm: async (cid) => removed.push(cid) };
    worker.mongo = { getVideoMetadata: async () => null };
    worker.checkPlayback = async (owner, permlink) => answers[`${owner}/${permlink}`] || { verdict: 'unknown', reason: 'no owner/permlink' };
  });

  test('unpins only what the player confirms is dead', async () => {
    const r = await worker.unpinDeadRejectedContent();
    assert.deepEqual(removed, ['QmStory', 'QmOld']);
    assert.equal(r.unpinned, 2);
    assert.equal(r.kept, 2);
    assert.equal(r.bytesFreed, 50);
    assert.equal(updates.length, 2);
    assert.equal(updates[0][1].unpinned, 1);
    assert.match(updates[0][1].notes, /expired story/);
  });

  test('dry run unpins nothing', async () => {
    const r = await worker.unpinDeadRejectedContent({ dryRun: true });
    assert.deepEqual(removed, []);
    assert.deepEqual(updates, []);
    assert.equal(r.unpinned, 2);
  });

  test('a pin without owner/permlink is looked up in Mongo', async () => {
    worker.mongo = { getVideoMetadata: async (cid) => (cid === 'QmOrphan' ? { owner: 'd', permlink: 'found', manifest_cid: cid } : null) };
    answers['d/found'] = { verdict: 'placeholder', status: 'published', storyExpired: true };
    await worker.unpinDeadRejectedContent();
    assert.ok(removed.includes('QmOrphan'));
  });

  test('a Mongo error keeps the pin', async () => {
    worker.mongo = { getVideoMetadata: async () => { throw new Error('down'); } };
    const r = await worker.unpinDeadRejectedContent();
    assert.ok(!removed.includes('QmOrphan'));
    assert.equal(r.errors.length, 0);
  });

  test('an unpin failure is reported and the pin is not marked unpinned', async () => {
    worker.ipfs.pinRm = async (cid) => { if (cid === 'QmStory') throw new Error('lock'); removed.push(cid); };
    const r = await worker.unpinDeadRejectedContent();
    assert.equal(r.errors.length, 1);
    assert.ok(!updates.some(([cid]) => cid === 'QmStory'));
  });

  test('off when disabled or when the target is not S3', async () => {
    worker.unpinRejected = false;
    assert.equal((await worker.unpinDeadRejectedContent()).unpinned, 0);
    worker.unpinRejected = true;
    s3On = false;
    assert.equal((await worker.unpinDeadRejectedContent()).unpinned, 0);
    assert.deepEqual(removed, []);
  });
});
