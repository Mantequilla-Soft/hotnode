const { getDatabase } = require('../utils/database');
const { getIPFSClient } = require('../utils/ipfs');
const { getDiscordNotifier } = require('../utils/discord');
const logger = require('../utils/logger');
const config = require('../utils/config');
const { LAST_SYNC_OK_KEY } = require('./syncLastServedWorker');
const { getThresholds } = require('../utils/capacity');
const { getS3Worker } = require('./s3Worker');
const { checkPlayback } = require('../utils/playerCheck');
const { videoIdentity } = require('../utils/videoIdentity');

const SAFE_S3_STATES = new Set(['copied', 'archived']);

/**
 * Should a pin the migrator rejected be let go? Pure, for tests.
 * `playback` is checkPlayback()'s answer for the pin's post;
 * `stateOf(cid)` gives another pin's s3_state here (or null).
 * → { unpin: true, reason } or { unpin: false, reason }
 */
function decideRejected(playback, stateOf) {
  switch (playback.verdict) {
    case 'plays_this':
      return { unpin: false, reason: 'the player still plays this CID' };
    case 'placeholder':
      if (playback.storyExpired) return { unpin: true, reason: 'expired story (player shows the placeholder)' };
      if (playback.status === 'failed') return { unpin: true, reason: 'encoding failed (player shows the placeholder)' };
      return { unpin: false, reason: `player shows a placeholder, status "${playback.status || 'unknown'}"` };
    case 'plays_other': {
      const others = playback.otherCids || [];
      const unsafe = others.filter((c) => !SAFE_S3_STATES.has(stateOf(c)));
      if (!others.length || unsafe.length) {
        return { unpin: false, reason: `post plays ${unsafe[0] || 'another CID'}, which is not copied to S3 yet` };
      }
      return { unpin: true, reason: `replaced: post plays ${others.join(', ')} (copied to S3)` };
    }
    default:
      return { unpin: false, reason: playback.reason || 'player answer unclear' };
  }
}

/**
 * Cleanup Worker
 * 
 * Unpins migrated and invalid content, runs garbage collection
 * Frequency: Daily at 2 AM (configurable)
 */

class CleanupWorker {
  constructor() {
    this.db = getDatabase();
    this.ipfs = getIPFSClient();
    this.discord = getDiscordNotifier();
    this.minAgeDays = config.retention.min_age_days;
    this.dormantAfterDays = config.retention.dormant_after_days;
    // A clean last-served sync must be at least this fresh before we trust
    // NULL/old last_served_at enough to unpin on it.
    this.maxSyncAgeHours = Math.max(24, 3 * (Number(config.retention.sync_interval_hours) || 4));
    this.invalidRetentionDays = config.cleanup.invalid_retention_days;
    this.unpinRejected = config.cleanup.unpin_rejected;
    this.rejectedGraceDays = config.cleanup.rejected_grace_days;
    this.checkPlayback = checkPlayback;
    this.activeRun = null;
    this.mongo = null; // resolved lazily: only pins without owner/permlink need it
  }

  getMongo() {
    if (!this.mongo) this.mongo = require('../utils/mongo').getMongoDBClient();
    return this.mongo;
  }

  /** owner/permlink for the player check: the pin's own, else Mongo's. */
  async identityOf(pin) {
    if (pin.owner && pin.permlink) return { owner: pin.owner, permlink: pin.permlink };
    try {
      const video = await this.getMongo().getVideoMetadata(pin.cid);
      return video ? videoIdentity(video) : { owner: null, permlink: null };
    } catch (error) {
      logger.warn(`Mongo lookup failed for rejected pin ${pin.cid}: ${error.message}`);
      return { owner: null, permlink: null };
    }
  }

