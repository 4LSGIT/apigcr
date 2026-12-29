// services/senderUsageService.js
//
/**
 * What names a sender (an email_credentials row) and can still send from it.
 * Read-only. Asked by services/mailboxRetireService.js for the Retire dialog.
 *
 *   senderUsage(db, senderIds, { exceptMailboxes }) →
 *     [{ sender_id, address, marketing, uses: [{kind, label}], more: [{kind, n}] }]
 *     one entry per sender, id order; `uses` holds at most PER_SOURCE of a kind,
 *     `more` how many of that kind are left out. Throws when any source cannot be
 *     read: a part of the list must never pass for the whole.
 *
 * HOW EACH PLACE NAMES IT. A mailbox by the sender's id; everything else by its
 * ADDRESS, as emailService looks it up. Columns are compared as that lookup does
 * (`=`, the columns' own collation). In a JSON definition the address is the whole
 * value, in any letter case, of a key a From is read from (FROM_KEYS), at any depth;
 * never a LIKE, so an address that contains this one is not a hit. A trigger, ingest
 * or hook action holds a literal in single quotes (lib/actionDispatchers
 * resolveParamsMapping); without them it is a path.
 *
 * ONLY WHAT CAN STILL SEND is listed. An active workflow's or sequence's published
 * version, and any version a run or enrolment not finished yet is on; an active
 * action of an active rule or hook; a job waiting or running; a campaign not finished;
 * an action link still open. A draft is not. A retired brand is: its older records send
 * from it.
 *
 * NOT SEEN: a From worked out at run time (a placeholder, custom code, a mapper's
 * constant), or inside a text (an http body template, a webhook body kept as text); an
 * address written in this app's own code, which the first firm's automations send from when
 * nothing else is set (lib/tenantDefaults: email_automations and AUTO_EMAIL both blank, and
 * validate_case_trustee's debug_email_from).
 * Whoever shows the list says so.
 *
 * NEVER in the answer: a setting's value, or any part of a definition but its name.
 */

'use strict';

const { getSettings } = require('./settingsService');
const { SETTINGS } = require('../lib/settingsRegistry');

const PER_SOURCE = 10;

// The parameters whose value is a sender's address (every registry function's From,
// pinned by tests/senderUsage.test.js), and the functions whose `from` only goes
// into a record.
const FROM_KEYS = Object.freeze(['from', 'email_from', 'debug_email_from', 'marketing_sender']);
const FROM_IS_NO_SENDER = Object.freeze(['create_log', 'phone_log']);

// The settings an email is sent from: registered as an address, and read as a From
// (tests/senderUsage.test.js makes every setting of that type a choice, this list or not).
const FROM_SETTINGS = Object.freeze([
  'email_automations', 'email_default_from', 'alert_from_email', 'web_ack_email_from', 'portal_email_from', 'mcp_email_from',
]);

const PATHS = FROM_KEYS.map((k) => `'$**.${k}'`).join(', ');
const names = (column, value = 'LOWER(ec.email)') =>
  `JSON_CONTAINS(LOWER(JSON_EXTRACT(${column}, ${PATHS})), JSON_QUOTE(${value}))`;
const namesQuoted = (column) => names(column, `CONCAT("'", LOWER(ec.email), "'")`);
const isNoRecord = (fn) => `COALESCE(${fn}, '') NOT IN (${FROM_IS_NO_SENDER.map((f) => `'${f}'`).join(', ')})`;
const sends = (column) => isNoRecord(`JSON_UNQUOTE(JSON_EXTRACT(${column}, '$.function_name'))`);

const named = (what, id, name) => `${what} ${id}${name ? ` (${name})` : ''}`;
const ruleSource = (kind, rules, actions, word) => ({
  kind,
  columns: 'r.id, r.name, a.id AS action_id, a.name AS action_name',
  from: `${rules} r JOIN ${actions} a ON a.rule_id = r.id`,
  where: `r.active = 1 AND a.active = 1 AND ${sends('a.config')} AND ${namesQuoted('a.config')}`,
  order: 'r.id, a.position, a.id',
  label: (r) => `${named(word, r.id, r.name)}, action ${r.action_name || `#${r.action_id}`}`,
});

