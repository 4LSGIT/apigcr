// lib/settingsRegistry.js
//
// Settings registry — the ONE list of app_settings keys the code knows
// (settings-config-split arc, 2026-10; ref/plans.md "Settings vs Config").
//
// Same pattern as lib/capabilities.js and public/js/featureRegistry.js: code,
// not config. A key's METADATA lives here — kind, editor home, section, type,
// label, description, posture — and app_settings keeps only its VALUE. The
// DB's category / label / description / type / sort_order / is_editable
// columns describe UNREGISTERED rows only (automation variables a person
// created through the Firm tab); for a registered key they are ignored.
//
// Growing or changing this map is a deliberate change: tests/settingsRegistry
// pins the classification, and the inventory test fails when code reads a key
// that is not here. A new app_settings key = an entry here in the same slice.
//
// ── Fields ─────────────────────────────────────────────────────────────────
//   kind      what the value IS (and, for YC 3.0, who sets it per tenant):
//               firm    — a firm's own choice (tenant-configured)
//               vocab   — a firm vocabulary list (tenant-configured, Config shell)
//               system  — deployment / platform wiring, kill switches, thresholds
//                         (provisioned per tenant by the platform, edited by IT)
//               secret  — a credential; never served by any settings API, never
//                         readable or writable by automation
//               state   — machine-managed runtime state (watermarks, counters,
//                         latches); shown read-only, never edited by a person
//               access  — an interim access list (users.user ids) that a
//                         capability replaces (access-control A6); console only
//               retired — no longer read by the code; kept so the key is never
//                         reused with another meaning (featureRegistry's rule)
//   home      the ONE editor that owns the key (one editor per setting):
//               firm    — Config shell → Firm tab (sections below)
//               portal  — Portal Manager → Settings (portaladmin/portalSettings.html)
//               config  — Config shell vocabulary tabs (Lists; Types & Subtypes)
//               system  — Config shell → System tab
//               comms   — owned by the comms arc; shown in the System tab
//                         until that arc gives it a home of its own
//               cta     — CTA Links (ctaManager.html)
//               console — no editor: the SU db console (secrets, access lists,
//                         retired keys)
//   section   grouping inside the home (SECTIONS below)
//   type      validator / control: TYPES below
//   edit      'ui' (editable in its home by holders of the home's capability)
//             or 'console' (shown read-only, changed from the SU db console)
//             or 'page' (shown read-only here; the page named by `page` writes it)
//             or 'su' (changed in its home, by a superuser only: their own
//             sign-in — never an API key, the AI user or a View-as session —
//             with the password step-up of the superuser tools; read-only to
//             everyone else, the holders of the home's capability included.
//             routes/api.appSettings.js enforces it. A bool of this posture
//             stores exactly '0' or '1': validate() below refuses blank and
//             any other spelling. Never automation-writable — checked at load)
//   confirmOn the sentence the editor asks before a bool is switched ON (the
//             row's `confirm_on`); switching it off asks nothing
//   automation  true = automation (set_setting / update_db) may WRITE it. Only
//             registered keys with this flag; unregistered non-secret rows
//             (automation variables) stay writable. Default false.
//   env       lib/firmConfig.js env fallback (blank value → this env var)
//   editor    the home renders this key with a dedicated editor, not a row
//   options   allowed values for type 'enum', and for each entry of a 'csv' (blank always allowed)
//   check     key-specific validation run after the type's: (value) → true | message (casey_v2_model_notes)
//   default   the value the code uses when the row is absent (storage-seam D2):
//             the provisioning seed and the editor's blank-value hint. Only on
//             keys whose reader really does fall back to it (lib/storageDefaults.js);
//             never on a credential or a secret.
//   required  true = a blank value is refused (blank breaks the feature: the
//             code falls back only when the ROW is missing, never on blank)
//   alsoWrite a capability that may ALSO write this key, beside its home's
//             (additive — the home's holders keep it). Staff JWTs only: a
//             machine key is gated by the home's capability. Legal only on
//             a kind firm / vocab key edited in the UI, not automation-
//             writable, in home firm / portal / config, not read through
//             lib/firmConfig, naming a non-root capability — asserted when
//             this module loads (ALSO_WRITE_RULES).
//
// Read / write capability is derived from the home (HOME_CAPS); a key may
// widen WRITE with alsoWrite, in code, never in the DB — so a grant is a
// reviewed change, and the home's editor stays the one place it is edited.
'use strict';

const ms = require('ms');
const { CAPABILITIES } = require('./capabilities');
const { STORAGE_DEFAULTS } = require('./storageDefaults');
const closedDays = require('./closedDays');
const CLOSED_DAYS_PAGE = 'Availability Manager → The firm';

// ── Homes → capabilities ───────────────────────────────────────────────────
// read: null = any signed-in staff (GET /api/app-settings serves it, as it
// always has for editable rows); a capability name = holders only.
// write: the capability PUT /api/app-settings/:key requires; null = no writes
// through the settings API at all.
const HOME_CAPS = Object.freeze({
  firm:    Object.freeze({ read: null,              write: 'firm.settings' }),
  portal:  Object.freeze({ read: null,              write: 'firm.settings' }),
  config:  Object.freeze({ read: null,              write: 'firm.settings' }),
  cta:     Object.freeze({ read: null,              write: 'system.settings' }),
  system:  Object.freeze({ read: 'system.settings', write: 'system.settings' }),
  comms:   Object.freeze({ read: 'system.settings', write: 'system.settings' }),
  console: Object.freeze({ read: false,             write: null }),   // false = never served
});

const KINDS = Object.freeze(['firm', 'vocab', 'system', 'secret', 'state', 'access', 'retired']);

// Kinds that are never served or written through the settings API, whatever
// their home says (belt and braces: their home is 'console' anyway).
const NEVER_SERVED = Object.freeze(['secret', 'access', 'retired']);

// ── Sections (order = display order) ───────────────────────────────────────
const SECTIONS = Object.freeze({
  firm: Object.freeze([
    { id: 'identity', title: 'Firm identity',                 icon: 'building' },
    { id: 'senders',  title: 'Senders',                       icon: 'paper-plane' },
    { id: 'routing',  title: 'Notifications & routing',       icon: 'route' },
    { id: 'booking',  title: 'Client self-service & booking', icon: 'calendar-check' },
    { id: 'storage',  title: 'Document storage',             icon: 'folder-tree' },
    { id: 'esign',    title: 'E-Sign',                        icon: 'file-signature' },
    { id: 'consent',  title: 'Marketing email & consent',     icon: 'envelope-open-text' },
    { id: 'acks',     title: 'Automated acknowledgements',    icon: 'reply' },
    { id: 'followups', title: 'Follow-ups',                   icon: 'list-check' },
    // Not a registry section: the UNREGISTERED rows (automation variables a
    // person created) are served here by GET /api/app-settings.
    { id: 'variables', title: 'Automation variables',         icon: 'code' },
  ].map(Object.freeze)),
  portal: Object.freeze([{ id: 'portal', title: 'Client portal', icon: 'door-open' }].map(Object.freeze)),
  config: Object.freeze([
    { id: 'lists', title: 'Lists',      icon: 'list' },
    { id: 'types', title: 'Case types', icon: 'tags' },
  ].map(Object.freeze)),
  system: Object.freeze([
    { id: 'platform',     title: 'Platform',                 icon: 'server' },
    { id: 'switches',     title: 'Switches',                 icon: 'toggle-on' },
    { id: 'alerts',       title: 'Alert thresholds',         icon: 'bell' },
    { id: 'integrations', title: 'Integrations',             icon: 'plug' },
    { id: 'casey',        title: 'Ask Casey',                icon: 'robot' },
    { id: 'state',        title: 'Runtime state (read-only)', icon: 'gauge' },
  ].map(Object.freeze)),
  comms: Object.freeze([{ id: 'comms', title: 'Comms archive & AI', icon: 'headset' }].map(Object.freeze)),
  cta:   Object.freeze([{ id: 'cta', title: 'CTA link defaults', icon: 'hand-pointer' }].map(Object.freeze)),
  console: Object.freeze([{ id: 'console', title: 'SU console only', icon: 'lock' }].map(Object.freeze)),
});

// ── Types ──────────────────────────────────────────────────────────────────
// Validation is PERMISSIVE and NEVER MUTATES (routes/api.appSettings.js
// header): checks run on a trimmed COPY; the stored value is the exact string
// received. A blank value always passes — blank means "unset" and must never
// be un-blankable. string / template are verbatim (no checks) — some values
// carry load-bearing leading/trailing spaces (Dropbox folder names).
const DIGITS_RE = /^\d{1,10}$/;
const MAX_DURATION_MS = ms('365d');   // services/ctaService.js MAX_EXPIRY_MS
const TYPE_VALIDATORS = Object.freeze({
  number(v) {
    return /^-?\d+(\.\d+)?$/.test(v.trim()) || 'must be a number';
  },
  bool(v) {
    return /^[01]$/.test(v.trim()) || 'must be 1 or 0';
  },
  email(v) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()) || 'must be a valid email address';
  },
  csv(v) {
    return v.split(',').every((p) => p.trim().length > 0)
      || 'must be a comma-separated list with no empty entries';
  },
  phone(v) {
    const s = v.trim();
    return (/^[+()\d\s.\-]+$/.test(s) && (s.match(/\d/g) || []).length >= 7)
      || 'must be a phone number (digits, spaces, ()+.- allowed)';
  },
  url(v) {
    try {
      const u = new URL(v.trim());
      return (u.protocol === 'http:' || u.protocol === 'https:') || 'must be an http(s) URL';
    } catch {
      return 'must be a valid URL (include https://)';
    }
  },
  json(v) {
    try { JSON.parse(v); return true; }
    catch (e) { return 'must be valid JSON — ' + e.message; }
  },
  json_array(v) {
    try { return Array.isArray(JSON.parse(v)) || 'must be a JSON array'; }
    catch (e) { return 'must be valid JSON — ' + e.message; }
  },
  date(v) {
    // min_client_build semantics (lib/appBuild.js parseMinBuild): off-words,
    // epoch seconds/ms, or anything Date.parse understands.
    const s = v.trim();
    if (/^(0|off|false|no|none|null)$/i.test(s)) return true;
    if (/^\d{10}$/.test(s) || /^\d{13,}$/.test(s)) return true;
    return Number.isFinite(Date.parse(s))
      || 'must be a date (2026-07-12), datetime, epoch ms, or blank/off';
  },
  // Picker types: the client draws a picker; the server only checks the shape.
  user(v)       { return DIGITS_RE.test(v.trim()) || 'must be a user id'; },
  user_csv(v)   {
    return v.split(',').every((p) => DIGITS_RE.test(p.trim())) || 'must be a comma-separated list of user ids';
  },
  credential(v) { return DIGITS_RE.test(v.trim()) || 'must be a credential id'; },
  sequence(v)   { return DIGITS_RE.test(v.trim()) || 'must be a sequence template id'; },
  // A duration the `ms` library reads, WITH a unit: to ms a bare "3" is 3
  // milliseconds, which would mint links that expire at once. > 0, ≤ 365 days
  // (services/ctaService.js reads these with ms() and falls back otherwise).
  duration(v) {
    const s = v.trim();
    if (!/^\d+(\.\d+)?\s*[a-z]+$/i.test(s)) return 'must be a duration with a unit, like 30m, 12h, 3d or 2w';
    const n = ms(s);
    if (!Number.isFinite(n) || n <= 0) return 'must be a duration with a unit, like 30m, 12h, 3d or 2w';
    return n <= MAX_DURATION_MS || 'must be at most 365 days';
  },
});
// string / template / enum have no entry above: string and template are
// verbatim; enum is checked against the entry's options in validate().
const TYPES = Object.freeze(['string', 'template', 'enum', ...Object.keys(TYPE_VALIDATORS)]);

/**
 * Validate a value against a type (the unregistered-row path: the row's own
 * DB type, which may be anything a migration wrote — unknown → verbatim).
 * @returns {true|string}
 */
function validateByType(type, value, options) {
  if (typeof value !== 'string') return 'value must be a string';
  if (value.trim() === '') return true;
  if (type === 'enum') {
    const opts = Array.isArray(options) ? options : [];
    return opts.includes(value.trim()) || `must be one of: ${opts.join(', ')}`;
  }
  const fn = type && TYPE_VALIDATORS[type];
  const r = fn ? fn(value) : true;
  if (r !== true) return r;
  if (type === 'csv' && Array.isArray(options) && options.length) {   // a csv with options: every entry must be one of them (casey_v2_models)
    const bad = value.split(',').map((s) => s.trim()).filter((s) => !options.includes(s));
    return bad.length === 0 || `unknown: ${bad.join(', ')} — each entry must be one of: ${options.join(', ')}`;
  }
  return true;
}

// ── The registry ───────────────────────────────────────────────────────────
// Descriptions are generic (no firm names, no people): they are the operator's
// hint today and a new tenant's tomorrow.
const F = (o) => Object.freeze(o);

