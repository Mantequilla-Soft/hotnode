const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { stubModule, loadFresh } = require('./helpers');

stubModule('workers/syncLastServedWorker', { LAST_SYNC_OK_KEY: 'last_sync_ok' });
let s3;
stubModule('workers/s3Worker', { getS3Worker: () => s3 });
const { getCleanupWorker } = loadFresh('workers/cleanupWorker');
const { getDiscordNotifier } = loadFresh('utils/discord');

// StorageMax is 100 bytes, so bytes and percent are the same number.
let worker, repoSize, removed, alerts, events, query, pins, archived, stats;

beforeEach(() => {
  repoSize = 52;
  removed = []; alerts = []; events = []; archived = []; query = null; stats = null;
  pins = [1, 2, 3, 4, 5].map((n) => ({ cid: `Qm${n}`, size_bytes: 3 }));
  s3 = {
    on: true,
    isOn: async () => s3.on,
    checkBeforeUnpin: async () => ({ ok: true }),
    archiveAfterUnpin: async (cid) => archived.push(cid)
  };
  worker = getCleanupWorker();
  worker.dormantAfterDays = 7;
  worker.db = {
    config: { last_sync_ok: new Date().toISOString() },
    async getConfig(k) { return this.config[k] ?? null; },
    async setConfig(k, v) { this.config[k] = v; },
    async getDormantPinsForCleanup(...args) { query = args; return pins; },
    async updatePin() {},
    async insertGCLog() {},
    async logEvent(e) { events.push(e); },
    async updateCleanupStats(day, s) { stats = s; }
  };
  worker.ipfs = {
    pinned: 0,
    async repoStat() { return { RepoSize: String(repoSize), StorageMax: '100' }; },
    async pinRm(cid) { removed.push(cid); this.pinned += pins.find((p) => p.cid === cid).size_bytes || 3; },
    async getCIDSize() { return 0; },
    async repoGC() { repoSize -= this.pinned; this.pinned = 0; }
  };
  worker.discord = { notifyGCComplete: async () => {}, notifyEarlyRelease: async (r) => alerts.push(r) };
});

describe('releaseEarlyIfFull', () => {
  test('below the limit: nothing happens', async () => {
    repoSize = 49;
    const r = await worker.releaseEarlyIfFull();
    assert.equal(r.triggered, false);
    assert.deepEqual([removed, alerts, events, query], [[], [], [], null]);
  });

  test('at the limit: triggers', async () => {
    repoSize = 50;
    assert.equal((await worker.releaseEarlyIfFull()).triggered, true);
  });

  test('releases in order and stops once the target is reached', async () => {
    const r = await worker.releaseEarlyIfFull();   // 52 -> 45: needs 7, so three pins of 3
    assert.deepEqual(removed, ['Qm1', 'Qm2', 'Qm3']);
    assert.deepEqual(archived, removed);
    assert.equal(r.percentBefore, 52);
    assert.equal(r.percentAfter, 43);
    assert.equal(alerts.length, 1);
    assert.equal(events[0].event_type, 'early_release');
    assert.equal(events[0].severity, 'info');
  });

  test('asks only for copied, dormant pins over the early minimum age', async () => {
    await worker.releaseEarlyIfFull();
    assert.deepEqual(query, [10, 7, { requireS3: true }]);
    worker.db.config.early_release_min_age_days = '14';
    repoSize = 60;
    await worker.releaseEarlyIfFull();
    assert.equal(query[0], 14);
  });

  test('a pin the migrator does not confirm stays and does not count', async () => {
    s3.checkBeforeUnpin = async (p) => (p.cid === 'Qm1' ? { ok: false, reason: 'no' } : { ok: true });
    await worker.releaseEarlyIfFull();
    assert.deepEqual(removed, ['Qm2', 'Qm3', 'Qm4']);
  });

  test('not enough eligible videos: warns that it is still full', async () => {
    pins = pins.slice(0, 0);
    const r = await worker.releaseEarlyIfFull();
    assert.equal(r.percentAfter, 52);
    assert.equal(r.gcRuns, 0);
    assert.equal(alerts.length, 1);
    assert.equal(events[0].severity, 'warning');
  });

  test('supernode target or stale view data: releases nothing, but alerts', async () => {
    s3.on = false;
    assert.match((await worker.releaseEarlyIfFull()).errors[0], /S3 migration target/);
    s3.on = true;
    worker.db.config.last_sync_ok = null;
    assert.match((await worker.releaseEarlyIfFull()).errors[0], /last-served sync/);
    assert.deepEqual(removed, []);
    assert.equal(alerts.length, 2);
  });

  test('failures are reported, never thrown', async () => {
    worker.ipfs.repoGC = async () => { throw new Error('gc lock'); };
    worker.discord.notifyEarlyRelease = async () => { throw new Error('webhook'); };
    const r = await worker.releaseEarlyIfFull();
    assert.match(r.errors[0], /gc lock/);
    assert.equal(r.percentAfter, null);
    assert.equal(r.unpinned, 3);
    worker.ipfs.repoStat = async () => { throw new Error('down'); };
    assert.equal((await worker.releaseEarlyIfFull()).triggered, false);
  });
});