  /**
   * Unpin pins the migrator refused to copy, but only those the live player
   * confirms nobody can watch: its post shows the expired-story or
   * failed-encode placeholder, or plays a newer CID that is already safe in
   * S3. A pin whose post can't be found, whose player answer is unclear, or
   * that is still processing stays pinned. S3 target only.
   * `dryRun` decides and reports without unpinning.
   */
  async unpinDeadRejectedContent({ dryRun = false } = {}) {
    const result = { unpinned: 0, kept: 0, bytesFreed: 0, errors: [], decisions: [] };
    if (!this.unpinRejected) return result;
    if (!(await getS3Worker().isOn())) return result;

    const pins = await this.db.getRejectedPinsForCleanup(this.rejectedGraceDays);
    if (pins.length === 0) {
      logger.info('No rejected pins to check');
      return result;
    }
    logger.info(`Checking ${pins.length} rejected pins against the player${dryRun ? ' (dry run)' : ''}`);

    const states = new Map();
    const stateOf = (cid) => states.get(cid) ?? null;

    for (const pin of pins) {
      try {
        const { owner, permlink } = await this.identityOf(pin);
        const playback = await this.checkPlayback(owner, permlink, pin.cid);
        for (const other of playback.otherCids || []) {
          if (!states.has(other)) states.set(other, (await this.db.getPin(other))?.s3_state ?? null);
        }
        const decision = decideRejected(playback, stateOf);
        result.decisions.push({ cid: pin.cid, owner, permlink, code: pin.s3_error_code, bytes: pin.size_bytes || 0, ...decision });

        if (!decision.unpin) {
          result.kept++;
          logger.info(`Keeping rejected pin ${pin.cid} (${owner || '?'}/${permlink || '?'}): ${decision.reason}`);
          continue;
        }
        if (dryRun) {
          result.unpinned++;
          result.bytesFreed += pin.size_bytes || 0;
          continue;
        }
        await this.ipfs.pinRm(pin.cid);
        await this.db.updatePin(pin.cid, {
          unpinned: 1,
          unpinned_at: new Date().toISOString(),
          notes: `Unpinned (rejected by migrator): ${decision.reason}`
        });
        result.unpinned++;
        result.bytesFreed += pin.size_bytes || 0;
        logger.info(`Unpinned rejected: ${pin.cid} (${owner || '?'}/${permlink || '?'}): ${decision.reason}`);
      } catch (error) {
        result.errors.push(`${pin.cid}: ${error.message}`);
        logger.error(`Failed to handle rejected pin ${pin.cid}:`, error.message);
      }
    }

    logger.info(`Rejected pins: ${dryRun ? 'would unpin' : 'unpinned'} ${result.unpinned}, kept ${result.kept}, ${result.bytesFreed} bytes`);
    return result;
  }

  /**
   * Unpin content that is both old enough (minAgeDays since upload) AND
   * currently dormant (no real playback in dormantAfterDays) - see
   * database.js's getDormantPinsForCleanup() for why `migrated` is no
   * longer part of this decision at all.
   *
   * Skipped entirely unless syncLastServedWorker has recently completed a
   * clean run: a Mongo outage or misconfigured heatmaps collection leaves
   * last_served_at stale/NULL, which would otherwise make popular content
   * look dormant.
   */
  async unpinDormantContent() {
    try {
      const stale = await this.staleSyncReason();
      if (stale) {
        logger.warn(`Skipping dormant unpin: ${stale}`);
        return { unpinned: 0, bytesFreed: 0, errors: [`Dormant unpin skipped: ${stale}`] };
      }

      // S3 target: a pin goes only once the migrator confirmed its S3 copy,
      // and the video is then flipped to `archived` (straight to S3).
      const s3On = await getS3Worker().isOn();
      const pins = await this.db.getDormantPinsForCleanup(this.minAgeDays, this.dormantAfterDays, { requireS3: s3On });

      if (pins.length === 0) {
        logger.info('No dormant pins to unpin');
        return { unpinned: 0, bytesFreed: 0, errors: [] };
      }

      logger.info(`Found ${pins.length} dormant pins to unpin`);
      const result = await this.unpinDormantPins(pins, { s3On });
      logger.info(`Unpinned ${result.unpinned} dormant pins, freed ${result.bytesFreed} bytes`);
      return result;
    } catch (error) {
      logger.error('Failed to unpin dormant content:', error);
      throw error;
    }
  }

  /** Why last_served_at can't be trusted right now, or null when it can. */
  async staleSyncReason() {
    const lastSyncOk = await this.db.getConfig(LAST_SYNC_OK_KEY);
    const syncAgeHours = lastSyncOk ? (Date.now() - new Date(lastSyncOk).getTime()) / 3600000 : Infinity;
    if (syncAgeHours <= this.maxSyncAgeHours) return null;
    return lastSyncOk
      ? `Last clean last-served sync was ${syncAgeHours.toFixed(1)}h ago (max ${this.maxSyncAgeHours}h)`
      : 'No clean last-served sync has completed yet';
  }