// Follow-ups F0 — the placeholders an acknowledgement text may hold (the
// workflow's compose step fills exactly these, in one pass; its code carries
// the same list, pinned equal by tests/followupsF0.test.js).
const ACK_TOKENS = Object.freeze(['first_name', 'firm.name', 'firm.phone', 'response_time']);
const ACK_TOKEN_RE = /\{\{([^{}]*)\}\}/g;   // linear: [^{}]* stops at the next brace
function ackTemplateCheck(value) {
  const bad = [];
  const rest = value.replace(ACK_TOKEN_RE, (m, name) => { if (!ACK_TOKENS.includes(name.trim())) bad.push(m); return ''; });
  if (bad.length) return `unknown placeholder ${[...new Set(bad)].join(', ')} — use only ${ACK_TOKENS.map((t) => `{{${t}}}`).join(', ')}`;
  if (rest.includes('{{') || rest.includes('}}')) return 'a {{ or }} that is not part of a placeholder — remove it';
  return true;
}
function ackPlainCheck(value) {
  return (value.includes('{{') || value.includes('}}')) ? 'plain words only — no placeholders here' : true;
}
const SETTINGS = Object.freeze({
  // ═══ firm → Firm tab ═══
  // identity
  firm_name: F({ kind: 'firm', home: 'firm', section: 'identity', type: 'string', sort: 5,
    label: 'Firm name',
    desc: 'The firm\'s legal / display name on generated documents (e-sign contracts, retainers). Blank falls back to a hardcoded name rather than rendering an empty one.' }),
  'fe-firm_logo_url': F({ kind: 'firm', home: 'firm', section: 'identity', type: 'url', sort: 10, env: 'FIRM_LOGO',
    label: 'Firm logo URL', desc: 'Logo shown in the app and on client-facing pages and emails. Blank falls back to the FIRM_LOGO env var.' }),
  'fe-app_logo_url': F({ kind: 'firm', home: 'firm', section: 'identity', type: 'url', sort: 12,
    label: 'App header logo URL', desc: 'Logo in the top-left corner of the app, at most 40px high: use a wide image. Blank shows the firm logo; with no firm logo either, the YisraCase mark.' }),
  'fe-app_favicon_url': F({ kind: 'firm', home: 'firm', section: 'identity', type: 'url', sort: 13,
    label: 'App tab icon URL', desc: 'The browser-tab icon of the app. A square image, PNG or SVG. Blank shows the YisraCase icon.' }),
  'fe-payment_options_text': F({ kind: 'firm', home: 'firm', section: 'identity', type: 'template', sort: 90,
    check: (v) => v.length <= 1500 || 'must be at most 1,500 characters',
    label: 'Payment options text', desc: 'The message the sending forms send for "Send Payment Options", by text and by email: how a client can pay you. A line starting with "-" is a bullet in the email; an https:// address becomes a link. Blank = the forms offer no payment message. At most 1,500 characters.' }),
  'fe-firm_phone': F({ kind: 'firm', home: 'firm', section: 'identity', type: 'phone', sort: 20, env: 'FIRM_PHONE',
    label: 'Firm phone', desc: 'Main firm phone. Canonical format is 10 digits, no punctuation; display formatting happens at render.' }),
  'fe-firm_site_url': F({ kind: 'firm', home: 'firm', section: 'identity', type: 'url', sort: 30, env: 'FIRM_URL',
    label: 'Firm website', desc: 'Public firm website URL.' }),
  firm_email: F({ kind: 'firm', home: 'firm', section: 'identity', type: 'email', sort: 40, env: 'FIRM_EMAIL',
    label: 'Firm email', desc: 'Public-facing office email, used in client-facing templates and pages.' }),
  firm_docs_email: F({ kind: 'firm', home: 'firm', section: 'identity', type: 'email', sort: 45,
    label: 'Documents email', desc: 'The address clients are told to email documents to, in the document-request message of the sending form. Printed as typed. Blank = the firm email above. A brand has its own (Config → Brands).' }),
  firm_address: F({ kind: 'firm', home: 'firm', section: 'identity', type: 'json_array', sort: 50,
    label: 'Firm mailing address', desc: 'One JSON string per line, e.g. ["123 Main St., #100","City, ST 00000"]. Used on generated documents (firm.address_line1 / firm.address_line2, or firm.address inline). Blank = no address renders; a template that requires it refuses to send.' }),
  firm_attorney_name: F({ kind: 'firm', home: 'firm', section: 'identity', type: 'string', sort: 60,
    label: 'Signing attorney name', desc: 'The attorney named on generated documents, and stripped from signer lists when identifying the client. Blank falls back to a hardcoded name.' }),

  firm_default_staff: F({ kind: 'firm', home: 'firm', section: 'identity', type: 'user', sort: 65,
    label: 'Default staff', desc: 'Who a client message is from — {{staff.name}} and its kin — when its appointment, its case and its brand name nobody. Blank = nobody.' }),

  // senders
  email_automations: F({ kind: 'firm', home: 'firm', section: 'senders', type: 'email', sort: 10, env: 'AUTO_EMAIL',
    label: 'Automations email', desc: 'From-address used by automated emails.' }),
  email_default_from: F({ kind: 'firm', home: 'firm', section: 'senders', type: 'email', sort: 20,
    label: 'Default email from', desc: 'Default sender when a send names none.' }),
  email_domains: F({ kind: 'firm', home: 'firm', section: 'senders', type: 'csv', sort: 30, env: 'EMAIL_DOMAINS',
    label: 'Firm email domains', desc: 'Comma-separated. An email FROM one of these domains is classified as outgoing by the ingest pipeline. Include the @.' }),
  sms_default_from: F({ kind: 'firm', home: 'firm', section: 'senders', type: 'phone', sort: 40,
    label: 'Default SMS from', desc: 'Line used for client texts when a send names none.' }),
  sms_staff_from: F({ kind: 'firm', home: 'firm', section: 'senders', type: 'phone', sort: 50,
    label: 'Staff SMS from', desc: 'Line used for staff alert texts.' }),

  // routing
  email_it: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'email', sort: 10, env: 'IT_EMAIL',
    label: 'IT email', desc: 'Destination for system / IT notifications.' }),
  email_default_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'email', sort: 20,
    label: 'Default email to', desc: 'The firm catch-all inbox: recipient when nothing more specific is set (e.g. the event digest).' }),
  alert_recipients: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'csv', sort: 30,
    label: 'Alert recipients', desc: 'Comma-separated emails that receive system alerts.' }),
  alert_from_email: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'email', sort: 40,
    label: 'Alert from email', desc: 'Sender address of system alert emails.' }),
  alert_critical_sms_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'phone', sort: 50,
    label: 'Critical alert SMS to', desc: 'Phone that receives a text for critical alerts.' }),
  // Read by lib/alerting.js _autoSendToOperator (tenancy E2), from the database at each sweep: on only on exactly '1'.
  // OFF by default and opted INTO — it sends this firm's own text out of its store — so no row means off.
  // `edit: 'su'`, a superuser's to switch: reading System Alerts and sending one alert by hand are a superuser's own
  // sign-in with step-up, and switching every alert's text out of the firm is held to no less. The settings route
  // refuses every other writer (firm.settings without the superuser role, API keys, the internal credential, the AI
  // user, View-as, a code run); the Firm page draws a switch for a superuser and shows it read-only to everyone else.
  alert_auto_send_to_operator: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'bool', sort: 55, default: '0', edit: 'su',
    confirmOn: 'The text of this firm\'s error and critical system alerts will be emailed to the platform operator (YisraCase support) automatically after each alert sweep, until this is switched off. That text may quote names and details from this firm\'s records.',
    label: 'Send error alerts to YisraCase support automatically', desc: 'On = the text of this firm\'s error and critical system alerts (title, message and details) is emailed to the platform operator (YisraCase support) automatically, once per alert sweep (every 15 minutes), without anyone pressing Send. That text may quote names and details from this firm\'s records. Warnings are not sent, nor is an alert more than a day old. Off is the default: an alert then leaves the firm only when a superuser sends it from System Alerts. Only a superuser can switch this, here, signed in as themselves (YisraCase may ask for their password first); switching it on asks first, and every change is kept in its History. Everyone else sees it read-only.' }),
  office_alerts_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user_csv', sort: 60,
    label: 'Office alerts to', desc: 'Staff who receive office alert texts and e-sign / upload follow-up tasks (the first usable user is the assignee).' }),
  billing_tasks_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user', sort: 70,
    label: 'Billing tasks to', desc: 'Staff member who receives payment-failure and late-fee tasks.' }),
  // Read by the payment-failed workflow (get_settings), not by code — until
  // 2026-10-28 an unregistered automation variable.
  payment_failed_cooldown_days: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'number', sort: 75,
    label: 'Payment-failure drip cooldown (days)', desc: 'A client enrolled in the payment-failed drip within this many days is not enrolled again when another payment fails; the billing task is still created. Blank, negative or not a number = 14.' }),
  default_task_assignee: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user', sort: 80,
    label: 'Default task assignee', desc: 'Gets the automated case-work tasks: appointment follow-ups (cancel / reschedule-later) when no staff member did the action, e.g. a client cancellation; the filed-case staff notice and the filed-case email that could not go out; and the unsigned-contract and unreturned-questionnaire call tasks (those workflows and sequences read it as {{setting.default_task_assignee.id}}). Unset or not an active user: no task is created — the code paths raise an alert, the automations fail that step.' }),
  // Read by automations ({{setting.KEY.id}} — lib/settingRefs.js): the court
  // deadline workflows' event reminders and the approaching-deadline trigger
  // rules (RG→SB routing arc, 2026-11-30). Read by code in ONE place:
  // courtExecutor's reminder on a stated filing deadline (event_type
  // 'Deadline'); unset, it raises the same no-assignee alert.
  deadline_tasks_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user', sort: 82,
    label: 'Deadline reminders to', desc: 'Gets case-deadline tasks: the reminder on each schedules, docs-to-trustee and confirmation-certificate deadline the court workflows put on the calendar, the reminder on a filing deadline a court notice states, and the 7-day and 1-day approaching-deadline tasks. Unset or not an active user: the deadline is still calendared, without its reminder task, and an alert is raised; the approaching-deadline tasks fail.' }),
  // Read by the website-lead workflow only ({{setting.lead_followup_assignee.*}}).
  lead_followup_assignee: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user', sort: 84,
    label: 'Website lead follow-up', desc: 'Gets website-lead follow-up: the alert when the spam screen drops a submission, the task when a lead\'s contact could not be resolved, leads the attorney hands off from his follow-up decision, and the escalation when a lead goes unanswered. The hand-off option on the attorney\'s decision page shows this person\'s name. Unset or not an active user: those steps fail.' }),
  intake_review_assignee: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user', sort: 85,
    label: 'Contact-match review', desc: 'Gets the review task when an intake (website / Calendly / API lead) matches an existing contact by phone or email but under a different name — nothing on the contact is changed until they decide. Unset: the Default task assignee. Neither set, or not a user: no task is created and an alert is raised.' }),
  email_attachments_reviewer: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user', sort: 87,
    label: 'Client documents review', desc: 'Gets the notice each time client documents arrive, by any door: the Documents Needed upload page, the client portal, an email to docs@ (the docs@ workflow reads this setting), or a person filing email attachments from Comms (one email per sender in that run; not sent when this person filed them). The notice links each file, and the case\'s open Docs Needed items. Unset or not an active user: no notice — the case log entry still writes.' }),
  // Read by the Client Feedback Survey notify workflow only
  // ({{setting.feedback_notify_to.email}}) — the onSubmit workflow of the
  // "feedback" YisraForm (2026-12-02).
  feedback_notify_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user_csv', sort: 89,
    label: 'Client feedback notices to', desc: 'Staff who get the email each time a client submits the Client Feedback Survey: the rating, whether they said yes to a Google review (and were sent to the review page), call-back and referral requests, every answer, and the case and client it came from. Blank (or nobody active): the email is not sent and the workflow run fails; the submission and its case log entry are still saved.' }),
  // Read by the Daily Appointment Report workflow only ({{setting.appt_report_to.*}}).
  appt_report_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user', sort: 88,
    label: 'Daily appointment report to', desc: 'Gets the daily appointment report: the morning email and text, and the midday update. Blank (or not an active user): the report is not sent.' }),
  event_digest_recipients: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user_csv', sort: 90,
    label: 'Event digest recipients', desc: 'Staff who receive the upcoming-events digest. Blank = the default email to, then the firm email.' }),
  // Read by automations only ({{setting.it_tasks_to.id}} — lib/settingRefs.js).
  it_tasks_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'user', sort: 90,
    label: 'IT tasks to', desc: 'Gets tasks about a broken automation or a record an automation could not use — for example a notice of filing that could not be sent because the case record is incomplete. Unset or not an active user: those steps fail.' }),
  // Read by lib/internal_functions/court.js (court_activity_summary — the recurring job).
  court_summary_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'csv', sort: 94,
    label: 'Court activity summary recipients', desc: 'Comma-separated emails that receive the court activity summary (the court_activity_summary scheduled job). A job "to" overrides this. Blank: the firm default recipient and the IT address.' }),
  // Read by lib/internal_functions/leadSummary.js (the "Lead summary" recurring job).
  lead_summary_to: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'csv', sort: 95,
    label: 'Lead summary recipients', desc: 'Comma-separated emails that receive the website-lead summary (the Lead summary scheduled job): the new leads, and the submissions the AI screen dropped as spam, each with its re-entry button. A job "to" overrides this. Blank: the job fails, so the failed-job sweep reports it.' }),
  // Read by services/leadsService.js (the Leads page): which workflows' runs are leads.
  lead_workflow_ids: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'csv', sort: 96,
    label: 'Lead workflows', desc: 'Comma-separated workflow ids whose runs are inbound leads (the website-form workflow). The Leads page lists their runs — the leads they created, the submissions their spam screen dropped, and runs that stopped short. Blank = the page shows only cases that entered the intake pipeline.' }),
  lead_channel_field: F({ kind: 'firm', home: 'firm', section: 'routing', type: 'string', sort: 97,
    label: 'Lead channel field', desc: 'Key of the case custom field that records how a lead reached the firm (a select such as cf_intake_channel). The Leads page shows and filters by it; a case with no value falls back to a derived channel (web form / booking / other). Blank = derived only.' }),

  // booking
  manage_cutoff_min: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'number', sort: 20,
    label: 'Manage cutoff (min)', desc: 'Clients cannot cancel or reschedule within this many minutes of the appointment.' }),
  manage_horizon_days: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'number', sort: 30,
    label: 'Manage horizon (days)', desc: 'How far ahead clients can rebook.' }),
  manage_cancel_template: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'template', sort: 40,
    label: 'Cancel SMS template', desc: 'Text sent to a client who cancels from their manage link.' }),
  manage_reschedule_template: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'template', sort: 50,
    label: 'Reschedule SMS template', desc: 'Text sent after a client reschedules. Placeholders resolve against the appointment.' }),
  manage_fallback_url: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'json', sort: 60,
    label: 'Manage fallback link', desc: '{"url": "...", "button_text": "..."} shown when a manage link has expired. The url also ends the confirmation the staff Cancel dialog suggests ("To book a new time: ...").' }),
  manage_allow_cancel: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'bool', sort: 62,
    label: 'Client self-cancel', desc: 'Clients may cancel a scheduled appointment from their manage link (1 = yes, 0 = call the office). The cutoff still applies.' }),
  manage_allow_reschedule: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'bool', sort: 64,
    label: 'Client self-reschedule', desc: 'Clients may reschedule a scheduled appointment from their manage link. Cutoff and horizon still apply.' }),
  manage_allow_rebook: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'bool', sort: 66,
    label: 'Client rebook after cancel', desc: 'A canceled appointment\'s manage page offers "pick a new time". Keep it equal to self-reschedule: rebook on with reschedule off lets clients reschedule by canceling first.' }),
  // The five of Availability Manager → The firm (services/closedDaysService.js saves them together).
  firm_closed_days: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'json', sort: 68, edit: 'page', page: CLOSED_DAYS_PAGE, required: true,
    check: (v) => closedDays.problem(JSON.parse(v)) || true,
    label: 'Closed & quiet days', desc: 'The days automated messages keep off, and on closed ones nobody can be booked. Closed = the firm is shut; quiet = appointment reminders still go out, other automated messages wait for the next allowed day. [] = open every day. Must be set: with no value nothing can be scheduled.' }),
  shabbos_lead_min: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'number', sort: 70, edit: 'page', page: CLOSED_DAYS_PAGE,
    label: 'Closes before sunset (min)', desc: 'A closed day that follows the sun begins this many minutes before sunset the day before.' }),
  shabbos_end_min: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'number', sort: 71, edit: 'page', page: CLOSED_DAYS_PAGE,
    label: 'Reopens after sunset (min)', desc: 'A closed day that follows the sun ends this many minutes after sunset.' }),
  firm_hours: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'json', sort: 72, edit: 'page', page: CLOSED_DAYS_PAGE,
    check: (v) => closedDays.hoursProblem(JSON.parse(v)) || true,
    label: 'Firm hours', desc: 'When the firm opens and closes, Sunday first. A message held in the evening goes out at opening time. Bookings follow each person\'s own hours, not these.' }),
  firm_night: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'json', sort: 72.5, edit: 'page', page: CLOSED_DAYS_PAGE,
    check: (v) => closedDays.nightProblem(JSON.parse(v)) || true,
    label: 'Night hours', desc: 'From when to when automated messages to clients wait for the morning: ["21:00","08:00"], or [] for never. Not set: 9 PM to 8 AM. Reminders of an appointment, staff mail and instant replies go at any hour.' }),
  firm_calendars: F({ kind: 'firm', home: 'firm', section: 'booking', type: 'json_array', sort: 73, edit: 'page', page: CLOSED_DAYS_PAGE,
    label: 'Holiday calendars', desc: 'The holiday calendars turned on (jewish). Their dates are looked up and kept two years ahead.' }),

  // storage — "Document storage" (D3e): where the firm's documents live, the folders, the bins (the credential: system → integrations)
  storage_provider: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'enum', options: ['dropbox'], sort: 1, default: 'dropbox',
    label: 'Documents live in', desc: 'The storage provider every case and contact folder, upload, generated document and e-signed copy goes to. Dropbox is the one provider today (storage-seam D5 adds a Google Cloud bucket); the credential it connects with is under System → Integrations. Read once at start-up and again when this row changes.' }),
  storage_folders: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'json', sort: 10, editor: 'storageFolders', default: STORAGE_DEFAULTS.storage_folders,
    // D4b: every folder name the tree would produce must be one the firm's provider accepts (lazy requires: the seam loads services).
    check(value) {
      const sources = require('../services/documentSourceService');
      return require('./storageFolderCheck').problem(JSON.parse(value), sources.get(sources.configured()).nameRules) || true;
    },
    label: 'Folder templates', desc: 'Which entities get a folder, from which templates: a case folder per case stage ({ case: { <stage>: { default, subfolders, "Type:Subtype"… } } }) and, when the firm keeps one, a folder per contact ({ contact: { default, subfolders } }; null = none — the nested contact → case tree is the platform default a NEW firm is provisioned with). Leading / trailing spaces inside values are load-bearing (manual sort order) and are preserved verbatim. A folder name the storage provider could not hold (too long, or only spaces and periods) is refused on save; placeholders are not judged.' }),
  dropbox_unsorted_uploads_path: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'string', sort: 20, default: STORAGE_DEFAULTS.dropbox_unsorted_uploads_path,
    label: 'Unsorted client uploads folder', desc: 'Where client uploads land when the case has no working folder and one cannot be created (a per-case subfolder). Leading spaces are load-bearing.' }),
  dropbox_unsorted_forms_path: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'string', sort: 30, default: STORAGE_DEFAULTS.dropbox_unsorted_forms_path,
    label: 'Unsorted form submissions folder', desc: 'Where form-submission PDFs go when there is no case folder to file into. Leading spaces are load-bearing.' }),
  dropbox_unsorted_generated_path: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'string', sort: 40, default: STORAGE_DEFAULTS.dropbox_unsorted_generated_path,
    label: 'Unsorted generated documents folder', desc: 'Where documents generated from a template go when there is no case folder to file into. Leading spaces are load-bearing.' }),
  dropbox_unsorted_esign_path: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'string', sort: 50, default: STORAGE_DEFAULTS.dropbox_unsorted_esign_path,
    label: 'Unsorted e-signed documents folder', desc: 'Where signed documents land when no case folder can be found or created. Leading spaces are load-bearing.' }),
  dropbox_unsorted_court_docs_path: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'string', sort: 55, default: STORAGE_DEFAULTS.dropbox_unsorted_court_docs_path,
    label: 'Unfiled court documents folder', desc: 'Where a court document captured from a notice of filing lands when its case has no folder or cannot be found (routes/freelook.js). Leading spaces are load-bearing.' }),
  // Read by services/courtDocFilingService.js (court-docs S2): the sweep is live only on exactly '1'.
  court_docs_inbox_path: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'string', sort: 56, default: '',
    label: 'Court documents to-sort folder', desc: 'The folder staff save downloaded court documents into. The filing sweep reads the PDFs directly in it (not its subfolders), names each one from its court stamp and moves it to its case folder\'s Docket subfolder; a copy of something already filed goes to an "Already filed" subfolder. Blank = the sweep does nothing. Leading spaces are load-bearing.' }),
  court_docs_filing_enabled: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'bool', sort: 57, default: '0',
    label: 'File court documents automatically', desc: '1 = the sweep names and moves the court documents it can identify. Anything else = off: the sweep only reports what it would do, and moves and records nothing.' }),
  // Read by services/courtDocDigestService.js (court-docs S3a): a users.user id.
  court_docs_reviewer: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'user', sort: 58,
    label: 'Court documents reviewer', desc: 'Gets the daily court-documents review email: what the filing sweep filed (or, while filing is off, what it would file) and what is waiting for a person. Unset or not an active user: the email is not sent.' }),
  // Read by services/courtDocFilingService.js (court-docs S3b): the AI read runs only on exactly '1'.
  court_docs_ai_naming: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'bool', sort: 59, default: '0',
    label: 'Court documents: AI names unstamped files', desc: '1 = a court document with no court filing stamp (a state-court paper, a scan) is read by AI once, which proposes a name for a person to review; the same read supplies the creditor on a proof of claim the form does not give. An unstamped file is never renamed or moved on that read; a stamped proof of claim whose creditor the AI supplied IS filed, under that creditor\'s name. The case, the docket or claim number and the destination always come from the court\'s stamp, never from the AI. Anything else = off: no AI call.' }),
  email_attachments_blocked_ext: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'csv', sort: 60,
    label: 'Email attachments: never filed', desc: 'File types nobody can file from an email in Comms — extensions, comma-separated, no dots (exe, js, bat …). Blank: the built-in list of programs, scripts, installers, disk images and shortcuts (blank never unblocks everything; to allow one type, remove just it). The docs@ automation files only the client-upload types whatever this says.' }),
  email_attachments_confirm_ext: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'csv', sort: 61,
    label: 'Email attachments: confirm these types', desc: 'File types a person filing from Comms must confirm a second time — extensions, comma-separated (zip, eml …). Blank: every type outside the client-upload types (pdf, images, Word, Excel, csv, txt …).' }),
  email_attachments_confirm_mb: F({ kind: 'firm', home: 'firm', section: 'storage', type: 'number', sort: 62,
    label: 'Email attachments: confirm over (MB)', desc: 'A file over this many MB filed from Comms needs a second confirmation. Blank: 15. 0: never ask. Files over 40 MB are never filed.' }),

  // esign
  esign_test_mode: F({ kind: 'firm', home: 'firm', section: 'esign', type: 'bool', sort: 10,
    label: 'E-sign test mode', desc: '1 = envelopes are sent in the provider\'s test mode (free, watermarked, capped). 0 = live: each envelope consumes credits.' }),
  esign_reminder_seq_id: F({ kind: 'firm', home: 'firm', section: 'esign', type: 'sequence', sort: 20,
    label: 'Default reminder sequence', desc: 'Sequence enrolled for every e-sign send unless the contract template overrides it. Blank = no automatic reminders by default.' }),
  esign_credit_balance: F({ kind: 'firm', home: 'firm', section: 'esign', type: 'number', sort: 30,
    label: 'Credit balance (estimate)', desc: 'Approximate credits remaining. There is no balance API: the app counts it down per live envelope, so re-enter it after buying credits. Blank disables credit tracking.' }),
  esign_credit_alert_threshold: F({ kind: 'firm', home: 'firm', section: 'esign', type: 'number', sort: 40,
    label: 'Low-credit alert threshold', desc: 'Raise a staff task when the estimated balance falls below this. Only meaningful with a balance entered.' }),

  // consent (YisraMail P3 — ref/YISRAMAIL_DESIGN.md §4.5)
  consent_task_user_id: F({ kind: 'firm', home: 'firm', section: 'consent', type: 'user', sort: 10,
    label: 'Consent follow-up assignee', desc: 'Staff user who receives consent follow-up tasks (unsubscribe-page notes, clients who opted out of texts, possible text opt-outs to review). Unset or not an active user: no task is created, the note stays in the consent ledger and an IT warning is raised once a day.' }),
  marketing_ad_label: F({ kind: 'firm', home: 'firm', section: 'consent', type: 'string', sort: 20,
    label: 'Advertisement label', desc: 'First line of the compliance footer on marketing email whose topic has no affirmative consent (CAN-SPAM requires identifying the message as an advertisement); omitted for opt-in topics. Blank = "Advertisement".' }),
  marketing_ad_label_off: F({ kind: 'firm', home: 'firm', section: 'consent', type: 'bool', sort: 21,
    label: 'Leave out the advertisement label', desc: 'On = marketing email carries no advertisement label. Marketing email sent without affirmative consent normally identifies itself as an advertisement. A campaign keeps the choice it started sending with.' }),
  marketing_reply_to: F({ kind: 'firm', home: 'firm', section: 'consent', type: 'email', sort: 25,
    label: 'Marketing reply-to address', desc: 'Reply-To of every marketing email (replies such as "remove me" land here — a monitored mailbox). Blank = the firm email (Firm → Identity); both blank = no Reply-To, so replies go to the marketing sender address. Captured in each campaign\'s send-start snapshot: an edit applies to campaigns that have not started sending.' }),
  marketing_debt_relief_statement: F({ kind: 'firm', home: 'firm', section: 'consent', type: 'string', sort: 30,
    label: 'Debt-relief agency statement', desc: 'The closing statement of every marketing email footer. Blank = none, unless the firm has built-in statutory wording (11 U.S.C. §528). The firm\'s attorney confirms the wording before the first marketing send.' }),
  // campaigns (YisraMail C1 — ref/YISRAMAIL_DESIGN.md §6.1 / §6.4; read uncached by campaignService)
  campaign_operational_cap: F({ kind: 'firm', home: 'firm', section: 'consent', type: 'number', sort: 40,
    label: 'Operational campaign recipient cap', desc: 'An operational (non-marketing) campaign to more recipients than this needs the campaigns.bulk capability and a typed confirmation of the count, and is audited (D16). Counted after duplicates are removed. Blank, zero or not a number = 50.' }),
  campaign_marketing_rate: F({ kind: 'firm', home: 'firm', section: 'consent', type: 'number', sort: 50,
    label: 'Paced send rate (per minute)', desc: 'Marketing campaigns and over-cap operational campaigns are paced at this many messages per minute: their sends are spread out at create, a pump rings at most this many per minute, and a marketing transport refuses more than this many in any 60 seconds (the job waits a few seconds). Blank, zero or not a number = 60 (D12).' }),

  // acks — "Automated acknowledgements" (Follow-ups F0, ref/FOLLOWUPS_DESIGN.md §7):
  // the website acknowledgement the lead workflow sends a person whose form
  // passed the spam screen. Read by that workflow only ({{setting.web_ack_*}}),
  // not by code. The texts are fixed templates over ACK_TOKENS, filled by the
  // workflow's compose step in ONE pass (a setting value's own tokens are never
  // resolved by the engine — lib/settingRefs.js is single-pass); ackTemplateCheck
  // refuses any other token here so a value never ships with braces in it.
  web_ack_email_on: F({ kind: 'firm', home: 'firm', section: 'acks', type: 'bool', sort: 10,
    label: 'Website acknowledgement: email', desc: 'Email a person who sent the website form and passed the spam screen (only when they gave an email address). Anything but 0 = on; 0 = no acknowledgement email.' }),
  web_ack_sms_on: F({ kind: 'firm', home: 'firm', section: 'acks', type: 'bool', sort: 20,
    label: 'Website acknowledgement: text', desc: 'Text the same person (only when they gave a 10-digit phone number and did not ask to be contacted by email only). An opted-out number is never texted. Anything but 0 = on; 0 = no acknowledgement text.' }),
  web_ack_sites: F({ kind: 'firm', home: 'firm', section: 'acks', type: 'csv', sort: 30,
    label: 'Website acknowledgement: sites', desc: 'Which websites acknowledge a form: the short site names the lead workflow gives them, comma-separated (case ignored). Blank = no site sends one.' }),
  web_ack_response_time: F({ kind: 'firm', home: 'firm', section: 'acks', type: 'string', sort: 40, check: ackPlainCheck,
    label: 'Promised response time', desc: 'The time the acknowledgement promises, as words that follow "within": one business day, two hours. Shown where a text says {{response_time}}; blank = a text that uses it is not sent.' }),
  web_ack_email_subject: F({ kind: 'firm', home: 'firm', section: 'acks', type: 'string', sort: 50, check: ackTemplateCheck,
    label: 'Acknowledgement email: subject', desc: 'Subject of the acknowledgement email. May use {{first_name}}, {{firm.name}}, {{firm.phone}} and {{response_time}}, and no other placeholder.' }),
  web_ack_email_body: F({ kind: 'firm', home: 'firm', section: 'acks', type: 'template', sort: 60, check: ackTemplateCheck,
    label: 'Acknowledgement email: text', desc: 'The email, as plain text. May use {{first_name}} (the first word of the name the person typed, when it is up to 30 letters, apostrophes or hyphens; otherwise, or with no name, it and the space before it are dropped, so "Hello {{first_name}}," reads "Hello,"), {{firm.name}}, {{firm.phone}} (written (248) 555-0100) and {{response_time}}, and no other placeholder. Say that it is automated.' }),
  web_ack_sms_body: F({ kind: 'firm', home: 'firm', section: 'acks', type: 'template', sort: 70, check: ackTemplateCheck,
    label: 'Acknowledgement text message', desc: 'The text message. Same placeholders as the email. Say that it is automated and how to opt out; past 160 characters it is sent as two or more messages.' }),
  web_ack_email_from: F({ kind: 'firm', home: 'firm', section: 'acks', type: 'email', sort: 80,
    label: 'Acknowledgement email: sender', desc: 'The address the acknowledgement email is sent from; it must be one of the firm\'s connected senders. Blank = the automations sender (Senders).' }),
  web_ack_sms_from: F({ kind: 'firm', home: 'firm', section: 'acks', type: 'phone', sort: 90,
    label: 'Acknowledgement text: sender', desc: 'The firm line the acknowledgement text is sent from (10 digits). Blank = the default texting line (Senders).' }),

  // followups (Follow-ups F1 — ref/FOLLOWUPS_DESIGN.md §5; read per tick by
  // services/followupSweepService.js, which re-checks each value and stops the
  // sweep with an alert on a bad one rather than sweeping with half a config)
  followup_mailbox_ids: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'csv', sort: 10,
    check: (v) => v.split(',').every((p) => /^[1-9]\d{0,9}$/.test(p.trim())) || 'must be mailbox ids (whole numbers), comma-separated',
    label: 'Mailboxes swept', desc: 'Comma-separated mailbox ids whose mail can open a follow-up. A send-as alias has no mail of its own: list its parent. Blank = no mail is swept.' }),
  followup_excluded_lines: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'csv', sort: 20,
    check: (v) => v.split(',').every((p) => /^\d{10}$/.test(p.trim())) || 'must be 10-digit line numbers, comma-separated',
    label: 'Lines not swept', desc: 'Comma-separated 10-digit firm line numbers whose texts and calls never open or close a follow-up. Blank = every line counts.' }),
  followup_drop_labels: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'json_array', sort: 30,
    check: (v) => { const a = JSON.parse(v); return (a.length <= 200 && a.every((x) => typeof x === 'string' && x.trim() !== '' && x.length <= 255)) || 'must be a list of label names (at most 200)'; },
    label: 'Mail labels dropped', desc: 'Gmail label names, e.g. ["Court Notices","Marketing"]. Mail carrying one, or a label nested under one ("Marketing/…"), never opens a follow-up. Exact spelling.' }),
  followup_drop_senders: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'json_array', sort: 40,
    check: (v) => { const a = JSON.parse(v); return (a.length <= 200 && a.every((x) => typeof x === 'string' && /^[^\s]{1,254}$/.test(x))) || 'must be a list of address patterns without spaces (at most 200)'; },
    label: 'Senders dropped', desc: 'Address patterns, * = anything, e.g. ["*noreply*@*","mailer-daemon@*"]. Mail from a matching sender never opens a follow-up. Case is ignored.' }),
  followup_reply_call_min_s: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'number', sort: 50,
    check: (v) => (/^\d{1,4}$/.test(v.trim()) && Number(v) <= 3600) || 'must be whole seconds, 0 to 3600',
    label: 'Reply call minimum (s)', desc: 'A connected outgoing call this long or longer counts as answering the person. Blank or missing = 60.' }),
  // Follow-ups F2 triage (services/followupTriageService.js re-checks each value
  // per tick and stops TRIAGE — not the sweep — with an alert on a bad one).
  followup_firm_context: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'template', sort: 60,
    check: (v) => v.length <= 4000 || 'must be at most 4,000 characters',
    label: 'Triage firm context', desc: 'Facts about the firm for the AI that sorts the follow-ups list: what the firm does, which mail matters (courts, trustees, clients) and which does not (newsletters, notices). Staff names come from the users table and the owner settings below. At most 4,000 characters.' }),
  followup_triage_model: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'enum', options: ['claude-haiku-5-5', 'claude-sonnet-5-5'], sort: 70,
    label: 'Triage model', desc: 'The model that sorts the list. Blank = claude-haiku-5-5.' }),
  followup_triage_batch: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'number', sort: 80,
    check: (v) => (/^\d{1,2}$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 50) || 'must be a whole number, 1 to 50',
    label: 'Triage calls per tick', desc: 'At most this many items are sorted every 10 minutes. Blank = 8.' }),
  followup_triage_budget_s: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'number', sort: 90,
    check: (v) => (/^\d{1,3}$/.test(v.trim()) && Number(v) >= 5 && Number(v) <= 120) || 'must be whole seconds, 5 to 120',
    label: 'Triage time per tick (s)', desc: 'No new item is sent to the AI after this many seconds of a tick (the one in flight finishes). Other scheduled jobs wait behind the tick. Blank = 30.' }),
  followup_triage_daily_cap: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'number', sort: 100,
    check: (v) => (/^\d{1,5}$/.test(v.trim()) && Number(v) <= 10000) || 'must be a whole number, 0 to 10,000',
    label: 'Triage calls per day', desc: 'At most this many AI calls a day (office time); at the cap sorting waits until tomorrow and IT gets one warning. 0 = no sorting. Blank = 600.' }),
  followup_triage_drop_categories: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'csv', sort: 110,
    options: ['client', 'lead', 'counsel', 'court_trustee', 'staff', 'vendor', 'vendor_pitch', 'automated_notice', 'spam', 'personal', 'unknown'],
    label: 'Categories dropped', desc: 'An item the AI puts in one of these categories is closed as dismissed (it stays in the Dropped view). Blank = none is dropped.' }),
  // Follow-ups T5 expiry (services/followupExpiryService.js readDays: read per sweep tick; a bad value stops expiry, nothing closes)
  followup_unknown_expire_days: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'number', sort: 115,
    check: (v) => (/^\d{1,2}$/.test(v.trim()) && Number(v) <= 90) || 'must be a whole number of days, 0 to 90',
    label: 'Close silent unknown callers after (days)', desc: 'An unknown number that called without leaving a message (the folded "Unknown callers, no message" group), and has been in that group without calling again for this many days, is closed into the Dropped view, where Restore brings it back. The digest says how many. 0 = never. Blank = 7.' }),
  followup_owner_attorney: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'user', sort: 120,
    label: 'Owner: attorney questions', desc: 'Who answers legal questions and court, trustee and other-counsel business. Blank = the default owner.' }),
  followup_owner_case: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'user', sort: 130,
    label: 'Owner: case questions', desc: 'Who answers documents, status and scheduling on an open matter. Blank = the default owner.' }),
  followup_owner_intake: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'user', sort: 140,
    label: 'Owner: new inquiries', desc: 'Who answers leads and new inquiries. Blank = the default owner.' }),
  followup_owner_billing: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'user', sort: 150,
    label: 'Owner: billing', desc: 'Who answers payments and invoices. Blank = the default owner.' }),
  followup_owner_default: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'user', sort: 160,
    label: 'Owner: everything else', desc: 'Who answers anything no other owner covers. Blank = no owner.' }),
  // Follow-ups F4b (services/followupFlagService.js reviewer(): read per flag / report and per list load)
  followup_review_user: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'user', sort: 165,
    label: 'Reviewer of flags', desc: 'Who gets the task when someone flags a follow-up or reports a problem on the Follow-ups page (the person can pick someone else). Blank = the owner of everything else; if that is blank too, the person must pick.' }),
  // Follow-ups F3 digest (services/followupDigestService.js re-checks each value
  // per tick and stops the digest with one alert a day on a bad one).
  followup_digest_subject: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'string', sort: 170,
    check: (v) => (v.length <= 120 && !/[\r\n]/.test(v)) || 'must be one line of at most 120 characters',
    label: 'Digest: subject', desc: 'The subject of the daily follow-ups email; the date is added after it. Blank = "Follow-ups".' }),
  followup_digest_default_days: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'csv', sort: 190,
    options: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
    label: 'Digest: default days', desc: 'The days a person gets the digest when they turn it on without choosing days (My Settings). A day the office is closed is always skipped. Blank = no days.' }),
  followup_digest_default_time: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'string', sort: 200,
    check: (v) => /^(?:(?:[01]\d|2[0-2]):[0-5][05]|23:(?:[0-4][05]|50))$/.test(v.trim()) || 'must be a time HH:MM (24-hour, office time) on the 5-minute grid, 00:00 to 23:50',
    label: 'Digest: default time', desc: 'The office time (24-hour HH:MM, on the 5-minute grid, at the latest 23:50) a person gets the digest when they turn it on without choosing a time. Blank = 18:00.' }),
  followup_digest_open_days: F({ kind: 'firm', home: 'firm', section: 'followups', type: 'number', sort: 210,
    check: (v) => (/^\d{1,3}$/.test(v.trim()) && Number(v.trim()) <= 365) || 'must be a whole number of days, 0 to 365',
    label: 'Digest: Still open in full (days)', desc: 'In the digest\'s Still open section, an item is listed in full only when it has been open this many days or less, or it is a client, a lead, a court or trustee, or counsel; the older ones become one line, "N older follow-ups are still open", linking to the page. 0 = list every one. Blank = 3.' }),

  // ═══ portal → Portal Manager ═══
  portal_live: F({ kind: 'firm', home: 'portal', section: 'portal', type: 'bool', sort: 10,
    label: 'Portal live', desc: 'Client-portal kill switch: 1 = up, 0 = down (logins refused, sessions rejected on the next request). Absent behaves as 1.' }),
  portal_email_from: F({ kind: 'firm', home: 'portal', section: 'portal', type: 'email', sort: 15, required: true,
    label: 'Portal email from', desc: 'Sender of client-portal login-code emails. Must exist as a sending address, or portal login emails fail. Cannot be blank: the default sender applies only when the setting is missing.' }),
  portal_sms_monthly_cap: F({ kind: 'firm', home: 'portal', section: 'portal', type: 'number', sort: 20,
    label: 'Portal SMS monthly cap', desc: 'Maximum login-code texts per calendar month (UTC). At the cap no SMS is sent and one alert fires per month. Cost control, not a security control.' }),
  portal_callback_task_to: F({ kind: 'firm', home: 'portal', section: 'portal', type: 'user', sort: 30, required: true,
    label: 'Callback task assignee', desc: 'Staff member assigned the task a client-portal callback request creates. Must be a valid user or callback requests fail.' }),
  portal_logo_url: F({ kind: 'firm', home: 'portal', section: 'portal', type: 'url', sort: 60,
    label: 'Portal logo URL', desc: 'Logo in the portal header on every page including login. Blank = the firm logo.' }),
  portal_favicon_url: F({ kind: 'firm', home: 'portal', section: 'portal', type: 'url', sort: 70,
    label: 'Portal favicon URL', desc: 'Browser-tab icon for the portal. Blank = the effective portal logo.' }),
  portal_logo_href: F({ kind: 'firm', home: 'portal', section: 'portal', type: 'string', sort: 80,
    label: 'Portal logo link', desc: 'Where the portal header logo links: an http(s) URL or a single-/ site path. Blank = portal home on signed-in pages, not clickable on login.' }),

  // ═══ config → Config shell vocabulary ═══
  'fe-case_types': F({ kind: 'vocab', home: 'config', section: 'types', type: 'json', sort: 10, editor: 'caseTypes',
    label: 'Case types', desc: 'Case type → subtypes. Edited in Types & Subtypes, which checks usage and repoints pipeline templates.' }),
  'fe-lead_sources': F({ kind: 'vocab', home: 'config', section: 'lists', type: 'json_array', sort: 10, alsoWrite: 'firm.lists',
    label: 'Lead sources', desc: 'Marketing lead-source options offered on the case Overview tab. Suggestions only — the field accepts free text.' }),

  // ═══ cta → CTA Links ═══
  cta_default_timeout_once: F({ kind: 'firm', home: 'cta', section: 'cta', type: 'duration', sort: 10,
    label: 'Default expiry (single-use)', desc: 'Expiry for a single-use CTA link minted without one. Duration like 30m, 12h, 3d, 2w. Max 365d.' }),
  cta_default_timeout_repeatable: F({ kind: 'firm', home: 'cta', section: 'cta', type: 'duration', sort: 20,
    label: 'Default expiry (repeatable)', desc: 'Expiry for a repeatable CTA link minted without one. Duration like 12h, 30d, 26w. Max 365d.' }),

  // ═══ system → System tab ═══
  // platform
  app_url: F({ kind: 'system', home: 'system', section: 'platform', type: 'url', sort: 10, edit: 'console', env: 'APP_URL',
    label: 'App URL', desc: 'Base URL of this app. A wrong value breaks OAuth callbacks and every generated link.' }),
  // The firm's time zone (lib/firmTime.js firmTz() is its reader). Not staff-
  // editable: stored firm-local times are read under it, so a change is a
  // migration event — console posture, shown read-only. The registry has no
  // posture that hides a non-secret key.
  firm_timezone: F({ kind: 'system', home: 'system', section: 'platform', type: 'string', sort: 15, edit: 'console', env: 'FIRM_TIMEZONE',
    check: (v) => require('./firmTime').isValidZone(v.trim()) || 'must be an IANA time zone name, like America/Chicago',   // lazy require: firmTime loads firmConfig
    label: 'Firm time zone', desc: 'IANA time zone the firm works in. Appointment times, reminders, digests and "today" are computed in it. Changing it re-reads every stored firm-local time under the new zone.' }),
  min_client_build: F({ kind: 'system', home: 'system', section: 'platform', type: 'date', sort: 30,
    label: 'Force reload before', desc: 'Blank = off. Date / datetime / epoch ms: open tabs on builds older than this are force-reloaded. Self-expiring.' }),
  operator_access: F({ kind: 'system', home: 'system', section: 'platform', type: 'bool', sort: 35, edit: 'console',
    label: 'Operator support access', desc: 'The firm\'s standing consent for the platform operator to enter this firm\'s data for support. 1 = allowed; 0 = not. Seeded 1 when a firm\'s database is created (services/platform/provisionTenant.js). Read by nothing yet: operator entry is not built.' }),
  cloud_tasks_enabled: F({ kind: 'system', home: 'system', section: 'platform', type: 'bool', sort: 40, env: 'CLOUD_TASKS_ENABLED',
    label: 'Cloud Tasks accelerator', desc: '1 = due jobs also get a Cloud Tasks push so they fire within seconds. 0 = off; jobs ride the 60s cron (nothing is lost). Kill switch: set 0, NOT blank — blank falls through to the env var. Instances converge within 60s.' }),
  hook_async_ack: F({ kind: 'system', home: 'system', section: 'platform', type: 'bool', sort: 44, env: 'HOOK_ASYNC_ACK',
    label: 'Webhooks: acknowledge first, process after', desc: '1 = POST /hooks/:slug writes the event and answers the sender at once; filter, transform and targets run a moment later from a Cloud Tasks doorbell (or the 60 s cron). 0 = the previous receiver: filter, transform and the workflow start run BEFORE the answer, each code body waiting at most 1 s for a sandbox (rollback only — a slow code body then makes RingCentral late, and ~10 min of that blacklists the subscription). Unset, blank or any other value = 1. Instances converge within 60 s. The platform operator\'s switch, one for the whole service: it is read from the settings of the firm this service is wired to, and the same row on any other firm is ignored.' }),
  custom_code_child_process: F({ kind: 'system', home: 'system', section: 'platform', type: 'bool', sort: 45, env: 'CUSTOM_CODE_CHILD_PROCESS',
    label: 'Run code steps in a child process', desc: '1 = a workflow custom_code step runs in a forked, scrubbed child (no environment, no reachable host object, sockets refused) instead of in this process, where a vm escape reached the DB credentials. 0 = the legacy in-process path, for the steps of the firm this service is wired to and no other firm\'s (rollback only: it is the path with the escape). Unset, blank or any other value = the child — only an explicit 0 selects the legacy path. Rollback is this flag, not a deploy. The platform operator\'s switch, one for the whole service: it is read from the settings of the firm this service is wired to, and the same row on any other firm is ignored.' }),
  casey_v2_model: F({ kind: 'system', home: 'system', section: 'casey', type: 'enum', options: ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-1'], sort: 71, env: 'CASEY_V2_MODEL',
    label: 'Casey v2 model', desc: 'The model preselected when a user starts a new Casey v2 chat (the built-in notes name no default, so none needs changing when you preselect another); the pane lets them pick another from "Casey v2 models on the menu" (blank here = claude-sonnet-5-6 when it is on that menu, else the menu\'s first; in the 2026-12-23 side-by-side Sonnet 5.6 answered nearly every question as well as Opus 5.6 at about 40 percent of its cost). Frozen on each chat at creation — the model\'s reasoning blocks are bound to it — so a change here applies to NEW chats; open ones keep theirs. Opus 5.6 ($4 / $20 per million tokens) digs one layer deeper on hard questions; Fable 5.1 ($10 / $50) answered like Sonnet 5.5 at five times its price in the November 2026 checkpoint. A value outside the list, or off the menu, is read as the default. ref/CASEY_V2_DESIGN.md §4.6.' }),
  casey_v2_models: F({ kind: 'system', home: 'system', section: 'casey', type: 'csv', options: ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-1'], sort: 72, env: 'CASEY_V2_MODELS',
    label: 'Casey v2 models on the menu', desc: 'Which models a user may pick from when starting a NEW Casey v2 chat (the dropdown at the top of the pane): a comma-separated list of ids out of claude-sonnet-5-6, claude-opus-5-6, claude-fable-5-1, shown in THIS order. Blank = all three, Sonnet first. The form refuses an id outside that list; one that reaches the value another way (the env var, the console) is ignored, and a non-blank list with nothing valid in it reads as Sonnet 5.6 alone. Taking a model off the menu does not stop chats already running on it. The preselected one is "Casey v2 model" when it is on this menu, else Sonnet 5.6, else the first listed. A chat keeps the model it was started on (ruling 2026-11-22: the user picks per new chat, the firm chooses the list).' }),
  casey_v2_model_notes: F({ kind: 'system', home: 'system', section: 'casey', type: 'json', sort: 73, env: 'CASEY_V2_MODEL_NOTES',
    label: 'Casey v2 model notes', desc: 'The note shown beside each model in the Casey v2 new-chat dropdown ("Sonnet 5.6 — for basic needs"): a JSON object from model id to text, for example {"claude-sonnet-5-6": "default model for basic needs", "claude-opus-5-6": "for the difficult ones", "claude-fable-5-1": "use sparingly — only for the most complex"}. Those three are the built-in notes when this is blank; a model left out, or given a blank note, keeps its built-in note (a note cannot be suppressed). Up to 160 characters each; an id outside the three is refused.',
    check(value) {
      let p; try { p = JSON.parse(value); } catch (e) { return 'must be valid JSON — ' + e.message; }
      if (!p || typeof p !== 'object' || Array.isArray(p)) return 'must be a JSON object from model id to note';
      const ids = ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-1'];
      for (const [k, t] of Object.entries(p)) {
        if (!ids.includes(k)) return `unknown model id: ${k} — must be one of: ${ids.join(', ')}`;
        if (typeof t !== 'string') return `the note for ${k} must be text`;
        if (t.trim().length > 160) return `the note for ${k} is longer than 160 characters`;
      }
      return true;
    } }),
  casey_v2_effort: F({ kind: 'system', home: 'system', section: 'casey', type: 'enum', options: ['low', 'medium', 'high'], sort: 74, env: 'CASEY_V2_EFFORT',
    label: 'Casey v2 reasoning effort', desc: 'How hard the model thinks per step in Casey v2 chats (the API\'s output_config.effort; blank = medium). Frozen on each chat at creation, like the model. Higher costs more tokens and time per turn; low is for quick lookups. A value outside the list is read as the default.' }),
  casey_web_lookup: F({ kind: 'system', home: 'system', section: 'casey', type: 'bool', sort: 75, env: 'CASEY_WEB_LOOKUP',
    label: 'Casey web lookup', desc: '1 = Casey may look things up on the public web with its web_lookup tool (a court or trustee\'s address or fee, a rule\'s text, a company\'s registered agent, what is public about a person or business the user names, a live fact). Each lookup is a SEPARATE small model call that holds only the question — never the chat — searches up to three times and returns a short answer with the pages it read, shown under the step in the chat. The question is checked first: a Social Security or EIN shape, a nine-digit number or a card number is refused; a client\'s name, case number, phone or address is allowed (ruling of 2026-12-03: the question may be about them). The answer is treated as untrusted web content. 0 = off: the tool is not offered and Casey says it cannot look things up. Blank = on (the Casey flag polarity; a 0 row was seeded at S9, 2026-12-03, so it started dark). A flip changes the tool list, so open chats drop their stored reasoning once on their next turn. Cost: about 1 cent per search plus the call\'s tokens, counted against the Casey monthly cap. ref/CASEY_V2_DESIGN.md §9 S9.' }),
  casey_web_lookup_model: F({ kind: 'system', home: 'system', section: 'casey', type: 'enum', options: ['claude-sonnet-5-6', 'claude-opus-5-6'], sort: 76, env: 'CASEY_WEB_LOOKUP_MODEL',
    label: 'Casey web lookup model', desc: 'The model that runs a web lookup (blank = claude-sonnet-5-6). Not the chat\'s model: a lookup is a small side call that reads a few pages and summarises them, so the cheaper model is the default whatever the chat runs on. A value outside the list is read as the default.' }),
  casey_web_lookup_blocked_domains: F({ kind: 'system', home: 'system', section: 'casey', type: 'csv', sort: 77, env: 'CASEY_WEB_LOOKUP_BLOCKED_DOMAINS',
    label: 'Casey web lookup: blocked domains', desc: 'Sites a web lookup may never read or cite: comma-separated hostnames (example.com covers its subdomains; no scheme, no path; up to 64). Blank = none. There is deliberately no allowlist (ruling of 2026-12-03): most of what staff ask the web sits off any list a firm could keep, so the controls are the question check, the separate call and the sources shown. An entry that cannot be read as a hostname (an IP, a single word) is refused here — the provider would refuse the whole lookup for it; a scheme or a path is dropped on use.',
    check(value) {
      const { hostOfEntry } = require('./caseyWebLookup');
      const entries = value.split(',').map((s) => s.trim()).filter(Boolean);
      if (entries.length > 64) return 'at most 64 domains';
      for (const e of entries) if (!hostOfEntry(e)) return `"${e}" is not a plain hostname (write example.com — no IP, no single word; a scheme or a path is dropped on use)`;
      return true;
    } }),
  casey_web_lookup_blocked_patterns: F({ kind: 'system', home: 'system', section: 'casey', type: 'json', sort: 78, env: 'CASEY_WEB_LOOKUP_BLOCKED_PATTERNS',
    label: 'Casey web lookup: blocked patterns', desc: 'THE rules a web lookup question may not match — every check Casey\'s web lookup makes is in this list, nothing is hidden behind it. A JSON list of at most 20 rules, each {"pattern": "...", "label": "...", "answer": true|false, "paused": true|false} or a BUILT-IN check {"builtin": "luhn", "label"?, "answer"?, "paused"?} (a check that is code — the payment-card Luhn test — included only when the list carries it, at most once; its label is optional). A question matching a rule is refused and Casey is told the LABEL (never the matched text), so write the label as what was found; a rule also cuts its matches out of the lookup\'s answer unless "answer": false (then it checks the question only); "paused": true keeps a rule in the list without applying it (it must still compile). Blank = this default list, which the firm may copy, extend, edit or cut: ' + JSON.stringify(require('./caseyWebLookup').DEFAULT_RULES) + ' — an SSN shape and an EIN shape with their separators, nine bare digits (question only: web pages are full of public nine-digit numbers), and the built-in payment card check (13–19 digits, contiguous or in groups with spaces or hyphens, that pass Luhn — a 16-digit order number that fails it passes). Saving [] turns every check off — a bare SSN then goes to the web. Patterns run on the LINEAR-TIME regex engine against lower-cased text (the pattern\'s own letters are lower-cased too): no lookahead / lookbehind, no backreferences, a bounded repeat at most {16}; a digit boundary is written (^|\\\\D) … (\\\\D|$). Full-width characters in a pattern are normalised like the text (（ becomes a plain parenthesis, so escape it). A pattern the engine cannot run, one that can match the empty string, or one that matches only whitespace or punctuation, is refused here. A rule that cannot be applied makes every lookup refuse until it is fixed. Edited as cards under Admin → Casey Admin → Rules. ref/CASEY_V2_DESIGN.md §9 S11, S13.',
    check(value) {
      const { compileRules } = require('./caseyWebLookup');
      const { errors } = compileRules(value);
      return errors.length ? errors[0] : true;
    } }),
  // Snippet box S3 (ref/MCP_OAUTH_DESIGN.md §13.5; lib/snippetReview.js). Read with settingsService.getSetting on
  // every request — no cache, no env fallback — as mcp_snippets_enabled is, so there is no lib/firmConfig entry.
  casey_snippet_review: F({ kind: 'system', home: 'system', section: 'casey', type: 'bool', sort: 79,
    label: 'Casey reads filed code', desc: 'When a person opens a piece of code that one of their AI connections filed for them, Casey reads the code and says in plain words what it does: a verdict line, a short summary, the calls it makes and any concerns, shown above the code. It is a SEPARATE small model call that holds only the snippet\'s title and code. It is ADVICE: an AI\'s reading of code that may have been written to fool it. It never blocks a run, never approves one, and replaces none of the other checks; the person must still read the code. When Casey flags the code, or could not read it, the person must tick a box saying they read it themselves before Run works. IT is alerted when a reading comes back flagged, and when flagged code is run anyway. Each reading costs a few cents and counts toward the Casey monthly limit; at the limit no reading is made. 0 = off: no reading is made or shown and Run asks for no tick. Blank or anything else = on (the Casey flag polarity). Takes effect at once.' }),
  mail_send_daily_budget: F({ kind: 'system', home: 'system', section: 'platform', type: 'json', sort: 50,
    label: 'Mail send daily budget', desc: '{"gmail": n, "smtp": n}: hub sends per sending account per day, counted from the email log. Unset = the code defaults (1500 Gmail / 300 SMTP).' }),
  landing_redirect: F({ kind: 'system', home: 'system', section: 'platform', type: 'bool', sort: 91, edit: 'console', env: 'LANDING_REDIRECT',
    label: 'Landing redirects', desc: '1 = every host that is not a public host redirects GET /p/*, /f/* and ext-mode render to the primary public host (the hosts table). 0 = instant revert. SU console only.' }),
  // The front door (lib/frontDoor.js). PLATFORM-level, not a firm's choice:
  // a settings row only because, with one tenant, this is the one store that
  // changes without a deploy. Console-only, like landing_redirect.
  // No `env` on the mode: the env var FRONT_DOOR_MODE WINS over this row
  // (lib/frontDoor.js reads it first), where a registry env is a fallback.
  front_door_mode: F({ kind: 'system', home: 'system', section: 'platform', type: 'string', sort: 92, edit: 'console',
    label: 'Front door mode', desc: 'Platform-level, SU console only. The env var FRONT_DOOR_MODE, when it is off, accept or enforce, overrides this row; enforce is set there, never only here (a cold instance reads this row as unset). off (also unset or any other value) = the proxy secret is not read and nothing is refused. accept = a request carrying the front-door secret is believed for its host and client IP; from anyone else only the raw Host header is read. enforce = accept, and a request without the secret is refused except over loopback and on the scheduler / task paths; for the crossover only.' }),

  // switches
  // Read by services/followupSweepService.js (Follow-ups F1): on unless '0' (the
  // Casey polarity); the migration seeds '0' so the list starts dark.
  followup_sweep_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 60,
    label: 'Follow-ups sweep', desc: 'Anything but 0 = the follow-ups sweep reads new mail, texts and calls every 10 minutes and keeps the list of people waiting on the firm. 0 = off: nothing is read and the cursors wait. Turning it off is always safe.' }),
  // Read by services/followupTriageService.js (Follow-ups F2): on unless '0';
  // scripts/followupsF2Migrate.js seeds '0'.
  followup_triage_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 61,
    label: 'Follow-ups triage', desc: 'Anything but 0 = every 10 minutes the AI sorts new and changed follow-ups and closes the ones that need no reply (notices, spam, "thanks"). 0 = off: items stay open, unsorted. Needs the sweep on. Turning it off is always safe.' }),
  // Read by services/followupDigestService.js (Follow-ups F3): on unless '0';
  // scripts/followupsF3Migrate.js seeds '0'.
  followup_digest_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 62,
    label: 'Follow-ups digest', desc: 'Anything but 0 = the daily follow-ups email goes to each person who turned it on in My Settings, on their days and at their time. 0 = off: nobody gets it. Turning it off is always safe.' }),
  followup_digest_buttons: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 63,
    label: 'Follow-ups digest buttons', desc: 'Anything but 0 = each item in the follow-ups digest has Done / Snooze 2 days / Not needed buttons (one-use links, 4 days). 0 = no buttons: the items link to the Follow-ups page only, and the digest still goes out. No row = on.' }),
  // MCP OAuth connector (ref/MCP_OAUTH_DESIGN.md §7). Read by
  // services/mcpOauthService.js on every request, no cache. All three are
  // security boundaries: `edit: 'console'` — the general settings route refuses
  // them to everyone. Their one editor in the app is the connections page's
  // own route (routes/api.mcpOauthConnections.js: a stepped-up superuser).
  mcp_oauth_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'enum', options: ['0', 'su', '1'], sort: 70, edit: 'console',
    label: 'AI connector sign-in', desc: 'Whether an AI app may connect to /mcp by signing a staff member in. 0, blank or missing = off: the sign-in addresses answer 404 and /mcp takes session keys only, as before. su = on, and only a superuser may approve a connection. 1 = on for all staff. Turning it off is always safe and takes effect at once.' }),
  mcp_oauth_redirect_uris: F({ kind: 'system', home: 'system', section: 'switches', type: 'json_array', sort: 71, edit: 'console',
    check(value) { return require('./mcpOauthClients').checkRedirectListSetting(value); },
    label: 'AI connector: approved return addresses', desc: 'The exact addresses a sign-in may be sent back to, as a JSON list (at most 50). A connection is started only when the address an AI app presents is on this list AND in that app\'s own published document. https addresses are matched character for character; http://localhost/… and http://127.0.0.1/… are written without a port and match any port. Blank or missing = Claude\'s three: ' + JSON.stringify(require('./mcpOauthClients').DEFAULT_REDIRECT_URIS) + '. A stored list replaces those; [] approves none. A list that cannot be read approves none.' }),
  mcp_oauth_client_hosts: F({ kind: 'system', home: 'system', section: 'switches', type: 'json_array', sort: 72, edit: 'console',
    check(value) { return require('./mcpOauthClients').checkHostListSetting(value); },
    label: 'AI connector: approved client hosts', desc: 'The hosts an AI app\'s published client document may be fetched from, as a JSON list of lower-case domain names (at most 50), matched exactly — a subdomain is its own entry. Blank or missing = ' + JSON.stringify(require('./mcpOauthClients').DEFAULT_CLIENT_HOSTS) + '. A stored list replaces that; [] approves none. A list that cannot be read approves none.' }),
  // MCP OAuth P1d: the email a `read` connection may send (services/mcp/actTools.js email_send). Read on every
  // call, no cache. Both decide where mail may go from an AI app: `edit: 'console'`, a superuser's to set.
  mcp_email_from: F({ kind: 'system', home: 'system', section: 'switches', type: 'email', sort: 73, edit: 'console',
    label: 'AI connections: sending address', desc: 'The one address a connected AI app sends email from (its email_send tool), on behalf of the person it acts as. It must also be set up as a sender (an email credentials row for exactly this address, not a marketing transport). Blank, missing, or no such sender = AI connections cannot send email: the tool is not offered. Use an address made for this, so its mail is recognisable. Clearing it is always safe and takes effect at once.' }),
  mcp_email_extra_recipients: F({ kind: 'system', home: 'system', section: 'switches', type: 'csv', sort: 74, edit: 'console',
    check(value) { return require('../services/mcp/actTools').checkExtraRecipientsSetting(value); },
    label: 'AI connections: extra email recipients', desc: 'Addresses a connected AI app may email besides active staff and addresses on the firm\'s own domains: plain lower-case addresses, comma-separated (at most 100) — for example a staff member\'s personal address. Anyone not covered is refused. Blank or missing = none. An entry that is not one plain address allows nobody.' }),
  // Snippet box S2a: whether a connected AI app may FILE code for its person (services/mcp/snippetTools.js).
  // Read on every call, no cache; on only when the row is exactly '1'. `edit: 'console'`, a superuser's to set.
  // The same switch closes the owner's side (routes/api.codeBox.js: off, no filed snippet is shown, discarded
  // or run). It stays off until the list at the end of ref/MCP_OAUTH_DESIGN.md §13.3 is done.
  mcp_snippets_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 75, edit: 'console',
    label: 'AI connections: file code snippets', desc: '1 = a connected AI app may file a piece of code for the person it acts as (its snippet tools). Filing runs nothing: the person follows a link, reads the code and may run it themselves in the sealed box (running is limited to superusers). NOT READY TO SWITCH ON: code run this way asks only before a request that itself sends to an address or number the code names (an email, a text, a signature request, a calendar invitation, a scheduled job) and, as three stated exceptions, before a bulk send, SQL in the database console, and a stored login, mailbox or phone line being re-pointed; it does NOT ask before anything else the person may do: cancelling a client\'s appointment, starting an automation, making a public link, changing a firm setting or a contact\'s address, or saving an automation; the other checks IT listed for it are not finished — leave this off until IT says that is done. Anything else, or missing = off: the tools are not offered and no filed snippet can be opened, discarded or run. Turning it off is always safe and takes effect at once; snippets already filed stay on record.' }),
  // Message drafts: whether a connected AI app may FILE one email or text for its person to send themselves
  // (services/mcp/draftTools.js), and whether that person's view of one opens (routes/api.mcpDrafts.js). Read on every call, no cache; on only when the row is exactly '1' — no row is
  // off. `edit: 'console'`, a superuser's to set; a sealed code run cannot write it (lib/codeRunSettings.js).
  mcp_drafts_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 77, edit: 'console',
    label: 'AI connections: file message drafts', desc: '1 = a connected AI app may file ONE draft email or text for the person it acts as (its draft_message tool), and that person opens it from the link the app gives them. Filing sends nothing. The person, signed in to YisraCase, sees who it is from and to, whose address or number each recipient is (or that it is not a contact), and the message; may change anything but the sender; and presses Send or Discard. The send is the ordinary one, made by that person under their own login: their mailbox or phone line access, the superuser password step, the opted-out warning, the closed-firm question and the sending limits all apply, and the log shows them as the sender. Only the person whose connection filed a draft can open it. Who can use it: every person who connects an AI app (the consent screen says so under "Look things up" while this is on); not a connection that acts as an AI user. A person who connected an app while this was off was not shown that sentence. Anything else, or missing = off: the tool is not offered, a call to it is refused, and no draft can be opened, sent from its link or discarded. Turning it off is always safe and takes effect at once.' }),
  // MCP OAuth P3: whether a connection holding the `write` level may change records (services/mcp/grantTools.js
  // api_write). Read on every request, no cache (services/mcpOauthService.writeEnabled); on only when the row is
  // exactly '1'. `edit: 'console'`, a superuser's to set; a sealed code run cannot write it (lib/codeRunSettings.js).
  mcp_write_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 76, edit: 'console',
    label: 'AI connections: change records', desc: '1 = a connected AI app whose person ticked "Change records" (with their password, when they connected it) may change records inside YisraCase directly, as that person, on a fixed list of routes: case, contact, calendar, document, task and log records and a person\'s own lists and marks. It runs on the AI app\'s own approval; nobody in YisraCase is asked before each change, and every change is logged under the person\'s name. No deleting, no sending, no automations, settings, users, keys or stored logins: those stay code a person reads and runs. Anything else, or missing = off: the level cannot be ticked, a connection that already holds it changes nothing, and its tool is not offered. Turning it off is always safe and takes effect at once.' }),
  documents_sync_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 10,
    label: 'Documents sync engine', desc: '1 = the Dropbox → documents sync runs. Anything else = off. Read uncached; turning it off mid-backfill is safe (the cursor waits).' }),
  court_ingest_live: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 20,
    label: 'Court ingest live', desc: '1 = the court-email pipeline executes its actions. 0 = review-only.' }),
  trustee_validation_live: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 30,
    label: 'Trustee validation live', desc: '1 = validate_case_trustee writes the case and alerts staff. Anything else = dry run (no case writes; alerts IT).' }),

  // alerts
  alert_email_min_severity: F({ kind: 'system', home: 'system', section: 'alerts', type: 'enum', options: ['error', 'warn', 'info'], sort: 10,
    label: 'Min severity for email', desc: 'Alerts below this severity record to System Alerts but send no email.' }),
  alert_cooldown_hours: F({ kind: 'system', home: 'system', section: 'alerts', type: 'number', sort: 20,
    label: 'Alert cooldown (hours)', desc: 'A repeat of the same alert inside this window does not email again.' }),

  // integrations
  dropbox_credential_id: F({ kind: 'system', home: 'system', section: 'integrations', type: 'credential', sort: 10,
    label: 'Dropbox credential', desc: 'Connections credential the Dropbox integration authenticates with. Required: with no credential every storage operation refuses. The firm-side choices (which provider, folder templates, unsorted folders) are on the Firm tab\'s Document storage section.' }),
  esign_credential_id: F({ kind: 'system', home: 'system', section: 'integrations', type: 'credential', sort: 20,
    label: 'E-sign credential', desc: 'Connections credential for the e-sign provider (OAuth2). Blank disables all sending.' }),
  gcal_credential_id: F({ kind: 'system', home: 'system', section: 'integrations', type: 'credential', sort: 30,
    label: 'Google Calendar credential', desc: 'Connections credential for calendar sync and free/busy. Unset = the code\'s built-in default credential.' }),
  gcal_calendar_id: F({ kind: 'system', home: 'system', section: 'integrations', type: 'string', sort: 40,
    label: 'Google Calendar id', desc: 'The firm calendar appointments sync to.' }),
  assistant_ai_monthly_cap_cents: F({ kind: 'firm', home: 'system', section: 'casey', type: 'number', sort: 25, edit: 'console',
    label: 'Ask Casey AI monthly cap (cents)', desc: 'Month-to-date (UTC) Ask Casey model spend at which new questions are refused until next month or a raise. Missing / blank = the code default (20000 = $200). Present but not a whole number = 0 = every question refused.' }),
  gcontacts_credential_id: F({ kind: 'system', home: 'system', section: 'integrations', type: 'credential', sort: 50, edit: 'console',
    label: 'Google Contacts credential', desc: 'Connections credential for the Google Contacts sync.' }),
  gcontacts_exclude_email_domains: F({ kind: 'system', home: 'system', section: 'integrations', type: 'csv', sort: 60,
    label: 'Google Contacts excluded domains', desc: 'Comma-separated email domains never synced to Google Contacts. Unset = the code default (the firm\'s own domain).' }),
  mail_provider_credential_id: F({ kind: 'system', home: 'system', section: 'integrations', type: 'credential', sort: 70,
    label: 'Mail provider credential', desc: 'Connections credential for the mail host\'s admin API (Migadu). YisraCase uses it to make its own login on a mailbox, to change a mailbox\'s password, to show in Admin → Channels what exists there, and to watch it (next setting). Blank = the first two are refused, nothing is shown and nothing is watched; reading and sending mail do not use it.' }),
  mail_provider_watch: F({ kind: 'system', home: 'system', section: 'integrations', type: 'bool', sort: 80,
    label: 'Mail provider watch', desc: '0 = off. Anything else, blank or missing included = on: every 6 hours YisraCase reads the mail provider and opens a system alert when a domain\'s DNS checks fail, a forward is blocked or has waited more than 3 days for its confirmation, a mailbox YisraCase reads cannot be read there, or the provider no longer accepts the credential. An alert closes by itself once a later check finds it fixed. It only reads. Off = nothing opens and nothing closes. Needs the mail provider credential.' }),
  schema_drift_watch: F({ kind: 'system', home: 'system', section: 'integrations', type: 'bool', sort: 90,
    label: 'Schema drift watch', desc: '0 = off. Anything else, blank or missing included = on: once a day, on the platform operator\'s own firm, YisraCase compares every other active tenant\'s database schema with this firm\'s and opens a system alert for a tenant that is behind (a warning on the first day, an error from the next). It only reads. On a firm that is not the platform operator\'s, and with one tenant, it does nothing.' }),

  // ═══ comms → shown in the System tab until the comms arc rehomes it ═══
  comms_archive_enabled: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'bool', sort: 40,
    label: 'Comms archive sweep', desc: '1 = the archive sweep copies call recordings into the private archive. Anything else = off. Turning it off is always safe; the cliff-guard alarm keeps running.' }),
  comms_archive_admins: F({ kind: 'access', home: 'console', section: 'console', type: 'user_csv', sort: 41,
    label: 'Comms archive admins', desc: 'Interim access list (who may restrict / purge archived comms besides SU); replaced by the archives.purge capability (access-control A6). SU console only.' }),
  comms_eval_reviewers: F({ kind: 'access', home: 'console', section: 'console', type: 'user_csv', sort: 42,
    label: 'Comms evaluation reviewers', desc: 'Interim access list for the comms evaluation sample. SU console only.' }),
  comms_transcribe_mode: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'enum', options: ['off', 'sample', 'on'], sort: 50,
    label: 'Transcription', desc: 'off: no new submissions (jobs already sent finish). sample: only the evaluation items. on: every archived recording and voicemail. Restricted calls are never sent. Anything else = off.' }),
  comms_stt_credential_id: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'credential', sort: 51, edit: 'console',
    label: 'STT credential', desc: 'Credential the transcription sweep calls through. Missing → transcription stops (alerted).' }),
  comms_min_transcribe_s: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'number', sort: 52, edit: 'console',
    label: 'Transcribe minimum (s)', desc: 'Audio shorter than this is skipped as short. Not applied to voicemails or in sample mode.' }),
  comms_stt_max_min_per_call: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'number', sort: 53, edit: 'console',
    label: 'STT per-call cap (min)', desc: 'Longer audio is skipped as over cap; an SU releases one from the db console.' }),
  comms_ai_monthly_cap_cents: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'number', sort: 54, edit: 'console',
    label: 'AI monthly cap (cents)', desc: 'Month-to-date transcription + summary spend that stops new submissions; archiving never stops. Missing / not a number = 0 = nothing submitted.' }),
  comms_stt_quo_stereo: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'enum', options: ['diarize', 'multichannel'], sort: 55, edit: 'console',
    label: 'STT stereo mode', desc: 'How a 2-channel recording is transcribed: diarize (one mixed channel + speaker labels) or multichannel (one transcript per channel, billed per channel). Anything else = diarize.' }),
  comms_stt_keyterms: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'json_array', sort: 56, edit: 'console',
    label: 'STT keyterms', desc: 'Words / phrases (≤ 6 words each) the transcriber is primed with. Empty = off; non-empty costs extra per audio hour.' }),
  comms_stt_language_detection: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'bool', sort: 57, edit: 'console',
    label: 'STT language detection', desc: '1 = the vendor detects the language. Anything else = English.' }),
  comms_summarize_mode: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'enum', options: ['off', 'sample', 'on'], sort: 58,
    label: 'Summaries', desc: 'off: no summaries. sample: only the evaluation items. on: every transcribed call and voicemail. Restricted calls are never sent. Anything else = off.' }),
  comms_summary_model: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'string', sort: 59, edit: 'console',
    label: 'Summary model', desc: 'Model id the summaries use; an id the sweep does not accept stops the summaries (alerted).' }),
  comms_summary_effort: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'enum', options: ['low', 'medium', 'high'], sort: 60, edit: 'console',
    label: 'Summary effort', desc: 'The model\'s thinking effort (billed as output). Anything else = the summaries stop (alerted).' }),
  comms_min_summary_s: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'number', sort: 61, edit: 'console',
    label: 'Summary minimum (s)', desc: 'A call with less audio than this is not summarised. Not applied to voicemails or in sample mode.' }),
  comms_stt_max_speakers: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'number', sort: 62, edit: 'console',
    label: 'STT max speakers', desc: '0–10: a hard cap on speaker labels for diarized transcripts. 0 = no cap. Anything else = transcription stops (alerted).' }),
  comms_summary_firm_context: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'string', sort: 63,
    label: 'Summary firm context', desc: 'Facts about how the firm\'s phones sound, for the AI call summaries (the AI receptionist, recorded greetings, call screening, names the transcriber mishears). Staff names come from the users table. At most 2,000 characters — longer stops the summaries (alerted).' }),
  phone_delivery_sync_enabled: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'bool', sort: 70,
    label: 'Phone outbound delivery sync', desc: '1 = the outbound-SMS sync recovers texts the webhooks dropped and stamps delivery status on the phone log (ref/PHONE_DELIVERY_DESIGN.md). Anything else = off. Turning it off is always safe — sends, webhooks and logging all keep running; only recovery and status stamping stop.' }),
  phone_delivery_failed_workflow_id: F({ kind: 'firm', home: 'comms', section: 'comms', type: 'number', sort: 71,
    label: 'Failed-text workflow', desc: 'Workflow started each time an outbound text\'s delivery verdict TRANSITIONS to failed (init data: to/from/body/ts/reason/code; kind=sms_delivery_failed). The workflow decides the action — task, email, nothing. Blank = off. Live sync runs only, never the backfill. Chronically unreachable numbers re-fail on every new send, so expect weekly repeats for the same client (ref/PHONE_DELIVERY_DESIGN.md §5 S3c).' }),

  // ═══ YisraMail P2 — SMS consent (ref/YISRAMAIL_DESIGN.md §4.6; services/phoneConsentService.js) ═══
  // ═══ YisraMail C1 — the marketing kill switch (ref/YISRAMAIL_DESIGN.md §6.1, gate G1 §9) ═══
  marketing_send_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 50, edit: 'console',
    label: 'Marketing campaigns', desc: 'Exactly 1 = marketing campaigns may be created and sent. Anything else — no row, blank, 0, any other value — = off: creating one is refused (422) and a marketing send already queued is recorded skipped (marketing_disabled). Read uncached. Ships 0; a superuser turns it on only after the gate G1 checklist passes (consent, unsubscribe, transport, events, the C2 marketing send path and its complaint hold). SU console only.' }),
  sms_rc_consent_sync_enabled: F({ kind: 'system', home: 'system', section: 'switches', type: 'bool', sort: 40, edit: 'console',
    label: 'SMS consent reconcile (RingCentral)', desc: '1 = the nightly SMS consent run reads RingCentral\'s opted-out numbers and records each in the consent ledger (read only — nothing is ever pushed to RingCentral). Anything else = off; the inbound liveness check runs either way. Off until the connected RingCentral user may read the consent list (P2 step 0, 2026-10-29: 403 CMN-408) and a real list response is the test fixture. SU console only.' }),
  sms_inbound_liveness_hours: F({ kind: 'system', home: 'system', section: 'alerts', type: 'number', sort: 30,
    label: 'Inbound text silence alert (hours)', desc: 'The nightly SMS consent run alerts when a phone provider with an active line has delivered no inbound text for this many hours (warning first, error when still silent the next night) — inbound texts are the only way a STOP reaches the app. Blank, zero or not a number = 72.' }),
  // ═══ YisraMail C4 — the daily marketing-mail digest (ref/YISRAMAIL_DESIGN.md §6.5; lib/internal_functions/mailDigest.js) ═══
  campaign_bounce_digest_enabled: F({ kind: 'system', home: 'system', section: 'alerts', type: 'bool', sort: 40,
    label: 'Marketing mail digest', desc: 'Exactly 0 = the daily Marketing Mail Digest job computes and sends nothing. Anything else (no row included) = on: one email per day with the last 24 h of marketing mail — per campaign sent / delivered / hard bounces / complaints / unsubscribes, per bulk sender the current rates and held state — sent only when the window saw activity. Read fresh each run.' }),
  campaign_bounce_digest_email: F({ kind: 'system', home: 'system', section: 'alerts', type: 'string', sort: 50,
    label: 'Marketing digest recipient(s)', desc: 'Where the daily marketing-mail digest goes (csv of addresses). Blank = the IT alert list (alert_recipients).' }),
  // ═══ state → read-only in the System tab ═══
  alert_last_sweep_at:            F({ kind: 'state', home: 'system', section: 'state', type: 'date', sort: 10, edit: 'console', label: 'Alert sweep last ran', desc: 'Written by the alert sweep.' }),
  error_sweep_state:              F({ kind: 'state', home: 'system', section: 'state', type: 'json', sort: 20, edit: 'console', label: 'Error sweep watermarks', desc: 'Per-source high-water marks of the error sweep.' }),
  mail_provider_watch_state:      F({ kind: 'state', home: 'system', section: 'state', type: 'json', sort: 22, edit: 'console', label: 'Mail provider watch, last check', desc: 'Written by the mail provider watch: when it last asked the provider, since when a forward with no date has waited, and which domains it could not read.' }),
  schema_drift_watch_state:       F({ kind: 'state', home: 'system', section: 'state', type: 'json', sort: 23, edit: 'console', label: 'Schema drift watch, last check', desc: 'Written by the platform\'s daily schema check: when the tenants\' schemas were last compared with this firm\'s, since which day each tenant has been behind or could not be read, a check in progress, and where the next one starts. Used on the platform operator\'s own firm only.' }),
  alert_sms_fallback_last_at:     F({ kind: 'state', home: 'system', section: 'state', type: 'date', sort: 25, edit: 'console', label: 'Alert SMS fallback last sent', desc: 'Written when the sweep texts that the alert email failed; one text per hour.' }),
  process_jobs_last_heartbeat_at: F({ kind: 'state', home: 'system', section: 'state', type: 'date', sort: 30, edit: 'console', label: 'Job runner heartbeat', desc: 'Written on every /process-jobs tick.' }),
  documents_sweep_watermark:      F({ kind: 'state', home: 'system', section: 'state', type: 'number', sort: 40, edit: 'console', label: 'Documents sweep watermark', desc: 'Written by the documents sync.' }),
  esign_webhook_last_seen_at:     F({ kind: 'state', home: 'system', section: 'state', type: 'date', sort: 50, edit: 'console', label: 'E-sign webhook last seen', desc: 'Written on every e-sign webhook delivery.' }),
  esign_credit_alert_sent:        F({ kind: 'state', home: 'system', section: 'state', type: 'bool', sort: 60, edit: 'console', label: 'E-sign low-credit latch', desc: '1 = the low-credit task is already raised for this dip; cleared when a send leaves the balance at or above the threshold.' }),
  portal_sms_counter:             F({ kind: 'state', home: 'system', section: 'state', type: 'json', sort: 70, edit: 'console', label: 'Portal SMS counter', desc: 'Month counter of portal login-code texts (ym, count, alerted_ym).' }),
  firm_closed_days_last_good:     F({ kind: 'state', home: 'system', section: 'state', type: 'json', sort: 75, edit: 'console', label: 'Closed days, last good list', desc: 'A copy of the closed-day list from the last time it could be read. Used, with an alert, when the list itself is missing or broken.' }),
  firm_calendar_data:             F({ kind: 'state', home: 'system', section: 'state', type: 'json', sort: 76, edit: 'console', label: 'Closed days, dates and sunsets', desc: 'Holiday dates and sunset times about two years ahead, looked up by the monthly closed-days job and when the list is saved.' }),
  gcontacts_group:                F({ kind: 'state', home: 'system', section: 'state', type: 'string', sort: 80, edit: 'console', label: 'Google Contacts group', desc: 'Contact group the sync creates on first use.' }),
  // The one key automation writes (phone-ingest rule 4 stores the Clio 2FA
  // code; GET /clio-code reads it). Verified the sole automation writer of
  // app_settings across every live definition, 2026-10-17.
  clio_login_code: F({ kind: 'state', home: 'system', section: 'state', type: 'string', sort: 90, edit: 'console', automation: true,
    label: 'Clio login code', desc: 'The latest Clio 2FA code, captured from an inbound text by a phone-ingest rule.' }),

  // ═══ secret → never served ═══
  internal_api_key:             F({ kind: 'secret', home: 'console', section: 'console', type: 'string', env: 'INTERNAL_API_KEY', label: 'Internal API key', desc: 'App-to-self credential. Managed by the API Keys admin page.' }),
  internal_api_key_prev:        F({ kind: 'secret', home: 'console', section: 'console', type: 'string', label: 'Internal API key (previous)', desc: 'Accepted alongside the current key so rotation never races the config cache.' }),
  // Platform-level, console-only (see front_door_mode above).
  front_door_secret:            F({ kind: 'secret', home: 'console', section: 'console', type: 'string', env: 'FRONT_DOOR_SECRET', label: 'Front door secret', desc: 'Platform-level, SU console only. The shared secret the proxy in front of the app sends in x-yc-front-door (lib/frontDoor.js). Empty = no request is from the front door.' }),
  front_door_secret_prev:       F({ kind: 'secret', home: 'console', section: 'console', type: 'string', label: 'Front door secret (previous)', desc: 'Platform-level, SU console only. Accepted alongside the current secret so a rotation never races the config cache or the proxy\'s own deploy.' }),
  quo_api_key:                  F({ kind: 'secret', home: 'console', section: 'console', type: 'string', label: 'Quo API key', desc: 'Former phone provider API key. No code reads it (the phone driver authenticates through its Connections credential) and its row was deleted 2026-10-28; kept registered so the name is never reused.' }),
  calendly_webhook_signing_key: F({ kind: 'secret', home: 'console', section: 'console', type: 'string', label: 'Calendly webhook signing key', desc: 'Former record copy of the Calendly webhook signing secret. No code reads it (each Calendly hook verifies with its own encrypted secret in hooks.auth_config) and its row was deleted 2026-10-28; kept registered so the name is never reused.' }),
  esign_webhook_secret:         F({ kind: 'secret', home: 'console', section: 'console', type: 'string', label: 'E-sign webhook HMAC secret', desc: 'Webhook signature secret from the provider\'s console. Empty disables signature verification.' }),
  esign_webhook_token:          F({ kind: 'secret', home: 'console', section: 'console', type: 'string', label: 'E-sign webhook token', desc: 'Shared secret in the e-sign webhook URL.' }),
  pabbly_internal_url:          F({ kind: 'secret', home: 'console', section: 'console', type: 'url', label: 'Pabbly internal URL', desc: 'Webhook URL with a secret in its query string.' }),
  rc_token:                     F({ kind: 'secret', home: 'console', section: 'console', type: 'json', label: 'RingCentral token (legacy)', desc: 'Legacy RingCentral OAuth token; goes with the RingCentral retirement.' }),
  rc_subscriptions:             F({ kind: 'secret', home: 'console', section: 'console', type: 'json', label: 'RingCentral subscriptions (legacy)', desc: 'Legacy webhook subscriptions, including their verification tokens; goes with the RingCentral retirement.' }),

  // ═══ retired → never reused ═══
  casey_hook_authoring_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_workflow_authoring_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_workflow_start_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_sequence_authoring_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_sequence_enroll_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_contact_relations_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_record_edits_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_case_contacts_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_case_pipeline_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_checklists_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_documents_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_case_docket_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_forms_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_mail_triage_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_document_relink_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_mail_attachments_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_document_sync_roots_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_form_templates_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_send_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_answer_streaming_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_report_authoring_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_ingest_authoring_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_code_actions_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s per-family switch; v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  casey_v2_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Casey v1 switch (retired)', desc: 'Casey v1\'s successor switch (v2 on / v1 fallback); v1 was retired at Casey v2 S6 (2026-11-24). Kept so the key is never reused.' }),
  // The two bucket names moved to the platform registry (lib/tenantDb.js
  // uploadsBucketFor / archiveBucketFor): a tenant must not name a bucket. A
  // stored row is read by nothing; retired, so it is neither served nor
  // written through the settings API, and never shown as an automation variable.
  gcs_bucket: F({ kind: 'retired', home: 'console', section: 'console', type: 'string', label: 'Uploads bucket (retired)', desc: 'Read by nothing since 2026-12-30: the uploads bucket is named by the platform registry (scripts/tenants.js set-uploads-bucket; the wired firm\'s is env GCS_BUCKET). Kept so the key is never reused.' }),
  comms_archive_bucket: F({ kind: 'retired', home: 'console', section: 'console', type: 'string', label: 'Comms archive bucket (retired)', desc: 'Read by nothing since 2026-12-30: the comms-archive bucket is named by the platform registry (scripts/tenants.js set-archive-bucket; the wired firm\'s is env COMMS_ARCHIVE_BUCKET). Kept so the key is never reused.' }),
  'fe-trustees': F({ kind: 'retired', home: 'console', section: 'console', type: 'json', label: 'Trustee roster (retired)', desc: 'Replaced by contact roles (lib/trusteeRoster).' }),
  'fe-event_types': F({ kind: 'retired', home: 'console', section: 'console', type: 'json_array', label: 'Event types list (retired)', desc: 'Replaced by the calendar-type registry (Config → Calendar Types) in U9b-P4, 2026-11-12: the new-event dialog reads the registry; the Events tab is gone.' }),
  // Rollout flags retired at their final value (settings arc, Fred 2026-10-17):
  // the code now always behaves as the flag's last value did. Their rows are
  // deleted AFTER the deploy (scripts/settingsArcMigrate.js stage 2) — deleting
  // first would read as "off" to the old build.
  unified_singleton_enabled: F({ kind: 'retired', home: 'console', section: 'console', type: 'bool', label: 'Calendar singleton supersession (retired)', desc: 'Always on since the settings arc: a new live event of a one-live-per-case calendar type supersedes the prior one.' }),
  esign_webhook_hmac_mode:   F({ kind: 'retired', home: 'console', section: 'console', type: 'string', label: 'E-sign webhook HMAC mode (retired)', desc: 'Always enforce since the settings arc: with a webhook secret set, a delivery whose signature is missing or wrong is rejected.' }),
});

