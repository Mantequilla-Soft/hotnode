const { getDatabase } = require('../utils/database');
const { getDiscordNotifier } = require('../utils/discord');
const { getMigratorClient } = require('../utils/migrator');
const logger = require('../utils/logger');
const config = require('../utils/config');

/**
 * S3 copies through snapie-migrator (issue #19). Replaces the supernode
 * migration when Settings → migration target is "s3".
 *
 * The hotnode copies nothing itself. It asks the migrator (on this VPS) by
 * CID, keeps one record per pin (pins.s3_*), and learns the outcome from the
 * migrator's signed events (routes/s3Callback.js):
 *
 *   NULL → requested → copied → (unpin here) → archived
 *                    ↘ failed (retried with backoff when retryable)
 *                    ↘ rejected (permanent: not a video the player can serve from S3)
 *
 * "copied" is what lets cleanup unpin a pin (cleanupWorker.js). After the
 * unpin, the migrator flips the video to `archived` so the player goes
 * straight to S3; until then the player still falls back to S3 on its own.
 *
 * The same file can be posted again after it was copied. That new post has no
 * S3 link until the CID is requested again, and the migrator won't archive a
 * CID while any of its posts lacks one. So: checkBeforeUnpin() asks for the
 * missing links while the file is still here, and archiveAfterUnpin() does the
 * same for a pin that already left. The pin stays `copied` meanwhile, with
 * s3_error_code = REPOST_NOT_COPIED and s3_attempts counting those requests.
 */

const HOUR = 3600 * 1000;
const MAX_ATTEMPTS = 5;                 // failed copies asked again, then an alert
const STALE_REQUEST_HOURS = 6;          // no event this long: look the CID up
const REPOST_NOT_COPIED = 'repost_not_copied';

class S3Worker {
  constructor({ db = getDatabase(), client = getMigratorClient(), discord = getDiscordNotifier(), now = () => Date.now() } = {}) {
    this.db = db;
    this.client = client;
    this.discord = discord;
    this.now = now;
  }

  iso(t = this.now()) { return new Date(t).toISOString(); }
  today() { return this.iso().split('T')[0]; }

  async isOn() { return (await this.db.getMigrationTarget()) === 's3'; }

  // ------------------------------------------------------------ requests

  /** Ask for up to `limit` eligible pins (the migration worker's batch). */
  async requestBatch(limit) {
    const pins = await this.db.getPinsForS3Request(config.migration.start_after_days, limit);
    if (!pins.length) return { requested: 0, rejected: 0, already: 0, answers: [] };
    const sentAt = this.iso();
    let answers;
    try {
      answers = await this.client.requestCids(pins.map((p) => p.cid));
    } catch (e) {
      for (const a of e.accepted || []) await this.applyAnswer(a, sentAt);
      throw e;
    }
    const counts = { requested: 0, rejected: 0, already: 0, answers };
    for (const a of answers) {
      await this.applyAnswer(a, sentAt);
      if (a.status === 'rejected') counts.rejected++;
      else if (a.status === 'already_copied') counts.already++;
      else counts.requested++;
    }
    return counts;
  }

  /** The admin's Migrate button: ask for one pin now, whatever its age. */
  async requestOne(cid) {
    const pin = await this.db.getPin(cid);
    if (!pin) throw Object.assign(new Error('Pin not found'), { status: 404 });
    if (['copied', 'archived'].includes(pin.s3_state)) throw Object.assign(new Error(`Already ${pin.s3_state} in S3`), { status: 400 });
    if (pin.unpinned) throw Object.assign(new Error('Not pinned here any more; the migrator could not read it from this node'), { status: 400 });
    const sentAt = this.iso();
    const [answer] = await this.client.requestCids([cid]);
    await this.applyAnswer(answer, sentAt);
    return answer;
  }

