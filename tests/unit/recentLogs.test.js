const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readRecentLogs, clampLines, DEFAULT_LINES, MAX_LINES } = require('../../utils/recentLogs');

// Each file: [name, age in minutes, messages oldest to newest].
function logsDir(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotnode-logs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, age, messages] of files) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, messages.map((message) => `${JSON.stringify({ level: 'info', message })}\n`).join(''));
    const at = new Date(Date.now() - age * 60000);
    fs.utimesSync(file, at, at);
  }
  return dir;
}
const messages = (logs) => logs.map((l) => l.message);

test('reads the file written last, not combined.log', async (t) => {
  const dir = logsDir(t, [['combined.log', 90, ['march']], ['combined1.log', 60, ['june']], ['combined2.log', 1, ['today 1', 'today 2']]]);
  assert.deepEqual(messages(await readRecentLogs(dir, 2)), ['today 2', 'today 1']);
});

test('continues in the previous file right after a rotation', async (t) => {
  const dir = logsDir(t, [['combined.log', 90, ['oldest']], ['combined9.log', 5, ['a', 'b', 'c']], ['combined10.log', 1, ['d']]]);
  assert.deepEqual(messages(await readRecentLogs(dir, 3)), ['d', 'c', 'b']);
});

test('ignores other files and keeps lines that are not JSON', async (t) => {
  const dir = logsDir(t, [['combined.log', 5, ['ok']], ['error.log', 1, ['error']], ['backfill.log', 1, ['backfill']]]);
  fs.appendFileSync(path.join(dir, 'combined.log'), 'cut off {\n');
  assert.deepEqual(messages(await readRecentLogs(dir, 10)), ['cut off {', 'ok']);
});

test('no logs yet gives an empty list', async (t) => {
  const dir = logsDir(t, []);
  assert.deepEqual(await readRecentLogs(dir, 10), []);
  assert.deepEqual(await readRecentLogs(path.join(dir, 'missing'), 10), []);
});

test('the number of lines is bounded', () => {
  for (const bad of [undefined, '', 'x', '0', '-5']) assert.equal(clampLines(bad), DEFAULT_LINES);
  assert.equal(clampLines('20'), 20);
  assert.equal(clampLines('999999'), MAX_LINES);
});