// ── alsoWrite: checked when this module loads ──────────────────────────────
// A per-key write grant may only widen a key whose wrong value is
// recoverable and stays in its home's editor. Anything else throws at load —
// the app does not boot with an illegal grant.
const ALSO_WRITE_RULES = Object.freeze({
  kinds: Object.freeze(['firm', 'vocab']),
  homes: Object.freeze(['firm', 'portal', 'config']),
});
/** Throws on the first illegal alsoWrite in `settings` (run below on
 *  SETTINGS; exported so the rules are tested on crafted entries).
 *  firmConfig's REGISTRY is a plain object literal — no db at load. */
function assertAlsoWrite(settings, firmConfigRegistry = require('./firmConfig').REGISTRY) {
  const FIRM_CONFIG = firmConfigRegistry;
  for (const [key, e] of Object.entries(settings)) {
    if (e.alsoWrite === undefined) continue;
    const bad = (why) => { throw new Error(`settingsRegistry: ${key}.alsoWrite ${why}`); };
    // own property only: 'constructor' / 'toString' must not pass for a capability
    if (typeof e.alsoWrite !== 'string' || !Object.prototype.hasOwnProperty.call(CAPABILITIES, e.alsoWrite)) {
      bad('names no capability');
    }
    const cap = CAPABILITIES[e.alsoWrite];
    if (cap.root) bad('names a root capability');
    if (!ALSO_WRITE_RULES.kinds.includes(e.kind)) bad(`is not allowed on kind ${e.kind}`);
    if (!ALSO_WRITE_RULES.homes.includes(e.home)) bad(`is not allowed in home ${e.home}`);
    if ((e.edit || 'ui') !== 'ui') bad('is not allowed on a console-posture key');
    if (e.automation === true) bad('is not allowed on an automation-writable key');
    if (Object.prototype.hasOwnProperty.call(FIRM_CONFIG, key)) bad('is not allowed on a firmConfig key');
  }
}
assertAlsoWrite(SETTINGS);

