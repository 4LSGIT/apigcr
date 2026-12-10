// lib/internal_functions/followupDigest.js
//
/**
 * Follow-ups F3 — the recurring entry point (ref/FOLLOWUPS_DESIGN.md §6 "Digest"):
 *   followup_digest   the daily follow-ups email to each person whose time has
 *                     come (their days and time, My Settings), once per office day
 *
 * Auto-scanned by index.js: dropping this file in registers the function.
 *
 * Why a function of its own: no existing one can carry it — run_task_digest
 * refreshes task statuses and texts, lead_summary is per workflow,
 * mail_bounce_digest mails IT. Its own switch, ledger and recipients.
 *
 * CTA: DENIED (services/ctaService.js CTA_FN_DENYLIST) — plumbing that mails
 * staff their lists; no public link may start it.
 *
 * Everything — who is due, the once-a-day ledger, the content — lives in
 * services/followupDigestService.js: read its header. Safe to invoke by hand
 * beside the recurring job: the ledger's UNIQUE (user_id, digest_date) claim
 * makes a second run skip whoever the first has claimed. The return value is
 * what the job stores in job_results.output_data.
 */

const fns = {};

fns.followup_digest = async (_params = {}, db) => {
  const digest = require('../../services/followupDigestService'); // lazy require (convention)
  const output = await digest.runTick(db);
  console.log(
    `[FOLLOWUPS DIGEST] enabled=${output.enabled}${output.stop ? ` stop=${output.stop}` : ''} due=${output.due} sent=${output.sent} ` +
    `empty=${output.empty} failed=${output.failed} skipped=${output.skipped} stuck_alerts=${output.stuck_alerts}`
  );
  return { success: true, output };
};

fns.followup_digest.__meta = {
  category: 'system',
  uiHidden: true,   // internal plumbing — driven by the "Follow-ups Digest" recurring job
  description:
    'Internal: sends the daily follow-ups email to each person who turned it on in My Settings, on their days ' +
    'and at their time, when the office is open — once per person per day. Gated on app_settings ' +
    'followup_digest_enabled (on unless 0). Driven by its recurring job — do not add to workflows. Not CTA-eligible.',
  params: [],
  example: {},
};

module.exports = fns;
