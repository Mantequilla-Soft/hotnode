const axios = require('axios');
const config = require('./config');

/**
 * What the live 3speak player plays for a video, as seen by viewers.
 *
 * The migrator rejects some pins as not worth copying (an expired story, a
 * failed encode, an old upload that a re-upload replaced). Those rejections
 * come from Mongo, and a Mongo record can be wrong or out of date, so before
 * the hotnode lets one of those pins go it asks the player itself:
 * GET <player>/api/embed?v=<owner>/<permlink>, the same call the embed page
 * makes. Only a clear answer counts; anything else is 'unknown' and the pin
 * stays.
 *
 * → { verdict, status, otherCids }
 *   - plays_this: one of the player's video URLs contains this CID
 *   - placeholder: the player shows a stand-in clip (isPlaceholder: true);
 *     `status` and `storyExpired` say why
 *   - plays_other: the player plays a different CID (`otherCids`)
 *   - unknown: no answer, an error, or an answer that fits none of the above
 */
const CID_RE = /\b(Qm[1-9A-HJ-NP-Za-km-z]{44}|baf[a-z2-7]{56,})\b/g;
const URL_FIELDS = ['videoUrl', 'videoUrlFallback1', 'videoUrlFallback2', 'videoUrlFallback3'];

function cidsIn(body) {
  const found = new Set();
  for (const field of URL_FIELDS) {
    const raw = body?.[field];
    if (typeof raw !== 'string') continue;
    let text = raw;
    // The player wraps IPFS URLs in its HLS proxy: /hls?u=<encoded url>.
    try { text = `${raw} ${decodeURIComponent(raw)}`; } catch { /* keep raw */ }
    for (const m of text.matchAll(CID_RE)) found.add(m[1]);
  }
  return found;
}

/** Classify a player /api/embed answer for `cid`. Pure, for tests. */
function classifyPlayerAnswer(body, cid) {
  if (!body || body.success !== true) return { verdict: 'unknown', reason: 'player gave no answer' };
  const status = typeof body.status === 'string' ? body.status : null;
  const storyExpired = body.storyExpired === true;
  const cids = cidsIn(body);
  if (cids.has(cid)) return { verdict: 'plays_this', status, storyExpired };
  if (body.isPlaceholder === true) return { verdict: 'placeholder', status, storyExpired };
  if (cids.size) return { verdict: 'plays_other', status, storyExpired, otherCids: [...cids] };
  return { verdict: 'unknown', status, storyExpired, reason: 'no video URL in the answer' };
}

async function checkPlayback(owner, permlink, cid, { get = axios.get, baseUrl = config.player.api_url, timeoutMs = 15000 } = {}) {
  if (!owner || !permlink) return { verdict: 'unknown', reason: 'no owner/permlink' };
  const url = `${baseUrl.replace(/\/+$/, '')}/api/embed?v=${encodeURIComponent(owner)}/${encodeURIComponent(permlink)}`;
  try {
    const res = await get(url, { timeout: timeoutMs, validateStatus: () => true });
    if (res.status !== 200) return { verdict: 'unknown', reason: `player answered HTTP ${res.status}` };
    return classifyPlayerAnswer(res.data, cid);
  } catch (error) {
    return { verdict: 'unknown', reason: `player unreachable: ${error.message}` };
  }
}

module.exports = { checkPlayback, classifyPlayerAnswer };
