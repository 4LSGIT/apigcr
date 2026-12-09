// lib/logWriteAlert.js
//
/**
 * A send's log row that the database refused because a column it names is
 * missing (ER_BAD_FIELD_ERROR) — raised as ONE error-severity alert per table
 * per UTC day (Follow-ups F1b review, 2026-12-09).
 *
 * Why it exists: phoneService.logToTable and the three email adapters' logEmail
 * write rc_messages_log / email_log fire-and-forget, so a refused INSERT used to
 * leave only a console.error. The sends still go out, but nothing logs them, and
 * mailboxSendService.checkBudget counts the comms hub's daily send cap FROM
 * email_log, so the cap fails open. The realistic cause is a backend that landed
 * before its migration (F1b: `sent_by`, scripts/followupsF1bSentBy.js). A
 * missing column is never transient, so the alert is `error` on its first
 * occurrence (CLAUDE.md alert severity convention).
 *
 * Dedup: lib/alerting's dedup_key, `<group>:error:<UTC date>` (the
 * phoneConsentService / commsTranscribeSweep convention), so a burst of sends
 * records one alert row a day per table.
 *
 * Contract: NEVER throws and is never awaited by a send path. Any other error
 * code is left to the caller's console.error, as before.
 */
'use strict';

function utcDate() { return new Date().toISOString().slice(0, 10); }

/**
 * @param {object} db     the pool the log INSERT ran on
 * @param {string} table  'rc_messages_log' | 'email_log'
 * @param {Error}  err    what the INSERT rejected with
 * @param {string} where  the writer, for the message (e.g. 'phoneService')
 */
function reportLogWriteFailure(db, table, err, where) {
  try {
    if (!err || err.code !== 'ER_BAD_FIELD_ERROR') return;
    const groupKey = `log_write_missing_column:${table}`;
    // Lazy: lib/alerting → emailService → the adapters → this module.
    const { alert } = require('./alerting');
    Promise.resolve(alert(db, {
      source: 'send_log',
      kind: 'log_write_missing_column',
      group_key: groupKey,
      severity: 'error',
      title: `Sends are going out without a ${table} row`,
      message: `${where}: ${String(err.message || err).slice(0, 300)} — every send is refused its log row until the column exists. `
        + 'Most likely the backend deployed before its migration (Follow-ups F1b: node scripts/followupsF1bSentBy.js --apply). '
        + (table === 'email_log' ? 'The comms hub daily send cap counts email_log, so it is not enforced meanwhile.' : ''),
      context: { table, where, code: err.code },
      dedup_key: `${groupKey}:error:${utcDate()}`,
    })).catch(() => {});
  } catch (_) { /* never into the send path */ }
}

module.exports = { reportLogWriteFailure };