  /**
   * Record the migrator's answer to a request sent at `sentAt`. One
   * conditional UPDATE, because an event for the same CID may already have
   * arrived while the answers were being applied: a copy (copied, archived)
   * is never overwritten, nor a failure recorded after the request was sent.
   */
  async applyAnswer(a, sentAt = this.iso()) {
    if (!a?.cid) return;
    // COALESCE: a NULL comparison would make the whole condition NULL (no update).
    const keep = `COALESCE(s3_state, '') IN ('copied', 'archived') OR (COALESCE(s3_state, '') = 'failed' AND COALESCE(last_retry_at, '') > ?)`;
    if (a.status === 'rejected') {
      await this.db.run(`UPDATE pins SET s3_state = 'rejected', s3_error_code = ?, s3_error = ?, s3_retryable = 0, s3_next_attempt_at = NULL
        WHERE cid = ? AND NOT (${keep})`, [a.reason || 'rejected', a.detail || null, a.cid, sentAt]);
      logger.warn(`S3 copy rejected for ${a.cid}: ${a.reason}${a.detail ? ` (${a.detail})` : ''}`);
      return;
    }
    // queued, in_progress, already_copied: the event follows.
    await this.db.run(`UPDATE pins SET s3_state = 'requested', s3_requested_at = ? WHERE cid = ? AND NOT (${keep})`,
      [this.iso(), a.cid, sentAt]);
  }

  // ------------------------------------------------------------ events

  /** One verified event from the migrator. Idempotency is the caller's (s3_events). */
  async handleEvent(ev) {
    const pin = await this.db.getPin(ev.cid);
    if (!pin) { logger.info(`S3 ${ev.event} event for ${ev.cid}, which isn't a pin here; ignored`); return; }
    if (ev.event === 'copied') return this.markCopied(pin, { s3_url: ev.s3_url, s3_car_url: ev.s3_car_url, bytes: ev.bytes, warnings: ev.warnings });
    if (ev.event === 'failed') return this.markFailed(pin, { code: ev.error?.code, message: ev.error?.message, retryable: ev.retryable });
    if (ev.event === 'archived') return this.markArchived(pin);
    logger.warn(`Unknown S3 event "${ev.event}" for ${ev.cid}; ignored`);
  }

  async markCopied(pin, { s3_url, s3_car_url, bytes, warnings = [] }) {
    const first = !['copied', 'archived'].includes(pin.s3_state);
    await this.db.updatePin(pin.cid, {
      s3_state: pin.s3_state === 'archived' ? 'archived' : 'copied',
      s3_url: s3_url || pin.s3_url || null,
      s3_car_url: s3_car_url || pin.s3_car_url || null,
      s3_bytes: Number.isFinite(bytes) ? bytes : pin.s3_bytes ?? null,
      s3_copied_at: pin.s3_copied_at || this.iso(),
      s3_error_code: null, s3_error: null, s3_retryable: null, s3_next_attempt_at: null,
      // `migrated` keeps meaning "safe off this node", so the overdue counts,
      // health report and stats keep working unchanged.
      migrated: 1,
      migrated_at: pin.migrated_at || this.iso(),
      notes: warnings.length ? `Copied to S3 (${warnings.length} warning(s): ${warnings[0]})` : 'Copied to S3',
    });
    if (first && !pin.migrated) {
      await this.db.updateMigrationStats(this.today(), { success_count: 1, bytes_migrated: pin.size_bytes || bytes || 0 });
    }
    if (first) logger.info(`✓ Copied to S3: ${pin.cid}`);
    // Already unpinned here (before the copy was confirmed): flip it now.
    if (pin.unpinned) await this.archiveAfterUnpin(pin.cid);
  }

