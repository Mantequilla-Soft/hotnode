/**
 * Wording and filters for S3 copy states on the dashboard and Pins page.
 * Display only: validation and cleanup never use this.
 */

// ?s3= on the Pins page → SQL condition. Anything else is matched as a state.
const S3_FILTERS = {
  none: 's3_state IS NULL',
  in_s3: "s3_state IN ('copied', 'archived')",
  rejected_held: "s3_state = 'rejected' AND unpinned = 0",
};

/** → { sql, params } to append to a pins query. */
function s3FilterSql(s3) {
  if (!s3) return { sql: '', params: [] };
  if (Object.hasOwn(S3_FILTERS, s3)) return { sql: ` AND ${S3_FILTERS[s3]}`, params: [] };
  return { sql: ' AND s3_state = ?', params: [s3] };
}

// How cleanupWorker starts the note on a rejected pin it checked and unpinned.
const CLEANUP_NOTE = 'Unpinned (rejected by migrator): ';

// Extra column for a rejected pin: the newest file pinned later for the same
// video. Its presence means the rejected file was replaced, whether or not the
// newer one has reached S3 (it can be stuck in a conflict itself).
const REPLACED_BY_SQL = `CASE WHEN s3_state = 'rejected' THEN (
  SELECT n.cid FROM pins n
  WHERE n.owner = pins.owner AND n.permlink = pins.permlink AND n.added_at > pins.added_at
  ORDER BY n.added_at DESC LIMIT 1) END AS replaced_by`;

/**
 * Why a pin was rejected, in plain words → { label, detail }. Says "replaced"
 * or "expired" only when recorded: by a newer pin for the same video
 * (replaced_by), or by cleanup, which asked the player (notes).
 */
function rejectionLabel(pin) {
  // Only cleanup's own notes: a failed copy's error text can linger here too.
  const notes = (pin.notes || '').startsWith(CLEANUP_NOTE) ? pin.notes : '';
  if (/replaced: post plays/.test(notes)) return { label: 'replaced by newer file', detail: 'The video link played a newer file, not this one, when cleanup checked.' };
  if (/expired story/.test(notes)) return { label: 'expired story', detail: 'The player no longer shows this story.' };
  if (/encoding failed/.test(notes)) return { label: 'encoding failed', detail: 'The player shows a placeholder.' };

  switch (pin.s3_error_code) {
    case 'not_in_mongo':
      if (pin.replaced_by) return { label: 'replaced by newer file', detail: `A newer file was pinned for this video: ${pin.replaced_by}` };
      return { label: 'file not in Mongo', detail: 'No video record uses this file. If the video link plays, it is playing a different file.' };
    case 'not_ready':
      return { label: 'not ready', detail: 'An expired story, or a video whose encode is unfinished or failed.' };
    case 'conflict':
      return { label: 'conflict: needs a look', detail: `${pin.s3_error || 'The video already has a different S3 copy.'} This file is not in S3.` };
    default:
      return { label: pin.s3_error_code || 'unknown reason', detail: pin.s3_error || '' };
  }
}

module.exports = { s3FilterSql, rejectionLabel, REPLACED_BY_SQL };