  /**
   * Unpin the given dormant pins in order, stopping once `maxBytes` have been
   * let go (default: all of them). With a limit, a pin whose size can't be
   * found out stays: it would not count, and the limit would never be met.
   */
  async unpinDormantPins(pins, { s3On, maxBytes = Infinity }) {
    const s3 = getS3Worker();
    let unpinned = 0;
    let bytesFreed = 0;
    const errors = [];

    for (const pin of pins) {
      if (bytesFreed >= maxBytes) break;
      try {
        // The file may have been posted again since it was copied. If the
        // migrator can't confirm every post has its S3 link, it stays.
        if (s3On) {
          let ready;
          try {
            ready = await s3.checkBeforeUnpin(pin);
          } catch (error) {
            errors.push(`${pin.cid}: kept, S3 check failed: ${error.message}`);
            logger.warn(`Keeping ${pin.cid}: S3 check failed: ${error.message}`);
            if (!error.status) break;   // the migrator is down: try the rest tomorrow
            continue;
          }
          if (!ready.ok) {
            logger.info(`Keeping dormant pin ${pin.cid}: ${ready.reason}`);
            continue;
          }
        }

        let size = pin.size_bytes || 0;
        if (size <= 0 && maxBytes !== Infinity) {
          size = Number(await this.ipfs.getCIDSize(pin.cid)) || 0;
          if (size <= 0) {
            errors.push(`${pin.cid}: kept, its size is unknown`);
            logger.warn(`Keeping ${pin.cid}: its size is unknown`);
            continue;
          }
        }

        // Unpin from hot node
        await this.ipfs.pinRm(pin.cid);

        // The pin is gone now, whatever happens below: count it first, so
        // maxBytes holds and the caller knows there is something to GC.
        unpinned++;
        bytesFreed += size;

        // Update database. On failure still flip the video to S3, since this
        // node no longer has it.
        try {
          await this.db.updatePin(pin.cid, {
            unpinned: 1,
            unpinned_at: new Date().toISOString()
          });
        } catch (error) {
          errors.push(`${pin.cid}: unpinned, but not recorded: ${error.message}`);
          logger.error(`Unpinned ${pin.cid} but failed to record it:`, error.message);
        }
        logger.info(`Unpinned dormant: ${pin.cid} (owner=${pin.owner || 'unknown'})`);
        if (s3On) await s3.archiveAfterUnpin(pin.cid);
      } catch (error) {
        errors.push(`${pin.cid}: ${error.message}`);
        logger.error(`Failed to unpin ${pin.cid}:`, error.message);
      }
    }

    return { unpinned, bytesFreed, errors };
  }

  /**
   * Early release: if the repo is still at early_release_percent or more once
   * the normal cleanup and GC are done, let copied, dormant videos go before
   * minAgeDays, oldest first, until usage should be down to
   * early_release_target_percent. Nothing younger than
   * early_release_min_age_days goes, and the S3-copy and dormancy checks are
   * the same as for the normal cleanup.
   *
   * S3 target only: with the supernode target nothing proves a young video
   * has another copy.
   *
   * Never throws: a failure here must not lose the rest of the run's summary.
   */
  async releaseEarlyIfFull() {
    const result = {
      triggered: false, unpinned: 0, bytesFreed: 0,
      gcRuns: 0, gcFreed: 0, gcDuration: 0,
      percentBefore: null, percentAfter: null, errors: []
    };
    let thresholds;
    try {
      const stat = await this.ipfs.repoStat();
      const repoSize = parseInt(stat.RepoSize || 0, 10);
      const storageMax = parseInt(stat.StorageMax || 0, 10);
      if (!(storageMax > 0)) {
        result.errors.push('Early release skipped: repo usage could not be read');
        return result;
      }

      thresholds = await getThresholds(this.db);
      const percentOf = (bytes) => Math.round((bytes / storageMax) * 1000) / 10;
      result.percentBefore = result.percentAfter = percentOf(repoSize);
      if (repoSize < (storageMax * thresholds.early_release_percent) / 100) return result;

      result.triggered = true;
      const bytesToFree = repoSize - (storageMax * thresholds.early_release_target_percent) / 100;
      logger.warn(`Repo at ${result.percentBefore}% (early release from ${thresholds.early_release_percent}%): need to free ${Math.round(bytesToFree)} bytes`);

      const stale = await this.staleSyncReason();
      if (stale) {
        result.errors.push(`Early release skipped: ${stale}`);
      } else if (!(await getS3Worker().isOn())) {
        result.errors.push('Early release skipped: it needs the S3 migration target');
      } else {
        const pins = await this.db.getDormantPinsForCleanup(
          thresholds.early_release_min_age_days, this.dormantAfterDays, { requireS3: true }
        );
        const released = await this.unpinDormantPins(pins, { s3On: true, maxBytes: bytesToFree });
        result.unpinned = released.unpinned;
        result.bytesFreed = released.bytesFreed;
        result.errors.push(...released.errors);

        if (released.unpinned > 0) {
          result.percentAfter = null;   // unknown until measured after the GC
          const gc = await this.runGarbageCollection();
          result.gcRuns = 1;
          result.gcFreed = gc.freed;
          result.gcDuration = gc.duration;
          result.percentAfter = percentOf(parseInt(gc.sizeAfter, 10));
        }
      }
    } catch (error) {
      logger.error('Early release failed:', error);
      result.errors.push(`Early release failed: ${error.message}`);
    }

    if (result.triggered) await this.reportEarlyRelease(result, thresholds);
    return result;
  }

