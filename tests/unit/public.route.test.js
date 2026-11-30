const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, loadFresh, fakeRes, routeHandler } = require('./helpers');

// GET /api/public/cid/:cid is what third-party apps call to ask "is this a
// 3Speak video?". Its shape and failure modes are pinned down here.

let state;
stubModule('utils/mongo', {
  getMongoDBClient: () => ({
    validateCID: async cid => {
      state.calls.push(cid);
      if (state.error) throw state.error;
      return state.known.has(cid);
    },
    disconnect: async () => { state.disconnects++; }
  })
});

const router = loadFresh('routes/public');
const check = routeHandler(router, 'get', '/cid/:cid');

const V0 = 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG';
const V1 = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

function res() {
  const r = fakeRes();
  r.headers = {};
  r.set = (k, v) => { r.headers[k] = v; return r; };
  return r;
}

beforeEach(() => {
  state = { known: new Set([V0]), calls: [], error: null, disconnects: 0 };
  router._cache.clear();
  delete process.env.NODE_TYPE;
});

describe('GET /api/public/cid/:cid', () => {
  test('known video -> valid true', async () => {
    const r = res();
    await check({ params: { cid: V0 } }, r);
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.body, { cid: V0, valid: true });
    assert.equal(state.disconnects, 0, 'must not close the shared Mongo client');
  });

  test('unknown CIDv1 -> valid false', async () => {
    const r = res();
    await check({ params: { cid: V1 } }, r);
    assert.deepEqual(r.body, { cid: V1, valid: false });
  });

  test('garbage and regex-looking input is refused before Mongo', async () => {
    for (const cid of ['', 'hello', '.*', `${V0}|.*`, 'Qm' + '0'.repeat(44)]) {
      const r = res();
      await check({ params: { cid } }, r);
      assert.equal(r.statusCode, 400, cid);
    }
    assert.equal(state.calls.length, 0);
  });

  test('Mongo outage -> 503, not "invalid", and not cached', async () => {
    state.error = new Error('down');
    const r = res();
    await check({ params: { cid: V0 } }, r);
    assert.equal(r.statusCode, 503);
    state.error = null;
    const r2 = res();
    await check({ params: { cid: V0 } }, r2);
    assert.equal(r2.body.valid, true);
  });

  test('repeat lookups come from cache', async () => {
    await check({ params: { cid: V0 } }, res());
    await check({ params: { cid: V0 } }, res());
    assert.equal(state.calls.length, 1);
  });

  test('community nodes refuse', async () => {
    process.env.NODE_TYPE = 'community';
    const r = res();
    await check({ params: { cid: V0 } }, r);
    assert.equal(r.statusCode, 503);
  });
});

describe('CORS for websites and desktop apps', () => {
  const cors = router.stack.find(l => !l.route).handle;

  function run(req) {
    const r = res();
    r.vary = h => { r.headers.Vary = h; return r; };
    r.sendStatus = code => { r.statusCode = code; return r; };
    let nexted = false;
    cors({ method: 'GET', get: h => (req.headers || {})[h.toLowerCase()], ...req }, r, () => { nexted = true; });
    return { r, nexted };
  }

  test('preflight from Electron (Origin: null) allows the headers it asks for', () => {
    const { r, nexted } = run({
      method: 'OPTIONS',
      headers: { origin: 'null', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization, x-app-version' }
    });
    assert.equal(nexted, false);
    assert.equal(r.statusCode, 204);
    assert.equal(r.headers['Access-Control-Allow-Origin'], '*');
    assert.equal(r.headers['Access-Control-Allow-Headers'], 'authorization, x-app-version');
    assert.equal(r.headers['Access-Control-Max-Age'], '86400');
  });

  test('GET exposes rate-limit headers and continues to the route', () => {
    const { r, nexted } = run({ headers: { origin: 'tauri://localhost' } });
    assert.equal(nexted, true);
    assert.equal(r.headers['Access-Control-Allow-Origin'], '*');
    assert.match(r.headers['Access-Control-Expose-Headers'], /RateLimit-Remaining/);
    assert.match(r.headers['Access-Control-Expose-Headers'], /Retry-After/);
  });
});
