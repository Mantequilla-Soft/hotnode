// Load environment variables first
require('dotenv').config();

const express = require('express');
const session = require('express-session');
const path = require('path');
const cron = require('node-cron');
const { getDatabase } = require('./utils/database');
const { getIPFSClient } = require('./utils/ipfs');
const logger = require('./utils/logger');
const config = require('./utils/config');
const { getAuth } = require('./utils/auth');

// Import workers
const mongoValidator = require('./workers/mongoValidator');
const migrationWorker = require('./workers/migrationWorker');
const cleanupWorker = require('./workers/cleanupWorker');
const statsAggregator = require('./workers/statsAggregator');
const pinDiscoveryWorker = require('./workers/pinDiscoveryWorker');
const healthReporter = require('./workers/healthReporter');
const { getHealingWorker } = require('./workers/healingWorker');
const syncLastServedWorker = require('./workers/syncLastServedWorker');

// Import routes
const healthRoutes = require('./routes/health');
const adminRoutes = require('./routes/admin');
const apiRoutes = require('./routes/api');
const publicRoutes = require('./routes/public');
const { createS3CallbackRouter } = require('./routes/s3Callback');
const { getS3Worker } = require('./workers/s3Worker');

logger.info('Configuration loaded successfully');
if (!getAuth().allowedCount()) logger.warn('ALLOWED_USERS is empty: nobody can log in to change anything');
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) logger.warn('SESSION_SECRET is missing or short: Keychain login is refused until it is set');

// Initialize Express app
const app = express();
const PORT = config.hotnode.port || 3101;

// Events from snapie-migrator: signed over the raw body, so this is mounted
// before express.json() parses it (routes/s3Callback.js).
app.use('/api/s3/callback', createS3CallbackRouter());

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// trust proxy
app.set('trust proxy',1);

// Session configuration
app.use(session({
  secret: process.env.SESSION_SECRET || 'hotnode-secret-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: false,
    httpOnly: true,
    // Another site can't make a logged-in admin's browser send a write.
    sameSite: 'strict',
    maxAge: 24 * 60 * 60 * 1000 // 24 hours
  }
}));

// Make auth status available to all views
app.use((req, res, next) => {
  // Logged in with Keychain AND in ALLOWED_USERS (re-checked every request).
  res.locals.user = req.session.user || null;
  res.locals.isAuthenticated = getAuth().isAllowed(req.session.user);
  next();
});

// View engine setup
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Make config available to views
app.locals.config = config;
app.locals.rejectionLabel = require('./utils/s3Labels').rejectionLabel;

// Routes
app.use('/health', healthRoutes);
app.use('/api/public', publicRoutes);
app.use('/api', apiRoutes);
app.use('/', adminRoutes);

