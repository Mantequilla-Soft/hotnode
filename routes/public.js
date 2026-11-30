const express = require('express');
const rateLimit = require('express-rate-limit');
const { getMongoDBClient } = require('../utils/mongo');
const logger = require('../utils/logger');

const router = express.Router();

/**
 * PUBLIC CID CHECK - for third-party apps
 *
 * GET /api/public/cid/:cid  ->  { cid, valid }
 *
 * `valid` is the same answer the MongoDB validator gives the dashboard: the
 * CID is a 3Speak video (legacy `videos.video_v2` or `embed-video.manifest_cid`).
 * Read-only, no auth, CORS-open, rate-limited per IP, cached in memory so
 * outside traffic barely touches Mongo.
 *
 * Community nodes keep using POST /api/validate/* (routes/api.js).
 */

// CIDv0 (Qm + 44 base58) or CIDv1 base32 (bafy..., bafk...). Anything else
// never reaches Mongo.
const CID_RE = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,100})$/;

// A video stays a video, so hits are kept longer than misses (a miss may be a
// video that's just been uploaded).
const TTL_VALID_MS = 10 * 60 * 1000;
const TTL_INVALID_MS = 60 * 1000;
const CACHE_MAX = 10000;
const cache = new Map();

function cached(cid) {
  const hit = cache.get(cid);
  if (!hit) return null;
  if (hit.expires < Date.now()) { cache.delete(cid); return null; }
  return hit.valid;
}

function remember(cid, valid) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(cid, { valid, expires: Date.now() + (valid ? TTL_VALID_MS : TTL_INVALID_MS) });
}

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, slow down' }
});

// Any origin may call this: websites, and desktop apps whose web views send
// `Origin: null` (Electron file://) or custom schemes (tauri://, app://).
// No cookies are involved, so `*` is safe. Preflights echo whatever headers
// the app asks to send (an app adding e.g. Authorization or X-App-Version
// must not be blocked by a header we ignore anyway), and the rate-limit
// headers are exposed so browser code can back off.
const EXPOSED = 'RateLimit-Policy, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After';

router.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.set('Access-Control-Expose-Headers', EXPOSED);
  if (req.method === 'OPTIONS') {
    const asked = req.get('Access-Control-Request-Headers');
    if (asked) res.set('Access-Control-Allow-Headers', asked);
    res.set('Access-Control-Max-Age', '86400');
    res.vary('Access-Control-Request-Headers');
    return res.sendStatus(204);
  }
  next();
});

router.get('/cid/:cid', limiter, async (req, res) => {
  const cid = String(req.params.cid || '').trim();

  if (!CID_RE.test(cid)) {
    return res.status(400).json({ error: 'Not a valid CID' });
  }

  // Only infrastructure nodes have the video database.
  if ((process.env.NODE_TYPE || 'infrastructure') !== 'infrastructure') {
    return res.status(503).json({ error: 'This node does not answer CID checks' });
  }

  let valid = cached(cid);
  if (valid === null) {
    try {
      // Shared client - never disconnect it here, the workers use it too.
      valid = await getMongoDBClient().validateCID(cid);
      remember(cid, valid);
    } catch (error) {
      // An outage is not "invalid": tell the caller to retry.
      logger.error(`Public CID check failed for ${cid}:`, error);
      return res.status(503).json({ error: 'Check unavailable, try again later' });
    }
  }

  res.set('Cache-Control', `public, max-age=${valid ? TTL_VALID_MS / 1000 : TTL_INVALID_MS / 1000}`);
  res.json({ cid, valid });
});

router._cache = cache; // tests

module.exports = router;
