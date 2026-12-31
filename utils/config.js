/**
 * Centralized Configuration Module
 * 
 * All configuration is loaded from environment variables.
 * No config.json dependency - use .env file for all settings.
 */

// Load environment variables (if not already loaded)
require('dotenv').config();

/**
 * Helper to get required env var or throw
 */
function required(key, defaultValue = null) {
  const value = process.env[key];
  if (!value && defaultValue === null) {
    console.error(`❌ Required environment variable ${key} is not set`);
    process.exit(1);
  }
  return value || defaultValue;
}

/**
 * Helper to get optional env var with default
 */
function optional(key, defaultValue) {
  return process.env[key] || defaultValue;
}

/**
 * Helper to get integer env var
 */
function optionalInt(key, defaultValue) {
  const value = process.env[key];
  return value ? parseInt(value, 10) : defaultValue;
}

/**
 * Configuration object - all values from environment variables
 */
const config = {
  hotnode: {
    name: optional('HOTNODE_NAME', 'HotNode-01'),
    port: optionalInt('HOTNODE_PORT', 3101),
    ipfs_api: optional('IPFS_API_URL', 'http://127.0.0.1:5001'),

    // kubo's real API, bypassing the nginx proxy that fronts ipfs_api.
    // Operations that hold kubo's GC lock must never be cut off by a proxy
    // read timeout: kubo does not abort the handler when the client goes
    // away, so an abandoned request leaks the lock and the daemon stops
    // accepting writes until it is restarted. Those calls go here instead.
    ipfs_api_direct: optional('IPFS_API_DIRECT_URL', 'http://127.0.0.1:5002'),

    ipfs_gateway: optional('IPFS_GATEWAY_URL', 'http://127.0.0.1:8080')
  },
  
  // Admin login with Hive Keychain (utils/auth.js). Only these accounts can
  // change anything; everyone else gets the read-only pages.
  auth: {
    allowed_users: optional('ALLOWED_USERS', '').split(',').map((u) => u.trim().toLowerCase().replace(/^@/, '')).filter(Boolean),
    hive_api_nodes: optional('HIVE_API_NODES', 'https://api.hive.blog,https://api.deathwing.me,https://anyx.io')
      .split(',').map((u) => u.trim()).filter(Boolean)
  },

  supernode: {
    api: required('SUPERNODE_API'),
    verify_endpoint: '/api/v0/pin/ls',
    timeout_ms: optionalInt('SUPERNODE_TIMEOUT_MS', 30000),
    // Separate from timeout_ms: this is only for the post-pin verification
    // check in the migration worker, which retries in the background (a
    // slow check just costs a retry cycle, not a stuck admin UI request).
    // Supernode storage can be I/O-contended and a plain `pin ls` lookup
    // has been directly observed taking minutes under load; 30s was tight
    // enough that some genuinely-successful pins were being reported as
    // failed migrations.
    verify_timeout_ms: optionalInt('SUPERNODE_VERIFY_TIMEOUT_MS', 120000)
  },
  
  mongodb: {
    uri: optional('MONGODB_URI', ''),
    database: optional('MONGODB_DATABASE', 'threespeak'),
    collection_legacy: optional('MONGODB_COLLECTION_LEGACY', 'videos'),
    collection_new: optional('MONGODB_COLLECTION_NEW', 'embed-video'),
    // Owned by snapievideoplayer's watchTracking.js (WATCH_HEATMAP_COLLECTION
    // there) - this must match its collection name or getLastServedAt()
    // silently finds nothing. Separate env var since the two apps don't
    // necessarily share a .env; same default value on both sides.
    collection_heatmaps: optional('MONGODB_COLLECTION_HEATMAPS', 'view-heatmaps'),
    timeout_ms: optionalInt('MONGODB_TIMEOUT_MS', 5000)
  },
  
  nginx: {
    log_path: optional('NGINX_LOG_PATH', '/var/log/nginx/ipfs-gateway.log')
  },
  
  // snapie-migrator on this same VPS: copies videos to S3 (Settings: migration
  // target "s3"). Its service API needs the token; its callbacks are signed
  // with the secret. Both values must match the migrator's .env.
  migrator: {
    url: optional('MIGRATOR_SERVICE_URL', '').replace(/\/+$/, ''),
    token: optional('MIGRATOR_SERVICE_TOKEN', ''),
    callback_secret: optional('HOTNODE_CALLBACK_SECRET', ''),
    // Where the migrator's page is, for links from the pins table (optional).
    public_url: optional('MIGRATOR_PUBLIC_URL', '').replace(/\/+$/, ''),
    timeout_ms: optionalInt('MIGRATOR_TIMEOUT_MS', 30000)
  },

  migration: {
    start_after_days: optionalInt('MIGRATION_START_AFTER_DAYS', 4),
    delete_after_days: optionalInt('MIGRATION_DELETE_AFTER_DAYS', 7),
    batch_size: optionalInt('MIGRATION_BATCH_SIZE', 10),
    check_interval_hours: optionalInt('MIGRATION_CHECK_INTERVAL_HOURS', 12),
    throttle_delay_ms: optionalInt('MIGRATION_THROTTLE_DELAY_MS', 2000),
    max_retries: optionalInt('MIGRATION_MAX_RETRIES', 10)
  },
  
  cleanup: {
    invalid_retention_days: optionalInt('CLEANUP_INVALID_RETENTION_DAYS', 2),
    gc_schedule: optional('CLEANUP_GC_SCHEDULE', '0 2 * * *'),
    gc_timeout_minutes: optionalInt('CLEANUP_GC_TIMEOUT_MINUTES', 60),

    // pin/rm takes kubo's GC lock. Normal latency on this node is ~25ms;
    // the old 30s bound only ever fired when the daemon was already wedged,
    // and abandoning the call then just leaked another lock holder. Keep it
    // generous so a healthy-but-busy node is never hung up on.
    pin_rm_timeout_ms: optionalInt('IPFS_PIN_RM_TIMEOUT_MS', 120000),

    // Pins the migrator rejected (S3 target) are unpinned at the daily
    // cleanup once they are this old AND the live player confirms their post
    // no longer plays them (see CleanupWorker.unpinDeadRejectedContent).
    // Set CLEANUP_UNPIN_REJECTED=false to keep every rejected pin.
    unpin_rejected: optional('CLEANUP_UNPIN_REJECTED', 'true') !== 'false',
    rejected_grace_days: optionalInt('CLEANUP_REJECTED_GRACE_DAYS', 7)
  },

  // The public 3speak player, asked what a post actually plays.
  player: {
    api_url: optional('PLAYER_API_URL', 'https://play.3speak.tv')
  },

  /**
   * Replaces the old "unpin once migrated + N days" rule. Unpinning now
   * needs BOTH conditions true - a minimum guaranteed lifetime regardless of
   * activity, AND genuine current inactivity - so a video that's still
   * being watched never gets dropped just because it's old, and a brand
   * new upload with a quiet first day isn't evicted before it's had a fair
   * chance. Deliberately decoupled from `migrated` - this needs to keep
   * working once migration to a supernode isn't a thing anymore.
   */
  retention: {
    min_age_days: optionalInt('RETENTION_MIN_AGE_DAYS', 30),
    dormant_after_days: optionalInt('RETENTION_DORMANT_AFTER_DAYS', 7),
    // How often syncLastServedWorker refreshes last_served_at from Mongo.
    sync_interval_hours: optionalInt('RETENTION_SYNC_INTERVAL_HOURS', 4)
  },
  
  stats: {
    retention_days: optionalInt('STATS_RETENTION_DAYS', 90),
    aggregation_interval_minutes: optionalInt('STATS_AGGREGATION_INTERVAL_MINUTES', 60)
  },
  
  discord: {
    webhook_url: optional('DISCORD_WEBHOOK_URL', ''),
    notify_events: [
      'health_change',
      'gc_complete',
      'migration_errors',
      'disk_warning',
      'overdue_pins'
    ]
  },
  
  health: {
    disk_warning_percent: optionalInt('HEALTH_DISK_WARNING_PERCENT', 80),
    disk_critical_percent: optionalInt('HEALTH_DISK_CRITICAL_PERCENT', 90),
    // Overdue pins never stop ingestion; once the repo is at least this full
    // (RepoSize / StorageMax) the backlog is alerted on every hour.
    overdue_alert_repo_percent: optionalInt('HEALTH_OVERDUE_ALERT_REPO_PERCENT', 30),
    // Ingestion cutoff: at capacity_stop_percent GET /health reports
    // enabled=false so the Traffic Director stops routing uploads here; it
    // resumes below capacity_resume_percent. These are the defaults; the
    // Settings page overrides all of these thresholds (see utils/capacity.js).
    capacity_stop_percent: optionalInt('HEALTH_CAPACITY_STOP_PERCENT', 80),
    capacity_resume_percent: optionalInt('HEALTH_CAPACITY_RESUME_PERCENT', 75),
    // Early release: when the repo is still at least this full after the daily
    // cleanup, videos younger than RETENTION_MIN_AGE_DAYS go too, oldest
    // first, until usage is down to the target. Never below the minimum age.
    early_release_percent: optionalInt('HEALTH_EARLY_RELEASE_PERCENT', 50),
    early_release_target_percent: optionalInt('HEALTH_EARLY_RELEASE_TARGET_PERCENT', 45),
    early_release_min_age_days: optionalInt('HEALTH_EARLY_RELEASE_MIN_AGE_DAYS', 10)
  },
  
  logging: {
    level: optional('LOG_LEVEL', 'info'),
    file: optional('LOG_FILE', 'logs/hotnode.log'),
    max_size: optional('LOG_MAX_SIZE', '10m'),
    max_files: optionalInt('LOG_MAX_FILES', 5)
  },

  /**
   * Migration rate modes with their respective min/mid/max rates per day
   */
  migrationRateModes: {
    mild: { min: 10, mid: 20, max: 30 },
    normal: { min: 20, mid: 40, max: 60 },
    aggressive: { min: 40, mid: 80, max: 120 }
  }
};