describe('a failed database write after an unpin', () => {
  beforeEach(() => { worker.db.updatePin = async () => { throw new Error('SQLITE_FULL'); }; });

  test('still counts: the release stops at the target, GC runs, the error shows', async () => {
    const r = await worker.releaseEarlyIfFull();
    assert.deepEqual(removed, ['Qm1', 'Qm2', 'Qm3']);
    assert.equal(r.unpinned, 3);
    assert.equal(r.bytesFreed, 9);
    assert.equal(r.gcRuns, 1);
    assert.equal(r.percentAfter, 43);
    assert.equal(r.errors.length, 3);
    assert.match(r.errors[0], /not recorded: SQLITE_FULL/);
    assert.deepEqual(archived, removed);
  });
});

describe('pins without a stored size', () => {
  beforeEach(() => { for (const p of pins) p.size_bytes = null; });

  test('the size is looked up, so the target still stops the release', async () => {
    worker.ipfs.getCIDSize = async () => 3;
    const r = await worker.releaseEarlyIfFull();
    assert.deepEqual(removed, ['Qm1', 'Qm2', 'Qm3']);
    assert.equal(r.bytesFreed, 9);
  });

  test('still unknown: kept and reported', async () => {
    const r = await worker.releaseEarlyIfFull();
    assert.deepEqual(removed, []);
    assert.equal(r.errors.length, 5);
    assert.match(r.errors[0], /size is unknown/);
  });

  test('the normal cleanup, which has no limit, unpins them as before', async () => {
    const r = await worker.unpinDormantPins(pins, { s3On: true });
    assert.equal(r.unpinned, 5);
  });
});

describe('usage that cannot be measured after the release', () => {
  const t = { early_release_percent: 50, early_release_min_age_days: 10, stop_percent: 80 };
  async function sent(percentAfter) {
    const d = getDiscordNotifier();
    let out;
    d.send = async (title, message, color, fields) => { out = { title, message, color, usage: fields[0].value }; };
    try {
      await d.notifyEarlyRelease({ percentBefore: 52, percentAfter, unpinned: 3, bytesFreed: 9, errors: [] }, t);
    } finally { delete d.send; }
    return out;
  }

  test('GC worked but the last reading failed: unknown, logged as a warning', async () => {
    const gc = worker.ipfs.repoGC.bind(worker.ipfs);
    const stat = worker.ipfs.repoStat;
    worker.ipfs.repoGC = async () => {
      await gc();
      worker.ipfs.repoStat = async () => { throw new Error('down'); };
    };
    const r = await worker.releaseEarlyIfFull();
    worker.ipfs.repoStat = stat;
    assert.equal(r.percentAfter, null);
    assert.equal(events[0].severity, 'warning');
    assert.match(events[0].message, /52% -> unknown/);
  });

  test('Discord says unknown, neither full nor fine', async () => {
    const m = await sent(null);
    assert.match(m.title, /Unknown/);
    assert.match(m.message, /could not be measured/);
    assert.doesNotMatch(m.message, /still/);
    assert.equal(m.usage, '52% → unknown');
    assert.match((await sent(51)).title, /Still Above/);
    assert.match((await sent(44)).title, /Limit Reached/);
  });
});

describe('run', () => {
  test('overlapping runs are one run; the next one is new, also after a failure', async () => {
    let runs = 0, finish;
    worker.runCleanup = () => { runs++; return new Promise((resolve, reject) => { finish = { resolve, reject }; }); };
    try {
      const a = worker.run();
      const b = worker.run();
      assert.equal(runs, 1);
      finish.resolve('summary');
      assert.deepEqual(await Promise.all([a, b]), ['summary', 'summary']);

      const c = worker.run();
      assert.equal(runs, 2);
      finish.reject(new Error('gc'));
      await assert.rejects(c, /gc/);

      const d = worker.run();
      assert.equal(runs, 3);
      finish.resolve();
      await d;
    } finally { delete worker.runCleanup; }
  });

  test('normal cleanup and GC are enough: no early release', async () => {
    worker.unpinDormantContent = async () => { worker.ipfs.pinned += 5; return { unpinned: 1, bytesFreed: 5, errors: [] }; };
    worker.cleanupInvalidContent = async () => ({ cleaned: 0, bytesFreed: 0, errors: [] });
    worker.unpinDeadRejectedContent = async () => ({ unpinned: 0, bytesFreed: 0, errors: [] });
    worker.checkOverduePins = async () => ({ overdue: 0 });
    try {
      const s = await worker.run();   // 52 -> 47 from the normal GC alone
      assert.equal(s.released_early, 0);
      assert.deepEqual(removed, []);
      assert.equal(stats.gc_runs, 1);
      assert.equal(alerts.length, 0);
    } finally {
      for (const m of ['unpinDormantContent', 'cleanupInvalidContent', 'unpinDeadRejectedContent', 'checkOverduePins']) delete worker[m];
    }
  });

  test('early release runs after the normal cleanup and is counted in the stats', async () => {
    worker.unpinDormantContent = async () => ({ unpinned: 1, bytesFreed: 5, errors: [] });
    worker.cleanupInvalidContent = async () => ({ cleaned: 0, bytesFreed: 0, errors: [] });
    worker.unpinDeadRejectedContent = async () => ({ unpinned: 0, bytesFreed: 0, errors: [] });
    worker.checkOverduePins = async () => ({ overdue: 0 });
    try {
      const s = await worker.run();
      assert.equal(s.released_early, 3);
      assert.equal(stats.migrated_pins_unpinned, 4);
      assert.equal(stats.bytes_freed_migrated, 14);
      assert.equal(stats.gc_runs, 2);
      assert.equal(stats.gc_bytes_freed, 9);
    } finally {
      for (const m of ['unpinDormantContent', 'cleanupInvalidContent', 'unpinDeadRejectedContent', 'checkOverduePins']) delete worker[m];
    }
  });
});