  async reportEarlyRelease(result, thresholds) {
    const after = result.percentAfter;
    const notConfirmed = after === null || after >= thresholds.early_release_percent;
    try {
      await this.db.logEvent({
        event_type: 'early_release',
        severity: notConfirmed || result.errors.length > 0 ? 'warning' : 'info',
        message: `Early release: ${result.unpinned} videos let go early (${(result.bytesFreed / (1024 * 1024 * 1024)).toFixed(2)} GB), repo ${result.percentBefore}% -> ${after === null ? 'unknown' : `${after}%`}`,
        metadata: { ...result, early_release_percent: thresholds.early_release_percent, early_release_target_percent: thresholds.early_release_target_percent, early_release_min_age_days: thresholds.early_release_min_age_days }
      });
    } catch (error) {
      logger.error('Failed to log early release event:', error);
    }
    try {
      await this.discord.notifyEarlyRelease(result, thresholds);
    } catch (error) {
      logger.error('Early release notification failed:', error);
    }
  }

  /**
   * Unpin and delete invalid content
   */
  async cleanupInvalidContent() {
    try {
      const pins = await this.db.getInvalidPinsForCleanup(this.invalidRetentionDays);
      
      if (pins.length === 0) {
        logger.info('No invalid pins to cleanup');
        return { cleaned: 0, bytesFreed: 0, errors: [] };
      }

      logger.info(`Found ${pins.length} invalid pins to cleanup`);

      let cleaned = 0;
      let bytesFreed = 0;
      const errors = [];

      for (const pin of pins) {
        try {
          // Try to unpin (may not exist)
          try {
            await this.ipfs.pinRm(pin.cid);
          } catch (error) {
            // Pin might not exist, that's okay
            logger.debug(`Pin not found for removal: ${pin.cid}`);
          }
          
          // Delete from database
          await this.db.deletePin(pin.cid);

          cleaned++;
          bytesFreed += pin.size_bytes || 0;
          logger.info(`Cleaned invalid: ${pin.cid}`);
        } catch (error) {
          errors.push(`${pin.cid}: ${error.message}`);
          logger.error(`Failed to cleanup ${pin.cid}:`, error.message);
        }
      }

      logger.info(`Cleaned up ${cleaned} invalid pins, freed ${bytesFreed} bytes`);
      return { cleaned, bytesFreed, errors };
    } catch (error) {
      logger.error('Failed to cleanup invalid content:', error);
      throw error;
    }
  }

  /**
   * Run IPFS garbage collection
   */
  async runGarbageCollection() {
    try {
      logger.info('Starting IPFS garbage collection...');
      
      const startTime = Date.now();
      
      // Get repo size before GC
      const statBefore = await this.ipfs.repoStat();
      const sizeBefore = statBefore.RepoSize || 0;
      
      // Run GC
      await this.ipfs.repoGC();
      
      // Get repo size after GC
      const statAfter = await this.ipfs.repoStat();
      const sizeAfter = statAfter.RepoSize || 0;
      
      const duration = Math.floor((Date.now() - startTime) / 1000);
      const freed = Math.max(0, sizeBefore - sizeAfter);
      
      logger.info(`GC complete: freed ${freed} bytes in ${duration}s`);
      
      // Log to database
      await this.db.insertGCLog({
        duration_seconds: duration,
        freed_bytes: freed
      });

      // Send Discord notification
      await this.discord.notifyGCComplete(duration, freed);
      
      return { duration, freed, sizeBefore, sizeAfter };
    } catch (error) {
      logger.error('Garbage collection failed:', error);
      
      // Log error
      await this.db.insertGCLog({
        duration_seconds: 0,
        freed_bytes: 0,
        error: error.message
      });

      // Send Discord notification
      await this.discord.notifyGCComplete(0, 0, error.message);
      
      throw error;
    }
  }

