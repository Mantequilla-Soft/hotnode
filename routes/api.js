const express = require('express');
const router = express.Router();
const { getDatabase } = require('../utils/database');
const { getIPFSClient } = require('../utils/ipfs');
const { getDiscordNotifier } = require('../utils/discord');
const { getMongoDBClient } = require('../utils/mongo');
const { videoIdentity } = require('../utils/videoIdentity');
const logger = require('../utils/logger');
const config = require('../utils/config');
const capacity = require('../utils/capacity');

// Import workers for manual execution
const migrationWorker = require('../workers/migrationWorker');
const cleanupWorker = require('../workers/cleanupWorker');
const mongoValidator = require('../workers/mongoValidator');
const { getS3Worker } = require('../workers/s3Worker');
const { getMigratorClient, missingSettings } = require('../utils/migrator');

/**
 * Admin API Endpoints
 * 
 * These endpoints provide control and data for the admin dashboard
 */

// Only a Keychain-verified account in ALLOWED_USERS (utils/auth.js).
const { getAuth, requireAuth } = require('../utils/auth');
const rateLimit = require('express-rate-limit');

// Login attempts per IP: enough for people, not for guessing.
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false });

/**
 * PUBLIC VALIDATION API
 * Used by community nodes to validate CIDs without MongoDB access
 */

/**
 * Validate a single CID
 * POST /api/validate/cid/:cid
 * Public endpoint - no auth required
 */
router.post('/validate/cid/:cid', async (req, res) => {
  try {
    const { cid } = req.params;
    
    if (!cid) {
      return res.status(400).json({ error: 'CID required' });
    }

    // Check if this node has MongoDB access (infrastructure node)
    const nodeType = process.env.NODE_TYPE || 'infrastructure';
    
    if (nodeType !== 'infrastructure') {
      return res.status(503).json({ 
        error: 'This node is not configured as a validation server',
        message: 'Please use an infrastructure node for CID validation'
      });
    }

    const mongo = getMongoDBClient();
    await mongo.connect();
    
    // Shared client (workers use it too): never disconnect it here.
    // Use batch validation method for efficiency (even for single CID)
    const results = await mongo.validateCIDs([cid]);
    const valid = results[0]?.valid || false;
    
    logger.info(`CID validation request: ${cid} - ${valid ? 'VALID' : 'INVALID'}`);
    
    res.json({
      cid,
      valid,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('CID validation failed:', error);
    res.status(500).json({ 
      error: 'Validation failed',
      message: error.message
    });
  }
});

/**
 * Batch validate multiple CIDs
 * POST /api/validate/batch
 * Body: { cids: ["Qm...", "Qm..."] }
 * Public endpoint - no auth required
 */
router.post('/validate/batch', async (req, res) => {
  try {
    const { cids } = req.body;
    
    if (!cids || !Array.isArray(cids) || cids.length === 0) {
      return res.status(400).json({ error: 'Array of CIDs required' });
    }

    // Limit batch size
    if (cids.length > 100) {
      return res.status(400).json({ error: 'Maximum 100 CIDs per batch' });
    }

    if (!cids.every(cid => typeof cid === 'string' && cid.length > 0 && cid.length <= 128)) {
      return res.status(400).json({ error: 'Each CID must be a non-empty string' });
    }

    // Check if this node has MongoDB access (infrastructure node)
    const nodeType = process.env.NODE_TYPE || 'infrastructure';
    
    if (nodeType !== 'infrastructure') {
      return res.status(503).json({ 
        error: 'This node is not configured as a validation server',
        message: 'Please use an infrastructure node for CID validation'
      });
    }

    const mongo = getMongoDBClient();
    await mongo.connect();
    
    // Shared client (workers use it too): never disconnect it here.
    const results = await mongo.validateCIDs(cids);
    
    const validCount = results.filter(r => r.valid).length;
    logger.info(`Batch CID validation: ${validCount}/${cids.length} valid`);
    
    res.json({
      results,
      summary: {
        total: cids.length,
        valid: validCount,
        invalid: cids.length - validCount
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    logger.error('Batch CID validation failed:', error);
    res.status(500).json({ 
      error: 'Validation failed',
      message: error.message
    });
  }
});

/**
 * Login with Hive Keychain: a one-time challenge, signed with the posting key.
 */
router.get('/auth/challenge', authLimiter, (req, res) => {
  try {
    res.json(getAuth().challenge(req.query.user));
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message });
  }
});

router.post('/auth/verify', authLimiter, async (req, res) => {
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
    logger.error('Login refused: SESSION_SECRET must be set (at least 32 characters)');
    return res.status(500).json({ error: 'Login is not configured on this node (SESSION_SECRET)' });
  }
  let who;
  try {
    who = await getAuth().verify(req.body || {});
  } catch (error) {
    logger.warn(`Failed login for @${String((req.body || {}).user || '?').slice(0, 20)}: ${error.message}`);
    return res.status(401).json({ error: error.message });
  }
  // A fresh session id on login (no session fixation).
  req.session.regenerate((err) => {
    if (err) {
      logger.error('Session error:', err);
      return res.status(500).json({ error: 'Login failed' });
    }
    req.session.user = who.user;
    logger.info(`Login: @${who.user}${who.authorized ? '' : ' (not in ALLOWED_USERS, read-only)'}`);
    res.json({ success: true, user: who.user, authorized: who.authorized });
  });
});

/**
 * Logout endpoint
 */
router.post('/auth/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      logger.error('Logout error:', err);
      return res.status(500).json({ error: 'Logout failed' });
    }
    res.json({ success: true });
  });
});