/**
 * Each: the rows x (`from`, `where`) that name sender ec. `order` is unique. A workflow or
 * sequence keeps every version it ever had: the ones that count are chosen first (`v`), so
 * only their steps have their JSON read.
 */
const SOURCES = Object.freeze([
  {
    kind: 'workflow',
    columns: 'w.id, w.name, s.step_number, s.version, (w.active = 1 AND s.version = w.current_version) AS is_current',
    from: `(SELECT id, current_version AS version FROM workflows WHERE active = 1
        UNION SELECT workflow_id, workflow_version FROM workflow_executions
               WHERE status IN ('pending', 'active', 'processing', 'delayed', 'held')) v
      JOIN workflows w ON w.id = v.id JOIN workflow_steps s ON s.workflow_id = v.id AND s.version = v.version`,
    where: `${sends('s.config')} AND ${names('s.config')}`,
    order: 'w.id, s.version DESC, s.step_number',
    label: (r) => `${named('Workflow', r.id, r.name)}, step ${r.step_number}${Number(r.is_current) ? '' : `, in version ${r.version}, which has runs not finished`}`,
  },
  {
    kind: 'sequence',
    columns: 't.id, t.name, s.step_number, s.version, (t.active = 1 AND s.version = t.current_version) AS is_current',
    from: `(SELECT id, current_version AS version FROM sequence_templates WHERE active = 1
        UNION SELECT template_id, template_version FROM sequence_enrollments WHERE status = 'active') v
      JOIN sequence_templates t ON t.id = v.id JOIN sequence_steps s ON s.template_id = v.id AND s.version = v.version`,
    where: `${sends('s.action_config')} AND ${names('s.action_config')}`,
    order: 't.id, s.version DESC, s.step_number',
    label: (r) => `${named('Sequence', r.id, r.name)}, step ${r.step_number}${Number(r.is_current) ? '' : `, in version ${r.version}, which has people still in it`}`,
  },
  {
    kind: 'job',
    columns: 'j.id, j.name, j.type',
    from: 'scheduled_jobs j',
    where: `j.status IN ('pending', 'running') AND j.active = 1 AND j.type IN ('one_time', 'recurring')
      AND (j.expires_at IS NULL OR j.expires_at > NOW()) AND ${sends('j.data')} AND ${names('j.data')}`,
    order: 'j.id',
    label: (r) => named(r.type === 'recurring' ? 'Recurring job' : 'Scheduled job', r.id, r.name),
  },
  ruleSource('trigger', 'trigger_rules', 'trigger_rule_actions', 'Trigger rule'),
  ruleSource('email_rule', 'email_ingest_rules', 'email_ingest_rule_actions', 'Email rule'),
  ruleSource('phone_rule', 'phone_ingest_rules', 'phone_ingest_rule_actions', 'Phone rule'),
  {
    kind: 'hook',
    columns: 'h.id, h.name, x.name AS target_name',
    from: 'hooks h JOIN hook_targets x ON x.hook_id = h.id',
    where: `h.active = 1 AND x.active = 1 AND ${sends('x.config')} AND ${namesQuoted('x.config')}`,
    order: 'h.id, x.position, x.id',
    label: (r) => `${named('Hook', r.id, r.name)}, target ${r.target_name}`,
  },
  {
    kind: 'action_link',   // options: [{value, label, plan: [{fn, params}]}] (ctaService.validateOptions).
    // Counted, not EXISTS: MySQL 8.4 makes that a hash semijoin which reads the JSON_TABLE of one link for all of them.
    columns: 'c.id, c.name',
    from: 'cta_links c',
    where: `c.status = 'active' AND c.expires_at > UTC_TIMESTAMP() AND (
        SELECT COUNT(*) FROM JSON_TABLE(c.options, '$[*].plan[*]' COLUMNS (fn VARCHAR(191) PATH '$.fn', params JSON PATH '$.params')) p
         WHERE ${isNoRecord('p.fn')} AND ${names('p.params')}) > 0`,
    order: 'c.id',
    label: (r) => named('Action link', r.id, r.name),
  },
  {
    kind: 'campaign',
    columns: 'c.campaign_id AS id, c.subject, c.status',
    from: 'campaigns c',
    where: "c.type = 'email' AND c.status IN ('draft', 'scheduled', 'sending', 'paused') AND c.sender = ec.email",
    order: 'c.campaign_id',
    label: (r) => `${named('Campaign', r.id, r.subject)}, ${r.status}`,
  },
  {
    kind: 'brand',
    columns: 'b.id, b.name, b.active',
    from: 'brands b',
    where: '(b.email_from = ec.email OR b.marketing_sender = ec.email)',
    order: 'b.id',
    label: (r) => `Brand ${r.name}${Number(r.active) ? '' : ' (retired)'}`,
  },
  {
    kind: 'user',
    columns: 'u.user AS id, u.user_name',
    from: 'users u',
    where: "u.user_auth LIKE 'authorized%' AND u.default_email = ec.email",
    order: 'u.user',
    label: (r) => `${r.user_name}'s default sender`,
  },
  {
    kind: 'mailbox',
    columns: 'm.id, m.address',
    from: 'mailboxes m',
    where: 'm.send_credential_id = ec.id AND m.active = 1 AND m.id NOT IN (?)',
    order: 'm.id',
    label: (r) => `Mailbox ${r.address}`,
    params: ({ exceptMailboxes }) => [exceptMailboxes.length ? exceptMailboxes : [0]],
  },
]);