  /**
   * Check for overdue pins and notify once the repo is filling up.
   * Runs daily as part of cleanup and hourly on its own (see app.js), so
   * the alert repeats until the backlog clears or space is freed.
   */
  async checkOverduePins() {
    try {
      const stats = await this.db.getPinStats();

      if (stats.overdue > 0) {
        logger.warn(`Found ${stats.overdue} overdue pins (>7 days, not migrated)`);

        const repoPercent = await this.getRepoUsagePercent();
        const threshold = (await getThresholds(this.db)).overdue_alert_percent;
        if (repoPercent !== null && repoPercent < threshold) {
          logger.info(`Repo at ${repoPercent}% (< ${threshold}%), not alerting on overdue pins`);
          return { overdue: stats.overdue, oldestAge: 0, alerted: false };
        }
        
        // Get oldest overdue pin age
        const oldestPin = await this.db.get(`
          SELECT julianday('now') - julianday(added_at) as age
          FROM pins
          WHERE julianday('now') - julianday(added_at) > 7
          AND migrated = 0
          AND COALESCE(s3_state, '') <> 'rejected'
          ORDER BY added_at ASC
          LIMIT 1
        `);
        
        const oldestAge = oldestPin ? Math.floor(oldestPin.age) : 0;
        
        // Send Discord notification
        await this.discord.notifyOverduePins(stats.overdue, oldestAge, repoPercent);

        return { overdue: stats.overdue, oldestAge, alerted: true };
      }

      return { overdue: 0, oldestAge: 0, alerted: false };
    } catch (error) {
      logger.error('Failed to check overdue pins:', error);
      return { overdue: 0, oldestAge: 0, alerted: false };
    }
  }

  /**
   * Repo usage as a percent of StorageMax, or null if it can't be read
   * (callers then alert anyway rather than stay silent).
   */
  async getRepoUsagePercent() {
    try {
      const repoStat = await this.ipfs.repoStat();
      const repoSize = parseInt(repoStat.RepoSize || 0, 10);
      const storageMax = parseInt(repoStat.StorageMax || 0, 10);
      return storageMax > 0 ? Math.round((repoSize / storageMax) * 100) : null;
    } catch (error) {
      logger.error('Failed to get repo usage:', error);
      return null;
    }
  }

  /**
   * Run the cleanup worker. One run at a time: the daily schedule and the
   * manual button can overlap, and two runs would each release videos up to
   * the full early-release amount. A second call joins the run in progress.
   */
  run() {
    if (this.activeRun) {
      logger.info('Cleanup is already running; joining that run');
      return this.activeRun;
    }
    this.activeRun = this.runCleanup().finally(() => { this.activeRun = null; });
    return this.activeRun;
  }