/**
 * Who is logged in, and may they act?
 */
router.get('/auth/status', (req, res) => {
  const user = req.session.user || null;
  const authorized = getAuth().isAllowed(user);
  res.json({ authenticated: authorized, user, authorized });
});

/**
 * Toggle hot node enabled/disabled
 */
router.post('/config/toggle', requireAuth, async (req, res) => {
  try {
    const db = getDatabase();
    const discord = getDiscordNotifier();
    
    // Get current status
    const currentStatus = (await db.getConfig('enabled')) === 'true';
    const newStatus = !currentStatus;
    
    // Update status
    await db.setConfig('enabled', newStatus ? 'true' : 'false');
    
    // Log event
    await db.logEvent({
      event_type: 'config_change',
      severity: 'warning',
      message: `Hot node ${newStatus ? 'enabled' : 'disabled'}`
    });
    
    // Get stats for notification
    const pinStats = await db.getPinStats();
    const ipfs = getIPFSClient();
    let diskUsage = 0;
    try {
      const repoStat = await ipfs.repoStat();
      diskUsage = Math.round((repoStat.RepoSize / repoStat.StorageMax) * 100);
    } catch (error) {
      // Ignore
    }
    
    // Send Discord notification
    await discord.notifyHealthChange(newStatus, {
      pending_migration: pinStats.pending_migration,
      disk_usage_percent: diskUsage,
      total_pins: pinStats.total
    });
    
    logger.info(`Hot node ${newStatus ? 'enabled' : 'disabled'}`);
    
    res.json({ success: true, enabled: newStatus });
  } catch (error) {
    logger.error('Failed to toggle status:', error);
    res.status(500).json({ error: 'Failed to toggle status' });
  }
});

/**
 * Update configuration value
 */
router.post('/config/update', requireAuth, async (req, res) => {
  try {
    const { key, value } = req.body;
    
    if (!key || value === undefined) {
      return res.status(400).json({ error: 'Key and value required' });
    }
    
    const db = getDatabase();
    await db.setConfig(key, value);
    
    logger.info(`Config updated: ${key} = ${value}`);
    
    res.json({ success: true });
  } catch (error) {
    logger.error('Failed to update config:', error);
    res.status(500).json({ error: 'Failed to update config' });
  }
});

/**
 * Capacity thresholds (ingestion cutoff and alert levels)
 */
