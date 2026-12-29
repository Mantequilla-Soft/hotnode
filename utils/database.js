const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const { DB_PATH } = require('../scripts/initDatabase');

class Database {
  constructor() {
    this.db = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.db = new sqlite3.Database(DB_PATH, (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  close() {
    return new Promise((resolve, reject) => {
      if (this.db) {
        this.db.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      } else {
        resolve();
      }
    });
  }

  // Generic query methods
  run(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.run(sql, params, function(err) {
        if (err) reject(err);
        else resolve({ id: this.lastID, changes: this.changes });
      });
    });
  }

  get(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.get(sql, params, (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
  }

  all(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.all(sql, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });
  }

  // Pin management methods
  async insertPin(pin) {
    const sql = `
      INSERT OR IGNORE INTO pins (cid, size_bytes, status, notes, owner, permlink, embed_url)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `;
    return this.run(sql, [
      pin.cid,
      pin.size_bytes || null,
      pin.status || 'pending',
      pin.notes || null,
      pin.owner || null,
      pin.permlink || null,
      pin.embed_url || null
    ]);
  }

  // Pins that exist locally but haven't been matched to a video identity yet
  // (added before this migration, or the Mongo lookup failed/hadn't run at
  // insert time). Used by scripts/backfillOwnerPermlink.js.
  async getPinsMissingOwner() {
    const sql = `SELECT cid FROM pins WHERE owner IS NULL AND permlink IS NULL`;
    return this.all(sql);
  }

  // Pins with a known video identity, for syncLastServedWorker to refresh
  // last_served_at from Mongo. Unpinned content is excluded - no point
  // tracking activity for something we no longer have.
  async getPinsForServedSync() {
    const sql = `
      SELECT cid, owner, permlink FROM pins
      WHERE owner IS NOT NULL AND permlink IS NOT NULL AND unpinned = 0
    `;
    return this.all(sql);
  }

  // Pins whose public address isn't known yet. With heldOnly, just the ones
  // still pinned here (what syncLastServedWorker keeps filling in, since a
  // video is usually pinned before it's posted to Hive); without it, every
  // pin (scripts/backfillEmbedUrl.js).
  async getPinsMissingEmbedUrl({ heldOnly = false } = {}) {
    const sql = `
      SELECT cid FROM pins
      WHERE embed_url IS NULL AND owner IS NOT NULL${heldOnly ? ' AND unpinned = 0' : ''}
    `;
    return this.all(sql);
  }

  async updatePinServedAt(cid, lastServedAt) {
    const sql = `UPDATE pins SET last_served_at = ? WHERE cid = ?`;
    return this.run(sql, [lastServedAt, cid]);
  }

  async getPin(cid) {
    const sql = 'SELECT * FROM pins WHERE cid = ?';
    return this.get(sql, [cid]);
  }

  async updatePin(cid, updates) {
    const fields = [];
    const values = [];
    
    for (const [key, value] of Object.entries(updates)) {
      fields.push(`${key} = ?`);
      values.push(value);
    }
    
    values.push(cid);
    
    const sql = `UPDATE pins SET ${fields.join(', ')} WHERE cid = ?`;
    return this.run(sql, values);
  }

  async getPendingPins() {
    const sql = 'SELECT * FROM pins WHERE status = ? ORDER BY added_at ASC';
    return this.all(sql, ['pending']);
  }

  async getValidPinsForMigration(startDays, limit) {
    const sql = `
      SELECT * FROM pins 
      WHERE status = 'valid' 
      AND migrated = 0 
      AND julianday('now') - julianday(added_at) >= ?
      ORDER BY added_at ASC 
      LIMIT ?
    `;
    return this.all(sql, [startDays, limit]);
  }

  // Replaces getMigratedPinsForCleanup. Deliberately does NOT check
  // `migrated` - retention is now about age + activity, not where else a
  // copy exists, so this keeps working once migration goes away entirely.
  //
  // Both conditions must hold:
  //   - old enough (minAgeDays since upload): a guaranteed minimum lifetime,
  //     so a video nobody's watched YET isn't evicted before it's had a
  //     fair chance.
  //   - dormant (no activity in dormantAfterDays): COALESCE falls back to
  //     added_at when last_served_at is still NULL (never synced, or never
  //     actually watched) - untracked content ages out on the same clock as
  //     tracked content instead of being treated as either permanently safe
  //     or immediately eligible.
  //
  // A video still getting real traffic keeps resetting its own dormancy
  // clock (last_served_at moves forward), so popular old content never
  // shows up here regardless of age.
  //
  // The added_at fallback makes "no data" look dormant, so callers must only
  // act on this after a recent clean last-served sync - cleanupWorker gates
  // on syncLastServedWorker's LAST_SYNC_OK_KEY for exactly that reason.
  //
  // requireS3: with the S3 target on, only pins whose S3 copy is confirmed
  // (s3_state 'copied', set by the migrator's signed event) may go. Nothing
  // else then has a copy we know of.
  async getDormantPinsForCleanup(minAgeDays, dormantAfterDays, { requireS3 = false } = {}) {
    const sql = `
      SELECT * FROM pins
      WHERE status = 'valid'
      AND unpinned = 0
      AND julianday('now') - julianday(added_at) >= ?
      AND julianday('now') - julianday(COALESCE(last_served_at, added_at)) >= ?
      ${requireS3 ? "AND s3_state = 'copied'" : ''}
      ORDER BY added_at ASC
    `;
    return this.all(sql, [minAgeDays, dormantAfterDays]);
  }

  async getInvalidPinsForCleanup(retentionDays) {
    const sql = `
      SELECT * FROM pins 
      WHERE status = 'invalid' 
      AND julianday('now') - julianday(added_at) >= ?
    `;
    return this.all(sql, [retentionDays]);
  }

  async deletePin(cid) {
    const sql = 'DELETE FROM pins WHERE cid = ?';
    return this.run(sql, [cid]);
  }

  async getPinStats() {
    const sql = `
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
        SUM(CASE WHEN status = 'valid' AND migrated = 0 THEN 1 ELSE 0 END) as pending_migration,
        SUM(CASE WHEN migrated = 1 THEN 1 ELSE 0 END) as migrated,
        SUM(CASE WHEN status = 'invalid' THEN 1 ELSE 0 END) as invalid,
        SUM(CASE WHEN julianday('now') - julianday(added_at) > 7 AND migrated = 0 AND COALESCE(s3_state, '') <> 'rejected' THEN 1 ELSE 0 END) as overdue,
        SUM(CASE WHEN s3_state = 'requested' THEN 1 ELSE 0 END) as s3_requested,
        SUM(CASE WHEN s3_state = 'copied' THEN 1 ELSE 0 END) as s3_copied,
        SUM(CASE WHEN s3_state = 'archived' THEN 1 ELSE 0 END) as s3_archived,
        SUM(CASE WHEN s3_state = 'failed' THEN 1 ELSE 0 END) as s3_failed,
        SUM(CASE WHEN s3_state = 'rejected' THEN 1 ELSE 0 END) as s3_rejected,
        SUM(CASE WHEN s3_state = 'rejected' AND unpinned = 0 THEN 1 ELSE 0 END) as s3_rejected_held
      FROM pins
    `;
    return this.get(sql);
  }

  // S3 copies (workers/s3Worker.js) ------------------------------------

  // 'supernode' (the old IPFS migration) or 's3' (through snapie-migrator).
  async getMigrationTarget() {
    return (await this.getConfig('migration_target')) === 's3' ? 's3' : 'supernode';
  }

  // Pins to ask the migrator about: held, valid, old enough, and either never
  // asked or a retryable failure whose backoff has passed.
  //
  // At-risk content first: `migrated = 0` means the pin is not safe anywhere
  // else (never pushed to the supernode), so those are the ones whose S3 copy
  // actually matters — they are what the "overdue" metric and health alerts
  // track. `migrated = 1` pins are already on the supernode, which has its own
  // migrator copying that content to S3 over its fast local path; copying them
  // from here is redundant and over the slow upload+CDN path. Order by
  // `migrated` first so a backfill of already-safe pins can never starve the
  // at-risk ones; `added_at ASC` is the tie-break (oldest first) within each.
  async getPinsForS3Request(startDays, limit) {
    const sql = `
      SELECT * FROM pins
      WHERE status = 'valid'
      AND unpinned = 0
      AND julianday('now') - julianday(added_at) >= ?
      AND (s3_state IS NULL
        OR (s3_state = 'failed' AND s3_retryable = 1 AND julianday(s3_next_attempt_at) <= julianday('now')))
      ORDER BY migrated ASC, added_at ASC
      LIMIT ?
    `;
    return this.all(sql, [startDays, limit]);
  }

  // Pins the migrator refused to copy (not_ready: expired story, failed or
  // unfinished encode; not_in_mongo: no video record for this CID) that are
  // still held here and at least `graceDays` old. The cleanup worker checks
  // each against the live player before it lets one go.
  async getRejectedPinsForCleanup(graceDays) {
    const sql = `
      SELECT * FROM pins
      WHERE s3_state = 'rejected'
      AND s3_error_code IN ('not_ready', 'not_in_mongo')
      AND status = 'valid'
      AND unpinned = 0
      AND julianday('now') - julianday(added_at) >= ?
      ORDER BY added_at ASC
    `;
    return this.all(sql, [graceDays]);
  }

  // Requests with no answer for this long: ask the migrator where they stand.
  async getStaleS3Requests(hours) {
    const sql = `
      SELECT * FROM pins
      WHERE s3_state = 'requested'
      AND (julianday('now') - julianday(s3_requested_at)) * 24 >= ?
      ORDER BY s3_requested_at ASC
    `;
    return this.all(sql, [hours]);
  }

  // Unpinned here, copy confirmed, but the flip to 'archived' hasn't happened.
  async getPinsToArchive() {
    return this.all(`SELECT * FROM pins WHERE unpinned = 1 AND s3_state = 'copied' ORDER BY unpinned_at ASC`);
  }

  // → true the first time this event id is seen.
  async recordS3Event(eventId, event, cid) {
    const r = await this.run('INSERT OR IGNORE INTO s3_events (event_id, event, cid) VALUES (?, ?, ?)', [eventId, event, cid]);
    return r.changes === 1;
  }

  async forgetS3Event(eventId) {
    return this.run('DELETE FROM s3_events WHERE event_id = ?', [eventId]);
  }

  // Config methods
  async getConfig(key) {
    const sql = 'SELECT value FROM config WHERE key = ?';
    const row = await this.get(sql, [key]);
    return row ? row.value : null;
  }

  async setConfig(key, value) {
    const sql = `
      INSERT OR REPLACE INTO config (key, value, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
    `;
    return this.run(sql, [key, value]);
  }

  async getAllConfig() {
    const sql = 'SELECT key, value FROM config';
    return this.all(sql);
  }

  async initMigrationConfig() {
    // Initialize migration rate settings if they don't exist
    const mode = await this.getConfig('migration_rate_mode');
    if (!mode) {
      await this.setConfig('migration_rate_mode', 'normal');
    }
    
    const maxDaily = await this.getConfig('migration_max_daily');
    if (!maxDaily) {
      await this.setConfig('migration_max_daily', '60');
    }
  }

  async getOverduePins() {
    const sql = `
      SELECT * FROM pins 
      WHERE status = 'valid'
      AND migrated = 0 
      AND COALESCE(s3_state, '') <> 'rejected'
      AND julianday('now') - julianday(added_at) > 7
      ORDER BY added_at ASC
    `;
    return this.all(sql);
  }

  async getOverdueCount() {
    const sql = `
      SELECT COUNT(*) as count FROM pins 
      WHERE status = 'valid' 
      AND migrated = 0 
      AND COALESCE(s3_state, '') <> 'rejected'
      AND julianday('now') - julianday(added_at) >= 4
    `;
    const result = await this.get(sql);
    return result ? result.count : 0;
  }

  // Traffic stats methods
  async insertTrafficStats(stats) {
    const sql = `
      INSERT INTO traffic_stats (period, bytes_in, bytes_out, requests_count)
      VALUES (?, ?, ?, ?)
    `;
    return this.run(sql, [
      stats.period,
      stats.bytes_in || 0,
      stats.bytes_out || 0,
      stats.requests_count || 0
    ]);
  }

  async getTrafficStats(period, limit = 24) {
    const sql = `
      SELECT * FROM traffic_stats 
      WHERE period = ? 
      ORDER BY timestamp DESC 
      LIMIT ?
    `;
    return this.all(sql, [period, limit]);
  }

  async cleanOldStats(retentionDays) {
    const sql = `
      DELETE FROM traffic_stats 
      WHERE julianday('now') - julianday(timestamp) > ?
    `;
    return this.run(sql, [retentionDays]);
  }

  // GC logs methods
  async insertGCLog(log) {
    const sql = `
      INSERT INTO gc_logs (duration_seconds, freed_bytes, error)
      VALUES (?, ?, ?)
    `;
    return this.run(sql, [
      log.duration_seconds || null,
      log.freed_bytes || null,
      log.error || null
    ]);
  }

  async getRecentGCLogs(limit = 10) {
    const sql = 'SELECT * FROM gc_logs ORDER BY run_at DESC LIMIT ?';
    return this.all(sql, [limit]);
  }

  // Events methods
  async logEvent(event) {
    const sql = `
      INSERT INTO events (event_type, severity, message, metadata)
      VALUES (?, ?, ?, ?)
    `;
    return this.run(sql, [
      event.event_type,
      event.severity || 'info',
      event.message || null,
      event.metadata ? JSON.stringify(event.metadata) : null
    ]);
  }

  async getRecentEvents(limit = 50) {
    const sql = 'SELECT * FROM events ORDER BY timestamp DESC LIMIT ?';
    return this.all(sql, [limit]);
  }

  async getEventsByType(eventType, limit = 50) {
    const sql = `
      SELECT * FROM events 
      WHERE event_type = ? 
      ORDER BY timestamp DESC 
      LIMIT ?
    `;
    return this.all(sql, [eventType, limit]);
  }

  // Migration stats methods
  // Adds `updates` onto the day's counters. The increment comes from
  // `excluded.<col>` (the row we tried to insert) rather than extra `?`
  // placeholders - those were never bound, so SQLite used NULL and every
  // run after the first each day reset the row to NULL. COALESCE also heals
  // rows already NULLed that way.
  async updateMigrationStats(date, updates) {
    const keys = Object.keys(updates);
    const sql = `
      INSERT INTO migration_stats (date, ${keys.join(', ')})
      VALUES (?, ${keys.map(() => '?').join(', ')})
      ON CONFLICT(date) DO UPDATE SET ${keys.map((k) => `${k} = COALESCE(${k}, 0) + excluded.${k}`).join(', ')}
    `;
    return this.run(sql, [date, ...Object.values(updates)]);
  }

  async getMigrationStats(days = 90) {
    const sql = `
      SELECT * FROM migration_stats 
      WHERE date >= date('now', '-' || ? || ' days')
      ORDER BY date DESC
    `;
    return this.all(sql, [days]);
  }

  async getMigrationStatsSummary(days = 7) {
    const sql = `
      SELECT 
        SUM(success_count) as total_success,
        SUM(failure_count) as total_failures,
        SUM(bytes_migrated) as total_bytes_migrated,
        SUM(max_retries_reached) as total_max_retries
      FROM migration_stats
      WHERE date >= date('now', '-' || ? || ' days')
    `;
    return this.get(sql, [days]);
  }

  // Cleanup stats methods
  // Adds `updates` onto the day's counters. The increment comes from
  // `excluded.<col>` (the row we tried to insert) rather than extra `?`
  // placeholders - those were never bound, so SQLite used NULL and every
  // run after the first each day reset the row to NULL. COALESCE also heals
  // rows already NULLed that way.
  async updateCleanupStats(date, updates) {
    const keys = Object.keys(updates);
    const sql = `
      INSERT INTO cleanup_stats (date, ${keys.join(', ')})
      VALUES (?, ${keys.map(() => '?').join(', ')})
      ON CONFLICT(date) DO UPDATE SET ${keys.map((k) => `${k} = COALESCE(${k}, 0) + excluded.${k}`).join(', ')}
    `;
    return this.run(sql, [date, ...Object.values(updates)]);
  }

  async getCleanupStats(days = 90) {
    const sql = `
      SELECT * FROM cleanup_stats 
      WHERE date >= date('now', '-' || ? || ' days')
      ORDER BY date DESC
    `;
    return this.all(sql, [days]);
  }

  async getCleanupStatsSummary(days = 7) {
    const sql = `
      SELECT 
        SUM(invalid_pins_removed) as total_invalid_removed,
        SUM(migrated_pins_unpinned) as total_migrated_unpinned,
        SUM(bytes_freed_invalid) as total_bytes_freed_invalid,
        SUM(bytes_freed_migrated) as total_bytes_freed_migrated,
        SUM(gc_runs) as total_gc_runs,
        SUM(gc_duration_seconds) as total_gc_duration,
        SUM(gc_bytes_freed) as total_gc_bytes_freed
      FROM cleanup_stats
      WHERE date >= date('now', '-' || ? || ' days')
    `;
    return this.get(sql, [days]);
  }

  // System metrics methods
  async insertSystemMetrics(metrics) {
    const sql = `
      INSERT INTO system_metrics (
        cpu_usage_percent, memory_used_mb, memory_total_mb, memory_percent,
        disk_used_gb, disk_total_gb, disk_percent
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `;
    return this.run(sql, [
      metrics.cpu_usage_percent || null,
      metrics.memory_used_mb || null,
      metrics.memory_total_mb || null,
      metrics.memory_percent || null,
      metrics.disk_used_gb || null,
      metrics.disk_total_gb || null,
      metrics.disk_percent || null
    ]);
  }

  async getSystemMetrics(hours = 24) {
    const sql = `
      SELECT * FROM system_metrics
      WHERE timestamp >= datetime('now', '-' || ? || ' hours')
      ORDER BY timestamp DESC
    `;
    return this.all(sql, [hours]);
  }

  // Stats page: pins still held, and how many of those a real viewer
  // played recently (last_served_at, synced from the player's heatmaps).
  async getServingStats(days = 90) {
    const sql = `
      SELECT
        SUM(CASE WHEN unpinned = 0 THEN 1 ELSE 0 END) as active,
        SUM(CASE WHEN unpinned = 0 AND julianday('now') - julianday(last_served_at) <= ? THEN 1 ELSE 0 END) as watched,
        SUM(CASE WHEN unpinned = 0 AND julianday('now') - julianday(last_served_at) <= ? THEN size_bytes ELSE 0 END) as watched_bytes
      FROM pins
    `;
    return this.get(sql, [days, days]);
  }

  async getLatestSystemMetrics() {
    return this.get('SELECT * FROM system_metrics ORDER BY timestamp DESC LIMIT 1');
  }

  async getSystemMetricsAverage(hours = 1) {
    const sql = `
      SELECT 
        AVG(cpu_usage_percent) as avg_cpu,
        AVG(memory_percent) as avg_memory,
        AVG(disk_percent) as avg_disk,
        MAX(memory_used_mb) as max_memory_used,
        MAX(cpu_usage_percent) as max_cpu
      FROM system_metrics
      WHERE timestamp >= datetime('now', '-' || ? || ' hours')
    `;
    return this.get(sql, [hours]);
  }

  async cleanOldSystemMetrics(days = 7) {
    const sql = `
      DELETE FROM system_metrics 
      WHERE timestamp < datetime('now', '-' || ? || ' days')
    `;
    return this.run(sql, [days]);
  }
}

// Singleton instance
let instance = null;

function getDatabase() {
  if (!instance) {
    instance = new Database();
  }
  return instance;
}

module.exports = { Database, getDatabase };