// Validate critical settings
if (!config.supernode.api) {
  console.error('❌ SUPERNODE_API environment variable is required');
  process.exit(1);
}

/**
 * Calculate dynamic batch size based on overdue count and migration rate mode
 * Uses stepped thresholds:
 *   0-50 overdue pins → minimum rate
 *   51-200 overdue pins → middle rate
 *   201+ overdue pins → maximum rate
 * 
 * @param {number} overdueCount - Number of overdue pins
 * @param {string} mode - Migration rate mode (mild, normal, aggressive)
 * @param {number} maxDaily - Maximum pins per day (custom override)
 * @returns {number} Batch size for current cycle (maxDaily/2)
 */
function calculateBatchSize(overdueCount, mode = 'normal', maxDaily = null) {
  // If custom max daily is set, use it directly (divide by 2 for per-cycle limit)
  if (maxDaily && maxDaily > 0) {
    return Math.floor(maxDaily / 2);
  }

  // Get rate limits for the selected mode
  const rates = config.migrationRateModes[mode] || config.migrationRateModes.normal;
  
  // Determine daily rate based on stepped thresholds
  let dailyRate;
  if (overdueCount <= 50) {
    dailyRate = rates.min;
  } else if (overdueCount <= 200) {
    dailyRate = rates.mid;
  } else {
    dailyRate = rates.max;
  }
  
  // Return per-cycle batch size (half of daily rate since worker runs every 12 hours)
  return Math.floor(dailyRate / 2);
}

/**
 * Get migration rate configuration from database
 * @param {object} db - Database instance
 * @returns {object} { mode, maxDaily, batchSize }
 */
async function getMigrationRateConfig(db, overdueCount) {
  const mode = await db.getConfig('migration_rate_mode') || 'normal';
  const maxDaily = await db.getConfig('migration_max_daily');
  const maxDailyInt = maxDaily ? parseInt(maxDaily, 10) : null;
  
  const batchSize = calculateBatchSize(overdueCount, mode, maxDailyInt);
  
  return {
    mode,
    maxDaily: maxDailyInt,
    batchSize
  };
}

config.calculateBatchSize = calculateBatchSize;
config.getMigrationRateConfig = getMigrationRateConfig;

module.exports = config;