  async markFailed(pin, { code, message, retryable }) {
    // A late failure (an older attempt) never undoes a confirmed copy.
    if (['copied', 'archived'].includes(pin.s3_state)) {
      logger.warn(`Ignored a stale S3 failure for ${pin.cid}: already ${pin.s3_state}`);
      return;
    }
    const attempts = (pin.s3_attempts || 0) + 1;
    const again = !!retryable && attempts < MAX_ATTEMPTS;
    await this.db.updatePin(pin.cid, {
      s3_state: 'failed', s3_error_code: code || 'unknown', s3_error: message || null,
      s3_attempts: attempts, s3_retryable: again ? 1 : 0,
      s3_next_attempt_at: again ? this.iso(this.now() + HOUR * 2 ** (attempts - 1)) : null,
      retry_count: attempts, last_retry_at: this.iso(), notes: `S3 copy failed: ${code}${message ? `: ${message}` : ''}`,
    });
    await this.db.updateMigrationStats(this.today(), { failure_count: 1, ...(again ? {} : { max_retries_reached: 1 }) });
    logger.error(`✗ S3 copy failed for ${pin.cid}: ${code} (${message}); ${again ? `retry ${attempts + 1} later` : 'giving up'}`);
    if (!again) {
      await this.discord.send(
        '❌ S3 copy gave up',
        [`**CID:** ${pin.cid}`, pin.owner ? `**Video:** ${pin.embed_url || `${pin.owner}/${pin.permlink}`}` : null, `**Error:** ${code}${message ? `: ${message}` : ''}`,
          `**Attempts:** ${attempts}`, '', 'The pin stays here. Retry it from the Pins page once the cause is fixed.'].filter(Boolean).join('\n'),
        'red',
      ).catch((e) => logger.error('Discord alert failed:', e.message));
    }
  }

  async markArchived(pin) {
    await this.db.updatePin(pin.cid, {
      s3_state: 'archived', s3_archived_at: pin.s3_archived_at || this.iso(),
      s3_error_code: null, s3_error: null, s3_retryable: null, s3_next_attempt_at: null,
    });
  }

  // ------------------------------------------------------------ after unpin

  /**
   * May this copied pin leave the node? Only when every post that uses the
   * file has its S3 link, or no post uses it any more. A post without one gets
   * it requested here. Throws when the migrator can't answer: keep the pin.
   * `force` (the admin's button) skips the wait between requests.
   * → { ok, reason? }
   */
  async checkBeforeUnpin(pin, { force = false } = {}) {
    const st = await this.client.cidState(pin.cid);
    if (['copied', 'archived'].includes(st?.state) || st?.reason === 'not_in_mongo') return { ok: true };
    if (st?.state === 'in_progress') return { ok: false, reason: 'a copy to S3 is still in progress' };
    if (!st?.reason && st?.documents?.some((d) => d.kind === 'eligible')) {
      await this.requestRepostCopy(pin, { force });
      return { ok: false, reason: 'a newer post of the same file has no S3 link yet' };
    }
    return { ok: false, reason: `the migrator does not confirm the S3 copy (${st?.reason || st?.state || 'no answer'})` };
  }

  /**
   * Ask the migrator to copy a file again for posts made after the first copy.
   * Backs off 1 h, doubling; after MAX_ATTEMPTS it alerts once and stops
   * asking. Success comes back as a `copied` event, which clears the count.
   */
  async requestRepostCopy(pin, { force = false } = {}) {
    const counting = pin.s3_error_code === REPOST_NOT_COPIED;
    const before = counting ? pin.s3_attempts || 0 : 0;
    if (!force && counting) {
      if (Date.parse(pin.s3_next_attempt_at) > this.now()) return;
      if (before >= MAX_ATTEMPTS) { await this.waitADay(pin.cid); return; }
    }
    const attempts = before + 1;
    // Recorded before asking: the `copied` event can arrive before the answer.
    await this.db.updatePin(pin.cid, {
      s3_error_code: REPOST_NOT_COPIED, s3_error: 'a newer post of the same file has no S3 link yet',
      s3_attempts: attempts, s3_retryable: attempts < MAX_ATTEMPTS ? 1 : 0,
      s3_next_attempt_at: this.iso(this.now() + HOUR * 2 ** (Math.min(attempts, MAX_ATTEMPTS) - 1)),
    });
    let outcome;
    try {
      const [answer] = await this.client.requestCids([pin.cid]);
      outcome = answer?.status === 'rejected' ? `rejected: ${answer.reason}${answer.detail ? ` (${answer.detail})` : ''}` : answer?.status;
      if (answer?.status === 'in_progress') {   // still working on the last one: not a new attempt
        await this.db.run('UPDATE pins SET s3_attempts = ?, s3_retryable = 1 WHERE cid = ? AND s3_error_code = ?', [before, pin.cid, REPOST_NOT_COPIED]);
        return;
      }
    } catch (e) {
      outcome = e.message;
    }
    logger.info(`Asked for S3 links for newer posts of ${pin.cid} (attempt ${attempts}/${MAX_ATTEMPTS}): ${outcome}`);
    if (attempts === MAX_ATTEMPTS) {
      await this.discord.send(
        '❌ A repost has no S3 link',
        [`**CID:** ${pin.cid}`, `**Attempts:** ${attempts}`, `**Last answer:** ${outcome}`, '',
          'The file is in S3, but a newer post of it does not point there. This was the last automatic request.'].join('\n'),
        'red',
      ).catch((e) => logger.error('Discord alert failed:', e.message));
    }
  }