// Error handling middleware
app.use((err, req, res, next) => {
  logger.error('Express error:', err);
  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Database initialization
async function initializeDatabase() {
  try {
    const db = getDatabase();
    await db.connect();
    logger.info('Database connected successfully');
    return db;
  } catch (error) {
    logger.error('Database initialization failed:', error);
    throw error;
  }
}

// Schedule workers
function scheduleWorkers() {
  logger.info('Scheduling workers...');

  // Pin Discovery Worker - Every hour at :05 (runs first to discover new pins)
  cron.schedule('5 * * * *', async () => {
    logger.info('Running pin discovery worker...');
    try {
      await pinDiscoveryWorker.run();
    } catch (error) {
      logger.error('Pin discovery worker failed:', error);
    }
  });

  // MongoDB Validator - Every 30 minutes
  cron.schedule('*/30 * * * *', async () => {
    logger.info('Running MongoDB validator worker...');
    try {
      await mongoValidator.run();
    } catch (error) {
      logger.error('MongoDB validator worker failed:', error);
    }
  });

  // Sync Last-Served Worker - Every RETENTION_SYNC_INTERVAL_HOURS (default 4h)
  // Pulls last_served_at from Mongo's view-heatmaps so the cleanup worker's
  // dormancy check has fresh data without a live cross-DB lookup per pin.
  // `0 */N * * *` is only valid for N in 1-23; NaN or >23 would throw at
  // schedule time and take startup down with it.
  const syncHours = Math.min(23, Math.max(1, Number(config.retention.sync_interval_hours) || 4));
  cron.schedule(`0 */${syncHours} * * *`, async () => {
    logger.info('Running sync last-served worker...');
    try {
      await syncLastServedWorker.run();
    } catch (error) {
      logger.error('Sync last-served worker failed:', error);
    }
  });

  // Migration Worker - Every 12 hours (at :00 and :12)
  cron.schedule('0 */12 * * *', async () => {
    logger.info('Running migration worker...');
    try {
      await migrationWorker.run();
    } catch (error) {
      logger.error('Migration worker failed:', error);
    }
  });

  // S3 catch-up - Every hour at :25 (S3 target only): requests that never got
  // an event, and unpinned copies whose flip to archived hasn't happened.
  cron.schedule('25 * * * *', async () => {
    try {
      const s3 = getS3Worker();
      if (await s3.isOn()) await s3.catchUp();
    } catch (error) {
      logger.error('S3 catch-up failed:', error);
    }
  });

  // Cleanup Worker - Daily at 2 AM
  cron.schedule(config.cleanup.gc_schedule || '0 2 * * *', async () => {
    logger.info('Running cleanup worker...');
    try {
      await cleanupWorker.run();
    } catch (error) {
      logger.error('Cleanup worker failed:', error);
    }
  });

  // Overdue Pin Alert - Every hour at :15. Alerts only; overdue pins never
  // take the node out of rotation (see checkOverduePins()).
  cron.schedule('15 * * * *', async () => {
    try {
      await cleanupWorker.getCleanupWorker().checkOverduePins();
    } catch (error) {
      logger.error('Overdue pin alert failed:', error);
    }
  });

  // Healing Worker - Daily at 3 AM
  cron.schedule('0 3 * * *', async () => {
    logger.info('Running healing worker...');
    try {
      const healingWorker = getHealingWorker();
      await healingWorker.run();
    } catch (error) {
      logger.error('Healing worker failed:', error);
    }
  });

  // Stats Aggregator - Every hour
  cron.schedule('0 * * * *', async () => {
    logger.info('Running stats aggregator worker...');
    try {
      await statsAggregator.run();
    } catch (error) {
      logger.error('Stats aggregator worker failed:', error);
    }
  });

  // Health Reporter - Every 6 hours
  cron.schedule('0 */6 * * *', async () => {
    logger.info('Running health reporter worker...');
    try {
      await healthReporter.run();
    } catch (error) {
      logger.error('Health reporter worker failed:', error);
    }
  });

  logger.info('All workers scheduled successfully');
}

// Graceful shutdown
async function shutdown(signal) {
  logger.info(`Received ${signal}, shutting down gracefully...`);
  
  try {
    const db = getDatabase();
    await db.close();
    logger.info('Database connections closed');
    
    process.exit(0);
  } catch (error) {
    logger.error('Error during shutdown:', error);
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Start server
async function start() {
  try {
    // Initialize database
    const db = await initializeDatabase();
    
    // Initialize migration config settings (with graceful fallback)
    try {
      await db.initMigrationConfig();
      logger.info('Migration configuration initialized');
    } catch (error) {
      logger.warn('Failed to initialize migration config, will use defaults:', error.message);
      // App continues - migration worker will use fallback values
    }
    
    // Verify IPFS connection
    const ipfs = getIPFSClient();
    try {
      const ipfsInfo = await ipfs.id();
      logger.info(`Connected to IPFS node: ${ipfsInfo.ID}`);
    } catch (error) {
      logger.warn('Failed to connect to IPFS. Service will start but may not function properly.');
    }
    
    // Schedule workers
    scheduleWorkers();
    
    // Start HTTP server
    app.listen(PORT, () => {
      logger.info(`🚀 Hot Node Service started on port ${PORT}`);
      logger.info(`📊 Dashboard: http://localhost:${PORT}`);
      logger.info(`💓 Health check: http://localhost:${PORT}/health`);
      logger.info(`🏷️  Node name: ${config.hotnode.name}`);
    });
  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }
}

// Start the application
start();

module.exports = app;
