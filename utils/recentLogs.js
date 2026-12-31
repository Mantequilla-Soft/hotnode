const fs = require('fs/promises');
const path = require('path');

// winston starts a new numbered file when one is full (combined.log, then
// combined1.log, combined2.log, ...), so combined.log is the oldest one, not
// the current one. The last write time says which is which.
const LOG_FILE_RE = /^combined\d*\.log$/;
const DEFAULT_LINES = 50;
const MAX_LINES = 1000;

function clampLines(value) {
  const n = parseInt(value, 10);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_LINES) : DEFAULT_LINES;
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return { level: 'info', message: line, timestamp: '' };
  }
}

/** The last `lines` log entries, newest first, across rotated files. */
async function readRecentLogs(dir, lines) {
  const wanted = clampLines(lines);
  const names = (await fs.readdir(dir).catch((e) => { if (e.code === 'ENOENT') return []; throw e; }))
    .filter((n) => LOG_FILE_RE.test(n));
  const files = await Promise.all(names.map(async (name) => {
    const file = path.join(dir, name);
    return { file, mtime: (await fs.stat(file)).mtimeMs };
  }));
  files.sort((a, b) => b.mtime - a.mtime);

  const out = [];
  for (const { file } of files) {
    // Right after a rotation the newest file is short: continue in the one before.
    const content = (await fs.readFile(file, 'utf8')).split('\n').filter((l) => l.trim());
    out.push(...content.slice(-(wanted - out.length)).reverse().map(parseLine));
    if (out.length >= wanted) break;
  }
  return out;
}

module.exports = { readRecentLogs, clampLines, DEFAULT_LINES, MAX_LINES };