// ── edit 'su': checked when this module loads ──────────────────────────────
// A superuser-only key is a person's to change, in an editor: never
// automation's, and never a kind no person edits.
/** Throws on the first illegal 'su' posture in `settings` (run below on SETTINGS; exported for tests on crafted entries). */
function assertSuPosture(settings) {
  for (const [key, e] of Object.entries(settings)) {
    if (e.edit !== 'su') continue;
    const bad = (why) => { throw new Error(`settingsRegistry: ${key} edit 'su' ${why}`); };
    if (e.automation === true) bad('is not allowed on an automation-writable key');
    if (!['firm', 'vocab', 'system'].includes(e.kind)) bad(`is not allowed on kind ${e.kind}`);
    if (!HOME_CAPS[e.home] || !HOME_CAPS[e.home].write) bad(`is not allowed in home ${e.home}`);
  }
}
assertSuPosture(SETTINGS);

// ── Lookups ────────────────────────────────────────────────────────────────
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** The entry for a key, or null when the key is not registered. */
function get(key) {
  return typeof key === 'string' && has(SETTINGS, key) ? SETTINGS[key] : null;
}

function isRegistered(key) { return get(key) !== null; }

/**
 * The registered key that `key` names under app_settings.key's collation, or
 * null. The column is utf8mb4_general_ci PAD SPACE — case and trailing spaces
 * are ignored, so `WHERE key = 'Firm_Name '` reads the firm_name row — while
 * get() is exact. For refusing to CREATE a key that MySQL would treat as a
 * registered one (POST). A path that READS a row compares the row's own key
 * with the asked key byte for byte instead (api.appSettings writeValue,
 * set_setting).
 */
