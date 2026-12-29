// services/platform/tenantStarter.js
//
// THE STARTER: the few rows a NEW tenant's database is given beyond its users,
// settings and hosts, so that the product can be used on the first day
// (tenancy T8d-4). Two callers, one list:
//   services/platform/provisionTenant.js  the seed step, for a tenant being built
//   scripts/tenantStarterSeed.js          for a tenant built before this existed
//
// WHAT IS IN IT, AND WHY ONLY THIS. Each entry is something the code PROVES a
// tenant cannot work without, in words no firm chose:
//   setting firm_closed_days = []     services/calendarService.js loadRules
//                                     throws CLOSED_DAYS_UNKNOWN while the row
//                                     is missing; [] is "open every day".
//   setting storage_folders           the platform's folder tree (lib/
//                                     storageDefaults.js): the contact folders
//                                     of services/caseService.js exist only
//                                     where this row says so.
//   one intake pipeline, three stages a case can be moved only through a
//                                     pipeline (services/pipelineService.js),
//                                     and a new case is in the intake phase.
//   one appointment type, one length  a booking page must name a type from
//                                     calendar_item_types (routes/
//                                     api.bookingViews.js), and the staff
//                                     pickers offer the options table.
// Nothing here names a practice area. What a firm would argue about — its case
// types, its matter pipelines, contact roles and relations, reminder sequences
// — is NOT seeded: ref/plans.md lists it for the owner.
//
// THE RULE OF A WRITE — a starter row is never laid over a tenant's own:
//   a SETTING  is written only when the tenant has NO row under that key
//              (a blank row is the tenant's answer);
//   a GROUP    (some tables that belong together) is written only when EVERY
//              table of the group is EMPTY.
// So a second run writes nothing, and a tenant that has made its own pipeline
// is never given this one. The caller owns the transaction.
//
// A leaf: its one require is lib/storageDefaults.js, which reads no setting and
// no environment — what this file says is the same for every tenant.
'use strict';

const { STORAGE_DEFAULTS } = require('../../lib/storageDefaults');

const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';

const SETTINGS = Object.freeze([
  Object.freeze({ key: 'firm_closed_days', value: '[]' }),
  Object.freeze({ key: 'storage_folders', value: JSON.stringify(STORAGE_DEFAULTS.storage_folders) }),
]);

// The intake pipeline. Stage keys are [a-z0-9_] (pipelineAdminService STAGE_KEY_RE); a label is at most 50
// characters (it is written to cases.case_status). `case_stage` is the engine's own life-cycle word.
const PIPELINE = Object.freeze({
  template: Object.freeze({ name: 'Intake', case_type: '', case_subtype: '', role: 'intake', is_default: 0, description: null, active: 1 }),
  stages: Object.freeze([
    Object.freeze({ stage_number: 1, stage_key: 'new', internal_label: 'New', client_label: 'Received', case_stage: 'Open', client_visible: 1, is_terminal: 0, lane: 'main', default_rec: '', active: 1 }),
    Object.freeze({ stage_number: 2, stage_key: 'in_progress', internal_label: 'In progress', client_label: 'In progress', case_stage: 'Open', client_visible: 1, is_terminal: 0, lane: 'main', default_rec: '', active: 1 }),
    Object.freeze({ stage_number: 3, stage_key: 'closed', internal_label: 'Closed', client_label: 'Closed', case_stage: 'Closed', client_visible: 1, is_terminal: 1, lane: 'main', default_rec: '', active: 1 }),
  ]),
});

// The appointment type, and the one length the staff pickers offer for it on both of their surfaces
// (services/calendarTypeService.js SURFACES).
const APPOINTMENT = Object.freeze({
  type: Object.freeze({ type_key: 'meeting', label: 'Meeting', kind: 'meeting', singleton: 0, blocks_default: 'attendee', client_attends: 1, default_length: 30, active: 1, sort_order: 0 }),
  option: Object.freeze({ type_key: 'meeting', label: null, length: 30, surfaces: JSON.stringify(['new_client', 'follow_up']), sort_order: 0, active: 1 }),
});