router.get('/settings/capacity', async (req, res) => {
  try {
    const db = getDatabase();
    res.json({
      success: true,
      thresholds: await capacity.getThresholds(db),
      paused: await capacity.isPaused(db)
    });
  } catch (error) {
    logger.error('Failed to get capacity settings:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/settings/capacity', requireAuth, async (req, res) => {
  try {
    const db = getDatabase();
    const fields = Object.keys(capacity.THRESHOLD_KEYS);
    const thresholds = {};
    for (const field of fields) thresholds[field] = req.body?.[field];

    const invalid = capacity.validateThresholds(thresholds);
    if (invalid) {
      return res.status(400).json({ success: false, error: invalid });
    }

    await capacity.saveThresholds(db, thresholds);

    // Apply the new cutoff now rather than on the next /health poll, and
    // without the hysteresis band, so raising the cutoff takes effect at once.
    let repoPercent = null;
    try {
      repoPercent = capacity.repoUsagePercent(await getIPFSClient().repoStat());
    } catch (error) {
      logger.error('Failed to read repo usage after capacity change:', error);
    }
    const state = await capacity.evaluateCapacity(
      db,
      repoPercent,
      ({ paused, repoPercent: pct, thresholds: t }) =>
        getDiscordNotifier().notifyCapacityChange(paused, pct, t),
      { reset: true }
    );

    await db.logEvent({
      event_type: 'config_change',
      severity: 'info',
      message: `Capacity thresholds updated: stop ${thresholds.stop_percent}%, resume ${thresholds.resume_percent}%`,
      metadata: thresholds
    });
    logger.info('Capacity thresholds updated:', thresholds);

    res.json({ success: true, thresholds: state.thresholds, paused: state.paused, repo_percent: repoPercent });
  } catch (error) {
    logger.error('Failed to update capacity settings:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * Get all configuration
 */
router.get('/config', async (req, res) => {
  try {
    const db = getDatabase();
    const config = await db.getAllConfig();
    
    res.json({ config });
  } catch (error) {
    logger.error('Failed to get config:', error);
    res.status(500).json({ error: 'Failed to get config' });
  }
});

/**
 * Get pin statistics
 */
router.get('/pins/stats', async (req, res) => {
  try {
    const db = getDatabase();
    const stats = await db.getPinStats();
    
    res.json(stats);
  } catch (error) {
    logger.error('Failed to get pin stats:', error);
    res.status(500).json({ error: 'Failed to get pin stats' });
  }
});

/**
 * Search/list pins
 */
router.get('/pins', async (req, res) => {
  try {
    const { status, limit = 50, offset = 0 } = req.query;
    const db = getDatabase();
    
    let sql = 'SELECT * FROM pins';
    const params = [];
    
    if (status) {
      sql += ' WHERE status = ?';
      params.push(status);
    }
    
    sql += ' ORDER BY added_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit, 10), parseInt(offset, 10));
    
    const pins = await db.all(sql, params);
    
    res.json({ pins });
  } catch (error) {
    logger.error('Failed to list pins:', error);
    res.status(500).json({ error: 'Failed to list pins' });
  }
});

/**
 * Download overdue pins as text file
 */
router.get('/pins/overdue/download', async (req, res) => {
  try {
    const db = getDatabase();
    
    // Get overdue pins (older than 7 days and not migrated)
    const sql = `
      SELECT cid FROM pins 
      WHERE julianday('now') - julianday(added_at) > 7 
      AND migrated = 0
      ORDER BY added_at ASC
    `;
    const pins = await db.all(sql);
    
    // Create text content with one CID per line
    const textContent = pins.map(pin => pin.cid).join('\n');
    
    // Set headers for file download
    res.setHeader('Content-Type', 'text/plain');
    res.setHeader('Content-Disposition', `attachment; filename="overdue-pins-${new Date().toISOString().split('T')[0]}.txt"`);
    
    res.send(textContent);
  } catch (error) {
    logger.error('Failed to download overdue pins:', error);
    res.status(500).json({ error: 'Failed to download overdue pins' });
  }
});

/**
 * Get specific pin details
 */
router.get('/pins/:cid', async (req, res) => {
  try {
    const { cid } = req.params;
    const db = getDatabase();
    
    const pin = await db.getPin(cid);
    
    if (!pin) {
      return res.status(404).json({ error: 'Pin not found' });
    }
    
    res.json({ pin });
  } catch (error) {
    logger.error('Failed to get pin:', error);
    res.status(500).json({ error: 'Failed to get pin' });
  }
});

/**
 * Manual pin add
 * Uses a short timeout (2 min) for quick validation
 * For long-running pins, use POST /api/boost instead
 */
router.post('/pins/add', requireAuth, async (req, res) => {
  try {
    const { cid } = req.body;
    
    if (!cid) {
      return res.status(400).json({ error: 'CID required' });
    }
    
    const db = getDatabase();
    const ipfs = getIPFSClient();
    
    // Quick check if CID is resolvable before attempting to pin
    logger.info(`Checking if CID ${cid} is resolvable...`);
    const canResolve = await ipfs.canResolve(cid);
    
    if (!canResolve) {
      logger.warn(`CID ${cid} is not resolvable on the IPFS network`);
      return res.status(400).json({ 
        error: 'CID not resolvable', 
        message: 'This content does not exist or is not available on the IPFS network. If this is a large file, try using the Boost API instead.'
      });
    }
    
    // Pin to IPFS with short timeout for manual operations (2 minutes)
    // This prevents the daemon from getting stuck on slow/unavailable content
    // For large files, users should use the Boost API which supports longer timeouts
    try {
      await ipfs.pinAdd(cid, true, 120000);
    } catch (pinError) {
      // If pinning fails, log it but don't crash
      logger.error(`Pin failed for ${cid}:`, pinError.message);
      
      // Try to remove any partial pin
      try {
        await ipfs.pinRm(cid).catch(() => {});
      } catch (cleanupError) {
        // Ignore cleanup errors
      }
      
      // Check if this was a timeout
      if (pinError.message.includes('Timeout')) {
        throw new Error(`Pin timed out after 2 minutes. For large files, use the Boost API with progress tracking.`);
      }
      
      throw new Error(`Failed to pin CID: ${pinError.message}`);
    }
    
    // Get size
    const size = await ipfs.getCIDSize(cid);
    
    // Which video it is, for the Pins page links and retention (as pin
    // discovery does). A Mongo problem just leaves it unmatched.
    let video = null;
    try {
      video = await getMongoDBClient().getVideoMetadata(cid);
    } catch (e) {
      logger.warn(`Video lookup for ${cid} failed: ${e.message}`);
    }

    // Add to database
    await db.insertPin({
      cid,
      size_bytes: size,
      status: 'pending',
      notes: 'Manually added',
      ...videoIdentity(video)
    });
    
    logger.info(`Manually pinned: ${cid}`);
    
    res.json({ success: true, cid, size });
  } catch (error) {
    logger.error('Failed to add pin:', error);
    res.status(500).json({ error: 'Failed to add pin', message: error.message });
  }
});

/**
 * Manual pin remove
 */
router.post('/pins/remove', requireAuth, async (req, res) => {
  try {
    const { cid } = req.body;
    
    if (!cid) {
      return res.status(400).json({ error: 'CID required' });
    }
    
    const db = getDatabase();
    const ipfs = getIPFSClient();
    const s3 = getS3Worker();
    const s3On = await s3.isOn();

    // S3 target: only a copy the migrator confirmed may leave this node.
    if (s3On) {
      // An untracked CID has no confirmed copy either.
      const pin = await db.getPin(cid);
      if (!pin || pin.s3_state !== 'copied') {
        return res.status(409).json({ error: 'Not copied to S3', message: `The S3 copy isn't confirmed (${(pin && pin.s3_state) || 'not requested'}); migrate it first` });
      }
      let ready;
      try {
        ready = await s3.checkBeforeUnpin(pin, { force: true });
      } catch (error) {
        return res.status(503).json({ error: 'S3 check failed', message: `Kept here: the migrator could not confirm the S3 copy (${error.message})` });
      }
      if (!ready.ok) return res.status(409).json({ error: 'Not ready to unpin', message: `Kept here: ${ready.reason}. Try again later.` });
    }
    
    // Unpin from IPFS
    await ipfs.pinRm(cid);
    
    // Update database
    await db.updatePin(cid, {
      unpinned: 1,
      unpinned_at: new Date().toISOString(),
      notes: 'Manually unpinned'
    });
    
    logger.info(`Manually unpinned: ${cid}`);

    // Then the player goes straight to S3 (retried hourly if this fails).
    const archived = s3On ? await s3.archiveAfterUnpin(cid) : null;
    
    res.json({ success: true, cid, archived });
  } catch (error) {
    logger.error('Failed to remove pin:', error);
    res.status(500).json({ error: 'Failed to remove pin', message: error.message });
  }
});

/**
 * Check if pin exists on supernode
 */
router.post('/pins/check-supernode', requireAuth, async (req, res) => {
  try {
    const { cid } = req.body;
    
    if (!cid) {
      return res.status(400).json({ error: 'CID required' });
    }
    
    const axios = require('axios');
    
    const requestUrl = `${config.supernode.api}/api/v0/pin/ls?arg=${cid}`;
    logger.info(`🔍 SUPERNODE CHECK - Starting verification for CID: ${cid}`);
    logger.info(`   Request URL: ${requestUrl}`);
    logger.info(`   Supernode API: ${config.supernode.api}`);
    logger.info(`   Timeout: ${config.supernode.timeout_ms || 30000}ms`);
    
    // Check supernode - validateStatus allows us to handle all HTTP responses
    const response = await axios.post(
      requestUrl,
      null,
      {
        timeout: config.supernode.timeout_ms || 30000,
        validateStatus: () => true  // Don't throw on any status code
      }
    );
    
    logger.info(`📊 SUPERNODE RESPONSE - Status: ${response.status}`);
    logger.info(`   Response data type: ${typeof response.data}`);
    logger.info(`   Response data: ${JSON.stringify(response.data)}`);
    logger.info(`   Has Keys: ${!!(response.data && response.data.Keys)}`);
    logger.info(`   Has Message: ${!!(response.data && response.data.Message)}`);
    if (response.data && response.data.Keys) {
      logger.info(`   CID in Keys: ${!!(response.data.Keys[cid])}`);
      logger.info(`   Keys object: ${JSON.stringify(response.data.Keys)}`);
    }
    if (response.data && response.data.Message) {
      logger.info(`   Message: ${response.data.Message}`);
    }
    
    // Pin exists ONLY if Keys object contains the CID
    // Any error (permission denied, not pinned, etc) = NOT FOUND
    let exists = false;
    let reason = 'unknown';
    
    // Check if the response has valid data with Keys containing the CID
    // This is the ONLY way we consider a pin as "exists"
    if (response.data && response.data.Keys && response.data.Keys[cid]) {
      exists = true;
      reason = 'CID found in Keys object';
      logger.info(`✅ LOGIC BRANCH: ${reason}`);
    } else if (response.status !== 200) {
      // Non-200 status (500 permission denied, etc) = NOT FOUND
      exists = false;
      const msg = response.data?.Message || 'Unknown error';
      reason = `HTTP ${response.status}: ${msg}`;
      logger.info(`❌ LOGIC BRANCH: ${reason}`);
    } else if (response.data && response.data.Message) {
      // 200 with error message means NOT FOUND (not pinned, etc)
      exists = false;
      reason = `Error message: ${response.data.Message}`;
      logger.info(`❌ LOGIC BRANCH: ${reason}`);
    } else if (typeof response.data === 'string') {
      exists = !response.data.includes('not pinned');
      reason = `String response check: ${exists ? 'no "not pinned" text' : 'contains "not pinned"'}`;
      logger.info(`📝 LOGIC BRANCH: ${reason}`);
    } else {
      exists = false;
      reason = 'No Keys, no Message, not string - treating as NOT FOUND';
      logger.info(`⚠️  LOGIC BRANCH: ${reason}`);
    }
    
    logger.info(`🎯 FINAL RESULT for ${cid}: ${exists ? 'EXISTS ✅' : 'NOT FOUND ❌'}`);
    logger.info(`   Reason: ${reason}`);
    logger.info(`─────────────────────────────────────────────────────────────`);
    
    res.json({ success: true, exists, cid, reason });
  } catch (error) {
    logger.error('❌ SUPERNODE CHECK ERROR:', error.message);
    res.status(500).json({ error: 'Failed to check supernode', message: error.message });
  }
});

/**
 * Mark pin as migrated (when verified on supernode)
 */
router.post('/pins/mark-migrated', requireAuth, async (req, res) => {
  try {
    const { cid } = req.body;
    
    if (!cid) {
      return res.status(400).json({ error: 'CID required' });
    }
    
    const db = getDatabase();
    
    // Update database to mark as migrated
    await db.updatePin(cid, {
      migrated: 1,
      migrated_at: new Date().toISOString(),
      notes: 'Verified on supernode, marked as migrated'
    });
    
    logger.info(`Marked as migrated: ${cid}`);
    
    res.json({ success: true, cid });
  } catch (error) {
    logger.error('Failed to mark as migrated:', error);
    res.status(500).json({ error: 'Failed to mark as migrated', message: error.message });
  }
});

/**
 * Scan nginx logs for uploaded pins and add them to database
 * Actually scans IPFS for all current pins and syncs with database
 */
router.post('/pins/scan-logs', requireAuth, async (req, res) => {
  try {
    const db = getDatabase();
    const ipfs = getIPFSClient();
    
    logger.info('Scanning IPFS for pins...');
    
    // Get all pins from IPFS
    const pinsResult = await ipfs.pinLs();
    const ipfsPins = pinsResult.Keys || {};
    const ipfsCIDs = Object.keys(ipfsPins);
    
    logger.info(`Found ${ipfsCIDs.length} pins in IPFS`);
    
    let added = 0;
    let alreadyExists = 0;
    const errors = [];
    
    // Process each CID
    for (const cid of ipfsCIDs) {
      try {
        // Check if already in database
        const existing = await db.getPin(cid);
        
        if (existing) {
          alreadyExists++;
          continue;
        }
        
        // Get size
        const size = await ipfs.getCIDSize(cid);
        
        // Add to database
        await db.insertPin({
          cid,
          size_bytes: size,
          status: 'pending',
          notes: 'Discovered from IPFS pin scan'
        });
        
        added++;
        logger.info(`Added pin from IPFS scan: ${cid}`);
        
      } catch (error) {
        errors.push(`${cid}: ${error.message}`);
        logger.error(`Failed to process CID ${cid}:`, error);
      }
    }
    
    const summary = {
      success: true,
      scanned: ipfsCIDs.length,
      added,
      alreadyExists,
      errors: errors.slice(0, 5)
    };
    
    logger.info('IPFS pin scan complete:', summary);
    
    res.json(summary);
  } catch (error) {
    logger.error('Failed to scan IPFS pins:', error);
    res.status(500).json({ error: 'Failed to scan IPFS pins', message: error.message });
  }
});

/**
 * Trigger migration for specific pin
 */
router.post('/pins/migrate', requireAuth, async (req, res) => {
  try {
    const { cid } = req.body;
    
    if (!cid) {
      return res.status(400).json({ error: 'CID required' });
    }
    
    const db = getDatabase();
    const worker = migrationWorker.getMigrationWorker();
    
    // Get pin from database
    const pin = await db.getPin(cid);
    if (!pin) {
      return res.status(404).json({ error: 'Pin not found' });
    }
    
    // S3 target: ask the migrator for this one now (any age). The result
    // arrives as an event; the page shows it as the pin's S3 state.
    const s3 = getS3Worker();
    if (await s3.isOn()) {
      try {
        const answer = await s3.requestOne(cid);
        logger.info(`Manual S3 copy requested for ${cid}: ${answer?.status}`);
        const message = answer?.status === 'rejected'
          ? `The migrator can't copy it: ${answer.reason}${answer.detail ? ` (${answer.detail})` : ''}`
          : answer?.status === 'already_copied' ? 'Already in S3; recording it' : 'Copy to S3 requested. The Pins page shows it once the migrator reports back.';
        return res.status(answer?.status === 'rejected' ? 409 : 200).json({ success: answer?.status !== 'rejected', cid, status: answer?.status, message });
      } catch (e) {
        return res.status(e.status || 502).json({ success: false, error: e.message, message: e.message });
      }
    }

    // Check if already migrated
    if (pin.migrated) {
      return res.status(400).json({ error: 'Pin already migrated', message: 'This pin is already marked as migrated' });
    }
    
    logger.info(`Manual migration triggered for ${cid}`);
    
    // Respond immediately and process in background
    res.json({ 
      success: true, 
      cid,
      message: 'Migration started in background. Check pin status in a few moments.'
    });
    
    // Process migration in background (don't await)
    setImmediate(async () => {
      try {
        // First, check if pin already exists on supernode
        const alreadyPinned = await worker.verifySupernodePin(cid);
        
        if (alreadyPinned) {
          // Pin already exists on supernode, just mark as migrated
          logger.info(`Pin already exists on supernode: ${cid}`);
          
          await db.updatePin(cid, {
            migrated: 1,
            migrated_at: new Date().toISOString(),
            notes: 'Already pinned on supernode (manual check)'
          });
          
          logger.info(`✓ Marked as migrated (already existed): ${cid}`);
        } else {
          // Pin doesn't exist, add it to supernode
          logger.info(`Migrating: ${cid} (${(pin.size_bytes / (1024 * 1024)).toFixed(2)}MB)`);
          await worker.pinToSupernode(cid, pin.size_bytes);
          
          // Wait a moment for pin to propagate
          await worker.sleep(2000);
          
          // Verify pin exists on supernode
          const verified = await worker.verifySupernodePin(cid);
          
          if (verified) {
            // Update database
            await db.updatePin(cid, {
              migrated: 1,
              migrated_at: new Date().toISOString(),
              notes: 'Manually migrated'
            });
            
            logger.info(`✓ Successfully migrated manually: ${cid}`);
          } else {
            throw new Error('Supernode verification failed after pinning');
          }
        }
      } catch (migrationError) {
        // Update retry count
        const newRetryCount = (pin.retry_count || 0) + 1;
        await db.updatePin(cid, {
          retry_count: newRetryCount,
          last_retry_at: new Date().toISOString(),
          notes: `Manual migration failed: ${migrationError.message}`
        });
        
        logger.error(`✗ Manual migration failed for ${cid}:`, migrationError.message);
      }
    });
  } catch (error) {
    logger.error('Failed to start migration:', error);
    res.status(500).json({ error: 'Failed to start migration', message: error.message });
  }
});

/**
 * Migration target: 'supernode' (pin it there, the old way) or 's3' (ask
 * snapie-migrator). Switching to s3 needs the migrator's settings in .env
 * and the migrator answering with our token.
 */
router.get('/settings/migration-target', async (req, res) => {
  try {
    const db = getDatabase();
    const target = await db.getMigrationTarget();
    const missing = missingSettings();
    const ping = missing.length ? null : await getMigratorClient().ping();
    res.json({ success: true, target, migrator: { missing, ping } });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/settings/migration-target', requireAuth, async (req, res) => {
  try {
    const { target } = req.body || {};
    if (!['supernode', 's3'].includes(target)) return res.status(400).json({ success: false, error: 'target must be supernode or s3' });
    if (target === 's3') {
      const missing = missingSettings();
      if (missing.length) return res.status(409).json({ success: false, error: `Set in .env first: ${missing.join(', ')}` });
      const ping = await getMigratorClient().ping();
      if (!ping.ok) return res.status(409).json({ success: false, error: `Migrator not usable: ${ping.detail}` });
    }
    const db = getDatabase();
    const before = await db.getMigrationTarget();
    await db.setConfig('migration_target', target);
    await db.logEvent({
      event_type: 'config_change',
      severity: 'info',
      message: `Migration target: ${before} → ${target}`,
      metadata: { before, target }
    });
    logger.info(`Migration target changed: ${before} -> ${target}`);
    res.json({ success: true, target });
  } catch (error) {
    logger.error('Failed to change migration target:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * Trigger immediate migration run
 */
router.post('/migration/run', requireAuth, async (req, res) => {
  try {
    logger.info('Manual migration triggered');
    
    // Run migration worker asynchronously
    migrationWorker.run()
      .then(result => {
        logger.info('Manual migration completed:', result);
      })
      .catch(error => {
        logger.error('Manual migration failed:', error);
      });
    
    res.json({ success: true, message: 'Migration started' });
  } catch (error) {
    logger.error('Failed to start migration:', error);
    res.status(500).json({ error: 'Failed to start migration' });
  }
});

/**
 * Trigger MongoDB validation of pending pins
 */
router.post('/validators/mongo', requireAuth, async (req, res) => {
  try {
    logger.info('Manual MongoDB validation triggered');
    
    // Run validator worker asynchronously
    mongoValidator.run()
      .then(result => {
        logger.info('Manual MongoDB validation completed:', result);
      })
      .catch(error => {
        logger.error('Manual MongoDB validation failed:', error);
      });
    
    res.json({ success: true, message: 'MongoDB validation started' });
  } catch (error) {
    logger.error('Failed to start MongoDB validation:', error);
    res.status(500).json({ error: 'Failed to start validation' });
  }
});

/**
 * Trigger garbage collection
 */
router.post('/gc/run', requireAuth, async (req, res) => {
  try {
    logger.info('Manual GC triggered');
    
    // Run cleanup worker asynchronously
    cleanupWorker.run()
      .then(result => {
        logger.info('Manual GC completed:', result);
      })
      .catch(error => {
        logger.error('Manual GC failed:', error);
      });
    
    res.json({ success: true, message: 'Garbage collection started' });
  } catch (error) {
    logger.error('Failed to start GC:', error);
    res.status(500).json({ error: 'Failed to start GC' });
  }
});

/**
 * Get traffic stats
 */
router.get('/stats/:period', async (req, res) => {
  try {
    const { period } = req.params;
    const { limit = 24 } = req.query;
    
    if (!['hourly', 'daily', 'weekly', 'monthly'].includes(period)) {
      return res.status(400).json({ error: 'Invalid period' });
    }
    
    const db = getDatabase();
    const stats = await db.getTrafficStats(period, parseInt(limit, 10));
    
    res.json({ stats });
  } catch (error) {
    logger.error('Failed to get stats:', error);
    res.status(500).json({ error: 'Failed to get stats' });
  }
});

/**
 * Get comprehensive stats summary
 * Returns aggregated stats for 7, 30, and 90 day periods
 */
router.get('/stats/summary/all', async (req, res) => {
  try {
    const db = getDatabase();
    
    // Get migration stats for different periods
    const migration7 = await db.getMigrationStatsSummary(7);
    const migration30 = await db.getMigrationStatsSummary(30);
    const migration90 = await db.getMigrationStatsSummary(90);
    
    // Get cleanup stats for different periods
    const cleanup7 = await db.getCleanupStatsSummary(7);
    const cleanup30 = await db.getCleanupStatsSummary(30);
    const cleanup90 = await db.getCleanupStatsSummary(90);
    
    // Get pin stats
    const pinStats = await db.getPinStats();
    
    // healthReporter samples system metrics every 6h, so a "last hour"
    // window was empty 5 hours out of 6. Report the latest sample plus a
    // 24h average/peak (4 samples) instead.
    const latestMetrics = await db.getLatestSystemMetrics();
    const systemMetrics = await db.getSystemMetricsAverage(24);
    const serving = await db.getServingStats(90);
    
    // Get recent GC logs
    const gcLogs = await db.getRecentGCLogs(10);
    
    res.json({
      pins: {
        total: pinStats.total || 0,
        pending: pinStats.pending || 0,
        pending_migration: pinStats.pending_migration || 0,
        migrated: pinStats.migrated || 0,
        invalid: pinStats.invalid || 0,
        overdue: pinStats.overdue || 0,
        active: serving?.active || 0,
        watched_90d: serving?.watched || 0,
        watched_90d_bytes: serving?.watched_bytes || 0
      },
      migration: {
        days_7: {
          success: migration7?.total_success || 0,
          failures: migration7?.total_failures || 0,
          bytes_migrated: migration7?.total_bytes_migrated || 0,
          max_retries: migration7?.total_max_retries || 0
        },
        days_30: {
          success: migration30?.total_success || 0,
          failures: migration30?.total_failures || 0,
          bytes_migrated: migration30?.total_bytes_migrated || 0,
          max_retries: migration30?.total_max_retries || 0
        },
        days_90: {
          success: migration90?.total_success || 0,
          failures: migration90?.total_failures || 0,
          bytes_migrated: migration90?.total_bytes_migrated || 0,
          max_retries: migration90?.total_max_retries || 0
        }
      },
      cleanup: {
        days_7: {
          invalid_removed: cleanup7?.total_invalid_removed || 0,
          migrated_unpinned: cleanup7?.total_migrated_unpinned || 0,
          bytes_freed_invalid: cleanup7?.total_bytes_freed_invalid || 0,
          bytes_freed_migrated: cleanup7?.total_bytes_freed_migrated || 0,
          gc_runs: cleanup7?.total_gc_runs || 0,
          gc_duration: cleanup7?.total_gc_duration || 0,
          gc_bytes_freed: cleanup7?.total_gc_bytes_freed || 0
        },
        days_30: {
          invalid_removed: cleanup30?.total_invalid_removed || 0,
          migrated_unpinned: cleanup30?.total_migrated_unpinned || 0,
          bytes_freed_invalid: cleanup30?.total_bytes_freed_invalid || 0,
          bytes_freed_migrated: cleanup30?.total_bytes_freed_migrated || 0,
          gc_runs: cleanup30?.total_gc_runs || 0,
          gc_duration: cleanup30?.total_gc_duration || 0,
          gc_bytes_freed: cleanup30?.total_gc_bytes_freed || 0
        },
        days_90: {
          invalid_removed: cleanup90?.total_invalid_removed || 0,
          migrated_unpinned: cleanup90?.total_migrated_unpinned || 0,
          bytes_freed_invalid: cleanup90?.total_bytes_freed_invalid || 0,
          bytes_freed_migrated: cleanup90?.total_bytes_freed_migrated || 0,
          gc_runs: cleanup90?.total_gc_runs || 0,
          gc_duration: cleanup90?.total_gc_duration || 0,
          gc_bytes_freed: cleanup90?.total_gc_bytes_freed || 0
        }
      },
      system: {
        latest: latestMetrics ? {
          timestamp: latestMetrics.timestamp,
          cpu: latestMetrics.cpu_usage_percent,
          memory_percent: latestMetrics.memory_percent,
          disk_percent: latestMetrics.disk_percent,
          disk_used_gb: latestMetrics.disk_used_gb,
          disk_total_gb: latestMetrics.disk_total_gb
        } : null,
        // null, not 0, when no sample landed in the window
        cpu_avg_24h: systemMetrics?.avg_cpu ?? null,
        cpu_max_24h: systemMetrics?.max_cpu ?? null,
        memory_avg_24h: systemMetrics?.avg_memory ?? null
      },
      gc_history: gcLogs
    });
  } catch (error) {
    logger.error('Failed to get stats summary:', error);
    res.status(500).json({ error: 'Failed to get stats summary' });
  }
});

/**
 * Get system metrics history
 */
router.get('/stats/system/:hours', async (req, res) => {
  try {
    const { hours = 24 } = req.params;
    const db = getDatabase();
    
    const metrics = await db.getSystemMetrics(parseInt(hours, 10));
    
    res.json({ metrics });
  } catch (error) {
    logger.error('Failed to get system metrics:', error);
    res.status(500).json({ error: 'Failed to get system metrics' });
  }
});

/**
 * Get migration stats history
 */
router.get('/stats/migration/:days', async (req, res) => {
  try {
    const { days = 30 } = req.params;
    const db = getDatabase();
    
    const stats = await db.getMigrationStats(parseInt(days, 10));
    
    res.json({ stats });
  } catch (error) {
    logger.error('Failed to get migration stats:', error);
    res.status(500).json({ error: 'Failed to get migration stats' });
  }
});

/**
 * Get cleanup stats history
 */
router.get('/stats/cleanup/:days', async (req, res) => {
  try {
    const { days = 30 } = req.params;
    const db = getDatabase();
    
    const stats = await db.getCleanupStats(parseInt(days, 10));
    
    res.json({ stats });
  } catch (error) {
    logger.error('Failed to get cleanup stats:', error);
    res.status(500).json({ error: 'Failed to get cleanup stats' });
  }
});

/**
 * Get recent events
 */
router.get('/events', requireAuth, async (req, res) => {
  try {
    const { limit = 50, type } = req.query;
    const db = getDatabase();
    
    let events;
    if (type) {
      events = await db.getEventsByType(type, parseInt(limit, 10));
    } else {
      events = await db.getRecentEvents(parseInt(limit, 10));
    }
    
    res.json({ events });
  } catch (error) {
    logger.error('Failed to get events:', error);
    res.status(500).json({ error: 'Failed to get events' });
  }
});

/**
 * Get GC logs
 */
router.get('/gc/logs', requireAuth, async (req, res) => {
  try {
    const { limit = 10 } = req.query;
    const db = getDatabase();
    
    const logs = await db.getRecentGCLogs(parseInt(limit, 10));
    
    res.json({ logs });
  } catch (error) {
    logger.error('Failed to get GC logs:', error);
    res.status(500).json({ error: 'Failed to get GC logs' });
  }
});

/**
 * Get recent log lines from combined.log
 */
router.get('/logs/recent', requireAuth, async (req, res) => {
  try {
    const { lines = 50 } = req.query;
    const fs = require('fs');
    const path = require('path');
    
    const logPath = path.join(__dirname, '..', 'logs', 'combined.log');
    
    if (!fs.existsSync(logPath)) {
      return res.json({ logs: [], message: 'No log file found' });
    }
    
    // Read last N lines efficiently
    const content = fs.readFileSync(logPath, 'utf8');
    const allLines = content.trim().split('\n');
    const recentLines = allLines.slice(-parseInt(lines, 10));
    
    // Parse JSON log lines
    const parsedLogs = recentLines.map(line => {
      try {
        return JSON.parse(line);
      } catch {
        return { level: 'info', message: line, timestamp: '' };
      }
    }).reverse(); // Most recent first
    
    res.json({ logs: parsedLogs });
  } catch (error) {
    logger.error('Failed to get recent logs:', error);
    res.status(500).json({ error: 'Failed to get logs' });
  }
});

/**
 * Test Discord webhook
 */
router.post('/discord/test', requireAuth, async (req, res) => {
  try {
    const discord = getDiscordNotifier();
    
    if (!discord.isEnabled()) {
      return res.status(400).json({ error: 'Discord webhook not configured' });
    }
    
    await discord.sendTest();
    
    res.json({ success: true, message: 'Test notification sent' });
  } catch (error) {
    logger.error('Failed to send test notification:', error);
    res.status(500).json({ error: 'Failed to send test notification' });
  }
});

/**
 * Heal overdue pins - check supernode and update database
 * POST /api/pins/heal-overdue
 */
router.post('/pins/heal-overdue', requireAuth, async (req, res) => {
  try {
    const s3 = getS3Worker();
    if (await s3.isOn()) {
      const r = await s3.catchUp();
      return res.json({ success: true, message: `Asked the migrator about ${r.checked} unanswered request(s); ${r.updated} updated, ${r.archived} archived`, estimated_duration: 'done', count: r.checked });
    }
    const db = getDatabase();
    const worker = migrationWorker.getMigrationWorker();

    // Get overdue pins
    const overduePins = await db.getOverduePins();
    
    if (overduePins.length === 0) {
      return res.json({ 
        success: true, 
        healed: 0, 
        stillOverdue: 0,
        message: 'No overdue pins to heal'
      });
    }
    
    const estimatedMinutes = Math.ceil(overduePins.length * 10 / 60);
    
    logger.info(`Healing ${overduePins.length} overdue pins in background...`);
    
    // Return immediately to avoid HTTP timeout
    res.json({ 
      success: true, 
      message: `Healing ${overduePins.length} pins in background`,
      estimated_duration: `~${estimatedMinutes} minutes`,
      count: overduePins.length
    });
    
    // Process healing in background
    setImmediate(async () => {
      let healed = 0;
      let stillOverdue = 0;
      let errors = 0;
      
      // Check each pin serially with delay
      for (let i = 0; i < overduePins.length; i++) {
        const pin = overduePins[i];
        
        try {
          const existsOnSupernode = await worker.verifySupernodePin(pin.cid);
          
          if (existsOnSupernode) {
            await db.updatePin(pin.cid, {
              migrated: 1,
              migrated_at: new Date().toISOString(),
              notes: 'Healed by manual verification'
            });
            healed++;
            
            await db.logEvent({
              event_type: 'healing',
              severity: 'info',
              message: `Pin ${pin.cid} healed via manual verification`,
              metadata: JSON.stringify({ cid: pin.cid })
            });
          } else {
            stillOverdue++;
          }
          
          // 10-second delay between checks
          if (i < overduePins.length - 1) {
            await new Promise(resolve => setTimeout(resolve, 10000));
          }
        } catch (error) {
          errors++;
          logger.error(`Error healing ${pin.cid}:`, error.message);
        }
      }
      
      logger.info(`Healing complete: ${healed} healed, ${stillOverdue} still overdue, ${errors} errors`);
      
      // Log final summary
      await db.logEvent({
        event_type: 'healing_complete',
        severity: 'info',
        message: `Manual healing completed: ${healed} healed, ${stillOverdue} still overdue`,
        metadata: JSON.stringify({ healed, stillOverdue, errors, manual: true })
      });
    });
  } catch (error) {
    logger.error('Failed to start healing:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