const FOLDED = new Map(Object.keys(SETTINGS).map((k) => [k.toLowerCase(), k]));
function registeredSpelling(key) {
  return typeof key === 'string' ? FOLDED.get(key.toLowerCase().replace(/ +$/, '')) || null : null;
}

/** 'ui' | 'console' | 'page' | 'su' — absent edit means 'ui'. */
function editOf(entry) { return entry.edit || 'ui'; }

/**
 * true = `key` names a setting only a superuser changes (edit 'su'), folded
 * as registeredSpelling folds: letter case and trailing spaces. That is NOT
 * all MySQL's utf8mb4_general_ci folds (accents too), so a caller that holds
 * a path and no row — Casey's card check (lib/caseySensitivity.js) — refuses
 * a key that is not plain ASCII before it asks here.
 */
function suOnlyKey(key) {
  const k = registeredSpelling(key);
  return k !== null && editOf(SETTINGS[k]) === 'su';
}

/** { read, write } capability names for an entry (derived from its home). */
function capsOf(entry) {
  if (NEVER_SERVED.includes(entry.kind)) return HOME_CAPS.console;
  return HOME_CAPS[entry.home];
}

/** Every capability that may write the entry: its home's, plus alsoWrite
 *  (staff JWTs). [] when nothing may (console home, never-served kinds). */