  async runCleanup() {
    const summary = {
      migrated_unpinned: 0,
      invalid_cleaned: 0,
      bytes_freed_migrated: 0,
      bytes_freed_invalid: 0,
      rejected_unpinned: 0,
      bytes_freed_rejected: 0,
      gc_freed_bytes: 0,
      gc_duration: 0,
      released_early: 0,
      bytes_freed_early: 0,
      overdue_pins: 0,
      errors: []
    };

    try {
      // Unpin dormant content (old enough AND no recent real playback -
      // see unpinDormantContent(). Field names below (migrated_*) are kept
      // as-is to avoid an unrelated cleanup_stats schema migration; they
      // now mean "dormant", not "migrated".
      const dormantResult = await this.unpinDormantContent();
      summary.migrated_unpinned = dormantResult.unpinned;
      summary.bytes_freed_migrated = dormantResult.bytesFreed || 0;
      summary.errors.push(...dormantResult.errors);

      // Cleanup invalid content
      const invalidResult = await this.cleanupInvalidContent();
      summary.invalid_cleaned = invalidResult.cleaned;
      summary.bytes_freed_invalid = invalidResult.bytesFreed || 0;
      summary.errors.push(...invalidResult.errors);

      // Unpin rejected pins the player confirms are dead. Counted with the
      // invalid ones in cleanup_stats (no schema change); detailed below.
      const rejectedResult = await this.unpinDeadRejectedContent();
      summary.rejected_unpinned = rejectedResult.unpinned;
      summary.bytes_freed_rejected = rejectedResult.bytesFreed;
      summary.errors.push(...rejectedResult.errors);

      // Run garbage collection
      const gcResult = await this.runGarbageCollection();
      summary.gc_freed_bytes = gcResult.freed;
      summary.gc_duration = gcResult.duration;

      // Still too full after the normal cleanup: let younger videos go too.
      // Measured after the GC, so it only acts on space really in use.
      const early = await this.releaseEarlyIfFull();
      summary.released_early = early.unpinned;
      summary.bytes_freed_early = early.bytesFreed;
      summary.gc_freed_bytes += early.gcFreed;
      summary.gc_duration += early.gcDuration;
      summary.errors.push(...early.errors);

      // Check for overdue pins
      const overdueResult = await this.checkOverduePins();
      summary.overdue_pins = overdueResult.overdue;

      // Update last run time
      await this.db.setConfig('last_gc_run', new Date().toISOString());
      
      // Update cleanup stats for today
      const today = new Date().toISOString().split('T')[0];
      await this.db.updateCleanupStats(today, {
        invalid_pins_removed: summary.invalid_cleaned + summary.rejected_unpinned,
        migrated_pins_unpinned: summary.migrated_unpinned + summary.released_early,
        bytes_freed_invalid: summary.bytes_freed_invalid + summary.bytes_freed_rejected,
        bytes_freed_migrated: summary.bytes_freed_migrated + summary.bytes_freed_early,
        gc_runs: 1 + early.gcRuns,
        gc_duration_seconds: summary.gc_duration,
        gc_bytes_freed: summary.gc_freed_bytes
      });
      
      // Log detailed events
      if (summary.migrated_unpinned > 0) {
        await this.db.logEvent({
          event_type: 'cleanup_migrated',
          severity: 'info',
          message: `Unpinned ${summary.migrated_unpinned} migrated pins (${(summary.bytes_freed_migrated / (1024 * 1024 * 1024)).toFixed(2)} GB)`,
          metadata: { count: summary.migrated_unpinned, bytes: summary.bytes_freed_migrated }
        });
      }
      
      if (summary.invalid_cleaned > 0) {
        await this.db.logEvent({
          event_type: 'cleanup_invalid',
          severity: 'info',
          message: `Cleaned ${summary.invalid_cleaned} invalid pins (${(summary.bytes_freed_invalid / (1024 * 1024 * 1024)).toFixed(2)} GB)`,
          metadata: { count: summary.invalid_cleaned, bytes: summary.bytes_freed_invalid }
        });
      }
      
      if (summary.rejected_unpinned > 0) {
        await this.db.logEvent({
          event_type: 'cleanup_rejected',
          severity: 'info',
          message: `Unpinned ${summary.rejected_unpinned} rejected pins the player no longer plays (${(summary.bytes_freed_rejected / (1024 * 1024 * 1024)).toFixed(2)} GB)`,
          metadata: { count: summary.rejected_unpinned, bytes: summary.bytes_freed_rejected }
        });
      }

      if (summary.gc_freed_bytes > 0) {
        await this.db.logEvent({
          event_type: 'gc_complete',
          severity: 'info',
          message: `GC freed ${(summary.gc_freed_bytes / (1024 * 1024 * 1024)).toFixed(2)} GB in ${summary.gc_duration}s`,
          metadata: { freed: summary.gc_freed_bytes, duration: summary.gc_duration }
        });
      }
      
      // Log event (summary)
      await this.db.logEvent({
        event_type: 'cleanup',
        severity: summary.errors.length > 0 ? 'warning' : 'info',
        message: `Cleanup complete: unpinned ${summary.migrated_unpinned + summary.released_early}, cleaned ${summary.invalid_cleaned}, freed ${summary.gc_freed_bytes} bytes`,
        metadata: summary
      });

      logger.info('Cleanup worker complete:', summary);
      
      return summary;
    } catch (error) {
      await this.db.logEvent({
        event_type: 'cleanup',
        severity: 'error',
        message: error.message
      });
      throw error;
    }
  }
}

// Singleton instance
let instance = null;

function getCleanupWorker() {
  if (!instance) {
    instance = new CleanupWorker();
  }
  return instance;
}

// Export for worker execution
module.exports = {
  run: async () => {
    const worker = getCleanupWorker();
    return await worker.run();
  },
  getCleanupWorker,
  decideRejected
};
