// lib/internal_functions/followupSweep.js
//
/**
 * Follow-ups F1 — the recurring entry point (ref/FOLLOWUPS_DESIGN.md §5):
 *   followup_sweep   new mail, texts, calls and transcripts → the follow-up
 *                    list (followup_items / followup_events)
 *
 * Auto-scanned by index.js: dropping this file in registers the function.
 *
 * CTA: DENIED (services/ctaService.js CTA_FN_DENYLIST) — engine plumbing that
 * reads every swept mailbox and line; no public link may start it.
 *
 * Everything else — the switch, the cursors, the tick lock, the drops and the
 * reply rule — lives in services/followupSweepService.js: read its header.
 * F2's triage runs as the tick's second stage, under the same lock, with its
 * own switch (services/followupTriageService.js).
 * Safe to invoke by hand while the recurring job runs: the tick lock makes
 * the loser return { skipped: 'locked' }. The return value is what the job
 * stores in job_results.output_data (the drop counts live there).
 */

const fns = {};

fns.followup_sweep = async (_params = {}, db) => {
  const sweep = require('../../services/followupSweepService'); // lazy require (convention)
  const output = await sweep.runSweep(db);
  const d = Object.values(output.dropped || {}).reduce((a, b) => a + b, 0);
  console.log(
    `[FOLLOWUPS] ${output.skipped ? `skipped=${output.skipped} ` : ''}enabled=${output.enabled} stop=${output.stop} ` +
    `rounds=${output.rounds} read=${output.read.mail_messages}/${output.read.phone_event_log}/${output.read.comms_transcripts} ` +
    `opened=${output.opened} inbound=${output.inbound} reopened=${output.reopened} replied=${output.replied} ` +
    `marked=${output.marked} rekeyed=${output.rekeyed} merged=${output.merged} dropped=${d} caught_up=${output.caught_up}` +
    (output.triage ? ` triage=${output.triage.stop ? `stop:${output.triage.stop}` : output.triage.enabled ? `called:${output.triage.called} kept:${output.triage.triaged} dismissed:${output.triage.dismissed} no_reply:${output.triage.no_reply_needed} failed:${output.triage.failed}${output.triage.deferred ? ` deferred:${output.triage.deferred}` : ''}${output.triage.capped ? ' CAPPED' : ''}` : 'off'}` : '') +
    (output.expiry ? ` expiry=${output.expiry.stop ? `stop:${output.expiry.stop}` : `expired:${output.expiry.expired} raced:${output.expiry.raced}`}` : '')
  );
  return { success: true, output };
};

fns.followup_sweep.__meta = {
  category: 'system',
  uiHidden: true,   // internal plumbing — driven by the "Follow-ups Sweep" recurring job
  description:
    'Internal: one bounded tick of the follow-ups list — reads new mail, texts, calls and call transcripts ' +
    'since the last tick, keeps one open item per person waiting on the firm and closes it when the firm ' +
    'answers. Then triage (AI) classifies changed open items and closes the ones that need no reply (its own ' +
    'switch followup_triage_enabled). No sends. Gated on app_settings followup_sweep_enabled (on unless 0). ' +
    'Driven by its recurring job — do not add to workflows. Not CTA-eligible.',
  params: [],
  example: {},
};

module.exports = fns;