function writeCapsOf(entry) {
  const home = capsOf(entry).write;
  if (!home) return [];
  return entry.alsoWrite ? [home, entry.alsoWrite] : [home];
}

/**
 * Secret if EITHER source says so: the registry (kind secret) or the row's
 * is_secret flag. A fat-fingered flag can never expose a registered secret,
 * and an unregistered row keeps its own flag.
 */
function isSecret(key, dbIsSecret) {
  const e = get(key);
  if (e && e.kind === 'secret') return true;
  return Number(dbIsSecret) === 1;
}

/**
 * May automation (set_setting, update_db) WRITE this key?
 *   secret (either source)          → no
 *   registered                      → only with automation: true
 *   unregistered                    → yes (an automation variable a person
 *                                     created; nothing in the code reads it —
 *                                     the inventory test guarantees that)
 * @returns {{ ok: boolean, reason?: string }}
 */
function automationMayWrite(key, dbIsSecret) {
  if (isSecret(key, dbIsSecret)) return { ok: false, reason: 'is a secret' };
  const e = get(key);
  if (!e) return { ok: true };
  if (e.automation === true) return { ok: true };
  return { ok: false, reason: 'is a registered setting automation may not write (lib/settingsRegistry.js)' };
}

/** Validate a value against a REGISTERED key's type (and `required`). */
function validate(key, value) {
  const e = get(key);
  if (!e) throw new Error(`settingsRegistry.validate: unregistered key ${JSON.stringify(key)}`);
  // A superuser's switch is read as "on only when exactly 1": it stores '0' or '1', never blank, never a near miss.
  if (editOf(e) === 'su' && e.type === 'bool') return value === '0' || value === '1' || 'must be exactly 1 or 0';
  if (e.required === true && typeof value === 'string' && value.trim() === '') return 'cannot be blank';
  const r = validateByType(e.type, value, e.options);
  if (r !== true || typeof e.check !== 'function' || value.trim() === '') return r;   // blank always passes; the type check first
  return e.check(value);
}

module.exports = {
  SETTINGS, SECTIONS, HOME_CAPS, KINDS, TYPES, NEVER_SERVED, TYPE_VALIDATORS, ALSO_WRITE_RULES, assertAlsoWrite, assertSuPosture,
  get, isRegistered, registeredSpelling, editOf, suOnlyKey, capsOf, writeCapsOf, isSecret, automationMayWrite, validate, validateByType,
  ACK_TOKENS,
  /** The code default behind a key (undefined when the key has none — a credential, a secret, a plain setting). */
  defaultOf: (key) => (SETTINGS[key] ? SETTINGS[key].default : undefined),
};