  /** Given up asking: only look again daily, in case someone fixed it. */
  async waitADay(cid) {
    await this.db.updatePin(cid, { s3_next_attempt_at: this.iso(this.now() + 24 * HOUR) });
  }

  /** Ask for the flip to `archived`. A failure is retried by catchUp(); playback is unaffected meanwhile. */
  async archiveAfterUnpin(cid) {
    try {
      await this.client.archive(cid);
      const pin = await this.db.getPin(cid);
      if (pin) await this.markArchived(pin);
      return true;
    } catch (e) {
      if (e.code === 'not_in_mongo') {
        // No post uses this file any more, so there is nothing to flip.
        const pin = await this.db.getPin(cid);
        if (pin) await this.markArchived(pin);
        logger.info(`No post uses ${cid} any more; archived without a flip`);
        return true;
      }
      logger.warn(`Archive flip for ${cid} failed (${e.code || e.message}); retried later`);
      if (e.code === 'not_copied') {
        const pin = await this.db.getPin(cid);
        if (pin) await this.requestRepostCopy(pin);
      }
      return false;
    }
  }

  // ------------------------------------------------------------ catching up

  /** Hourly: requests that never got an event, and unpinned copies not yet archived. */
  async catchUp() {
    const summary = { checked: 0, updated: 0, archived: 0, errors: [] };
    for (const pin of await this.db.getStaleS3Requests(STALE_REQUEST_HOURS)) {
      summary.checked++;
      try {
        if (await this.applyState(pin, await this.client.cidState(pin.cid))) summary.updated++;
      } catch (e) {
        summary.errors.push(`${pin.cid}: ${e.message}`);
        if (!e.status) break;   // the migrator is down: try the rest next hour
      }
    }
    for (const pin of await this.db.getPinsToArchive()) {
      if (Date.parse(pin.s3_next_attempt_at) > this.now()) continue;   // its repost was asked for; waiting
      if (await this.archiveAfterUnpin(pin.cid)) summary.archived++;
    }
    if (summary.checked || summary.archived) logger.info(`S3 catch-up: ${JSON.stringify(summary)}`);
    return summary;
  }

  /** Take the migrator's view of a CID (GET /api/cids/:cid). → true if anything changed. */
  async applyState(pin, st) {
    switch (st?.state) {
      case 'copied':
      case 'archived': {
        const doc = st.documents?.find((d) => d.s3_url) || {};
        const last = st.last_event?.event === 'copied' ? st.last_event : {};
        await this.markCopied(pin, { s3_url: doc.s3_url || last.s3_url, s3_car_url: last.s3_car_url, bytes: last.bytes });
        if (st.state === 'archived') await this.markArchived(await this.db.getPin(pin.cid));
        return true;
      }
      case 'failed': {
        const ev = st.last_event?.event === 'failed' ? st.last_event : { error: { code: 'unknown' }, retryable: true };
        await this.markFailed(pin, { code: ev.error?.code, message: ev.error?.message, retryable: ev.retryable });
        return true;
      }
      case 'in_progress':
        return false;
      default:
        // unknown: never asked (a lost request), or not a video it can copy.
        if (st?.reason) await this.applyAnswer({ cid: pin.cid, status: 'rejected', reason: st.reason });
        else await this.db.updatePin(pin.cid, { s3_state: null, s3_requested_at: null });
        return true;
    }
  }
}

let instance = null;
function getS3Worker() {
  if (!instance) instance = new S3Worker();
  return instance;
}

module.exports = { S3Worker, getS3Worker, MAX_ATTEMPTS, STALE_REQUEST_HOURS, REPOST_NOT_COPIED };