async function insert(send, db, table, row) {
  const cols = Object.keys(row);
  return send(`INSERT INTO ${q(db)}.${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => row[c]));
}

const GROUPS = Object.freeze([
  Object.freeze({
    name: 'pipeline',
    tables: Object.freeze(['pipeline_templates', 'pipeline_stages']),
    what: `one pipeline ("${PIPELINE.template.name}", role ${PIPELINE.template.role}) with ${PIPELINE.stages.length} stages (${PIPELINE.stages.map((s) => s.internal_label).join(', ')})`,
    rows: 1 + PIPELINE.stages.length,
    async write(send, db) {
      const made = await insert(send, db, 'pipeline_templates', PIPELINE.template);
      const id = Number(made && made.insertId);
      if (!Number.isInteger(id) || id < 1) throw Object.assign(new Error('the pipeline row was written and the server gave no id for it'), { code: 'STARTER_NO_ID' });
      for (const s of PIPELINE.stages) await insert(send, db, 'pipeline_stages', { template_id: id, ...s });
    },
  }),
  Object.freeze({
    name: 'appointment type',
    tables: Object.freeze(['calendar_item_types', 'calendar_type_options']),
    what: `one appointment type ("${APPOINTMENT.type.label}", ${APPOINTMENT.option.length} minutes)`,
    rows: 2,
    async write(send, db) {
      await insert(send, db, 'calendar_item_types', APPOINTMENT.type);
      await insert(send, db, 'calendar_type_options', APPOINTMENT.option);
    },
  }),
]);

const TABLES = Object.freeze(['app_settings', ...GROUPS.flatMap((g) => g.tables)]);

/**
 * What of the starter this database still lacks. SELECTs only.
 * `send(sql, values)` → rows; `db` the tenant's schema.
 * → { settings: [{ key, value }], groups: [group], kept: [text], problems: [text] }
 * `kept` says what is left alone and why; a problem (a table the schema does
 * not have) means nothing may be written.
 */
async function pending(send, db) {
  const out = { settings: [], groups: [], kept: [], problems: [] };
  const have = new Set((await send('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? AND table_name IN (?)', [db, TABLES])).map((r) => String(r.t)));
  for (const t of TABLES) if (!have.has(t)) out.problems.push(`the schema has no \`${t}\` table`);
  if (out.problems.length) return out;
  const rows = await send(`SELECT \`key\` AS k FROM ${q(db)}.\`app_settings\` WHERE \`key\` IN (?)`, [SETTINGS.map((s) => s.key)]);
  const held = new Set(rows.map((r) => String(r.k).toLowerCase()));
  for (const s of SETTINGS) {
    if (held.has(s.key)) out.kept.push(`setting ${s.key}: the tenant has its own row`);
    else out.settings.push(s);
  }
  for (const g of GROUPS) {
    const full = [];
    for (const t of g.tables) {
      const [c] = await send(`SELECT COUNT(*) AS n FROM ${q(db)}.${q(t)}`);
      if (Number(c.n) !== 0) full.push(`${t} holds ${Number(c.n)} row(s)`);
    }
    if (full.length) out.kept.push(`${g.name}: ${full.join(', ')}`);
    else out.groups.push(g);
  }
  return out;
}

/** How many rows a plan would write. */
const rowsOf = (plan) => plan.settings.length + plan.groups.reduce((n, g) => n + g.rows, 0);

/** One plain line per thing a plan would write. */
function describe(plan) {
  return [...plan.settings.map((s) => `setting ${s.key} = ${s.value.length > 60 ? `${s.value.slice(0, 57)}...` : s.value}`), ...plan.groups.map((g) => g.what)];
}

/**
 * Write a plan pending() gave. INSERTs only, never an UPDATE or a DELETE; the
 * caller holds the transaction, and asks pending() inside it. → rows written.
 */
async function write(send, db, plan) {
  if (plan.problems.length) throw Object.assign(new Error(plan.problems.join('; ')), { code: 'STARTER_NOT_READY' });
  for (const s of plan.settings) await send(`INSERT INTO ${q(db)}.\`app_settings\` (\`key\`, \`value\`, is_secret, is_editable) VALUES (?, ?, 0, 0)`, [s.key, s.value]);
  for (const g of plan.groups) await g.write(send, db);
  return rowsOf(plan);
}

module.exports = { pending, write, describe, rowsOf, SETTINGS, PIPELINE, APPOINTMENT, GROUPS, TABLES };
