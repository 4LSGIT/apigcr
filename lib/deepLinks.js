// lib/deepLinks.js — staff-shell deep links minted server-side (AUTO_UI S1b,
// 2026-11-30).
//
// The shell keeps the workspace in the address bar (manual 01/14):
//   ?open=<head>~moreAutomations~<sub>~<id>[~<kind>]
// and the Automations manager reads the rest with ONE grammar
// (public/automationManager.html RECORD_KINDS / parseRecordRest, since
// AUTO_UI S1): `<sub>~<id>` is the pane's primary record, `<sub>~<id>~<kind>`
// a run. AUTOMATION_RECORDS below mirrors that table for the server — a
// closed list, pinned against the manager's by tests/deepLinks.test.js, so
// the two cannot drift apart silently.
//
// HEAD: `tabMore`, deliberately — not `firm:more`, the head the shell itself
// writes. `tabMore` is the old hub's id, kept as an ALIAS (index.html
// WS_HUB_ALIAS): it resolves to the firm's More page when that page is
// effective for the reader and FALLS BACK to the panel tab when it is not;
// the firm-page head lands on Home instead. An emailed link cannot know who
// will click it, so it takes the head that degrades.
//
// BASE: cfg('app_url') — the staff shell. Never firmConfig.publicUrl(): that
// is the public landing host (booking, /d/ decision pages), where the shell
// does not exist. Read per call so a live edit of app_url applies.
//
// RETURNS null for an unknown kind or an id outside the manager's \d{1,10}.
// A caller OMITS the line then — a digest or a task never carries a dead link.

const AUTOMATION_RECORDS = Object.freeze({
  workflow_execution:     Object.freeze({ sub: 'workflows',     kind: 'execution' }),
  hook_execution:         Object.freeze({ sub: 'hooks',         kind: 'execution' }),
  trigger_execution:      Object.freeze({ sub: 'triggers',      kind: 'execution' }),
  email_ingest_execution: Object.freeze({ sub: 'emailIngest',   kind: 'execution' }),
  phone_ingest_execution: Object.freeze({ sub: 'phoneIngest',   kind: 'execution' }),
  sequence_enrollment:    Object.freeze({ sub: 'sequences',     kind: 'enrollment' }),
  scheduled_job:          Object.freeze({ sub: 'scheduledJobs', kind: null }),
});

const HEAD = 'tabMore~moreAutomations';

function appBase() {
  // Lazy require — the circular-dep safety convention every lib/ caller of
  // firmConfig follows.
  const { cfg } = require('./firmConfig');
  // 4LSG's own URL answers the implicit tenant only (lib/tenantDefaults.js):
  // another tenant with no app_url has no base, and automationLink() answers null.
  const base = cfg('app_url') || require('./tenantDefaults').implicitOnly('https://app.4lsg.com', 'app_url');
  return base ? String(base).replace(/\/+$/, '') : null;
}

/**
 * @param {string} recordKind  a key of AUTOMATION_RECORDS
 * @param {number|string} id   the record's surrogate id
 * @returns {string|null}      an absolute staff-shell URL, or null
 */
function automationLink(recordKind, id) {
  const spec = AUTOMATION_RECORDS[recordKind];
  if (!spec) return null;
  const s = String(id == null ? '' : id).trim();
  if (!/^\d{1,10}$/.test(s) || Number(s) < 1) return null;   // the manager's id grammar, positive
  const rest = [HEAD, spec.sub, String(Number(s))].concat(spec.kind ? [spec.kind] : []).join('~');
  const base = appBase();
  return base ? `${base}/?open=${rest}` : null;
}

module.exports = { automationLink, AUTOMATION_RECORDS };