/** One source's rows for every sender at once: PER_SOURCE each, and how many there are. */
const sourceSql = (s) => `
  SELECT * FROM (
    SELECT ec.id AS for_sender, ${s.columns},
           ROW_NUMBER() OVER (PARTITION BY ec.id ORDER BY ${s.order}) AS row_no,
           COUNT(*) OVER (PARTITION BY ec.id) AS total
      FROM email_credentials ec JOIN (${s.from})
     WHERE ec.id IN (?) AND ${s.where}) found
   WHERE row_no <= ${PER_SOURCE}
   ORDER BY for_sender, row_no`;

/** key → the address the app would send from by it. */
async function fromSettings(db) {
  const stored = await getSettings(db, [...FROM_SETTINGS]);
  const { cfg, REGISTRY } = require('../lib/firmConfig');   // lazy require (convention)
  return FROM_SETTINGS.map((key) => {
    const own = String(stored[key] ?? '').trim();
    // A blank one that has an env fallback is read through it (email_automations).
    return [key, own || (REGISTRY[key] ? String(cfg(key) ?? '').trim() : '')];
  });
}

async function senderUsage(db, senderIds, { exceptMailboxes = [] } = {}) {
  if (!senderIds.length) return [];
  const [senders] = await db.query('SELECT id, email, bulk_ok FROM email_credentials WHERE id IN (?) ORDER BY id', [senderIds]);
  const out = new Map(senders.map((s) => [Number(s.id), { sender_id: Number(s.id), address: s.email, marketing: !!Number(s.bulk_ok), uses: [], more: [] }]));
  for (const source of SOURCES) {
    const [rows] = await db.query(sourceSql(source), [senderIds, ...(source.params ? source.params({ exceptMailboxes }) : [])]);
    for (const r of rows) {
      const sender = out.get(Number(r.for_sender));
      if (!sender) continue;   // made since the read above
      sender.uses.push({ kind: source.kind, label: source.label(r) });
      if (Number(r.row_no) === PER_SOURCE && Number(r.total) > PER_SOURCE) sender.more.push({ kind: source.kind, n: Number(r.total) - PER_SOURCE });
    }
  }
  for (const [key, address] of await fromSettings(db)) {
    for (const sender of out.values()) {
      if (address && address.toLowerCase() === String(sender.address).toLowerCase()) sender.uses.push({ kind: 'setting', label: `Setting: ${SETTINGS[key].label}` });
    }
  }
  return [...out.values()];
}

module.exports = { senderUsage, SOURCES, FROM_KEYS, FROM_IS_NO_SENDER, FROM_SETTINGS, PER_SOURCE };
