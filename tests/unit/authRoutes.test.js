const { test } = require('node:test');
const assert = require('node:assert/strict');
require('./helpers');

// SECURITY (2026-12-30): an attacker read the logs and events and posted Discord tests
// without logging in. Every write route and the log/event routes must need the admin login;
// only the public CID checks and the login itself stay open.
const api = require('../../routes/api');
const admin = require('../../routes/admin');

const PUBLIC_WRITES = new Set(['POST /validate/cid/:cid', 'POST /validate/batch', 'POST /auth/verify', 'POST /auth/logout']);
const PRIVATE_READS = ['/events', '/gc/logs', '/logs/recent'];

const routes = (router) => router.stack.filter((l) => l.route).flatMap((l) =>
  Object.keys(l.route.methods).map((m) => ({ key: `${m.toUpperCase()} ${l.route.path}`, method: m, handlers: l.route.stack.map((s) => s.name) })));

test('every write route needs the admin login, except the public CID checks and the login', () => {
  for (const r of [...routes(api), ...routes(admin)]) {
    if (r.method === 'get' || PUBLIC_WRITES.has(r.key)) continue;
    assert.ok(r.handlers.includes('requireAuth'), `${r.key} has no requireAuth`);
  }
});

test('logs and events need the admin login', () => {
  const byKey = new Map(routes(api).map((r) => [r.key, r]));
  for (const p of PRIVATE_READS) {
    const r = byKey.get(`GET ${p}`);
    assert.ok(r, `GET ${p} missing`);
    assert.equal(r.handlers[0], 'requireAuth', `GET ${p} is open`);
  }
});
