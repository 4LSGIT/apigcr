// tests/helpers/brandsBr2World.js
//
// The scripted database and fixtures of the Brands BR2 suites
// (tests/brandsBr2*.test.js). It answers exactly the statements the code under
// test issues — the resolver's JOIN, the app_settings read, the brand row, the
// appts.brand_id lookup, the contact lookups — and THROWS on anything else, so
// a new or changed query fails the suite instead of passing unseen. Every
// statement is logged (`db.sql`) and every app_settings read's key list
// (`db.settingsAsked`): the query-count assertions read those.

'use strict';

// What app_settings holds. Read fresh by the send sites and the manage page.
const SETTINGS = Object.freeze({
  sms_default_from: '2485550001',
  email_default_from: 'firm-sender@firm.example',
  manage_cancel_template: 'Firm: {{contacts.contact_fname}}, your visit is canceled.',
  manage_reschedule_template: 'Firm: {{contacts.contact_fname}}, your new time is set.',
  manage_fallback_url: '{"url":"https://firm.example/book","button_text":"Book with the firm"}',
  manage_allow_cancel: '1',
  manage_allow_reschedule: '1',
  manage_allow_rebook: '1',
  manage_cutoff_min: '0',
  manage_horizon_days: '30',
  'fe-firm_logo_url': 'https://firm.example/logo.png',
  'fe-firm_site_url': 'https://firm.example',
  'fe-firm_phone': '2485550100',
});

// What lib/firmConfig serves (in memory) — the template identity of the firm.
const FIRM_CONFIG = Object.freeze({
  firm_name: 'Firm LLP',
  firm_address: '["100 Main St","Springfield, MI 48000"]',
  'fe-firm_phone': '2485550100',
  firm_attorney_name: 'Ann Smith',
  firm_email: 'office@firm.example',
  'fe-firm_logo_url': 'https://firm.example/logo.png',
  'fe-firm_site_url': 'https://firm.example',
  app_url: 'https://app.firm.example',
  firm_closed_days: '[]',   // open every day; without a list nothing automated is sent
});

// A brand with every override set. Retired on purpose (active 0): an
// appointment stamped with a retired brand is still that brand's.
const BRAND = Object.freeze({
  id: 3, slug: 'vmc', name: 'Mediation Center', active: 0,
  logo_url: 'https://vmc.example/logo.png', phone: '2487832000', site_url: 'https://vmc.example/',
  email: 'hello@vmc.example', postal_address: ['1 Mediation Way', 'Troy, MI 48084'],
  sms_from: '2487832000', email_from: 'send@vmc.example',
  manage_cancel_template: 'VMC: {{contacts.contact_fname}}, your mediation is canceled.',
  manage_reschedule_template: 'VMC: {{contacts.contact_fname}}, your mediation moved.',
  manage_fallback_url: { url: 'https://vmc.example/book', button_text: 'Book a mediation' },
  public_url: 'https://vmc.example', favicon_url: 'https://vmc.example/favicon.ico', accent_color: '#8c52ff',
  created_by: 6, updated_by: 6,
});

/** BRAND with the named fields blanked (NULL = inherit the firm's). */
function brandWithout(...fields) {
  const b = { ...BRAND };
  for (const f of fields) b[f] = null;
  return b;
}

const PK = { contacts: 'contact_id', appts: 'appt_id', users: 'user' };

// The firm's primary public host (the `hosts` table — lib/publicHosts.js):
// what firmConfig.publicUrl() mints client links on.
const PUBLIC_HOST = 'pub.firm.example';

async function primeFirm(rows = FIRM_CONFIG) {
  const firmConfig = require('../../lib/firmConfig');
  require('../../lib/publicHosts')._test({ db: null, resetCache: true, rows: [{ id: 1, hostname: PUBLIC_HOST, is_primary: 1, redirect_to_primary: 0 }] });
  firmConfig._test({ db: { query: async () => [Object.entries(rows).map(([key, value]) => ({ key, value }))] }, resetCache: true });
  await firmConfig.prime();
}

function resetFirm() {
  require('../../lib/firmConfig')._test({ db: null, resetCache: true });
  require('../../lib/publicHosts')._test({ db: null, resetCache: true });
}

/**
 * @param {object} o
 * @param {object} [o.settings]  app_settings key → value
 * @param {object} [o.brands]    id → row
 * @param {object} [o.contacts]  contact_id → row
 * @param {object} [o.appts]     appt_id → row (brand_id read from it)
 * @param {object} [o.users]     user → row
 * @param {Array}  [o.extra]     [[regex, (params, flat) => result], …] tried first
 */
function makeDb({ settings = SETTINGS, brands = {}, contacts = {}, appts = {}, users = {}, extra = [] } = {}) {
  const tables = { contacts, appts, users };
  const sql = [];
  const settingsAsked = [];

  // The resolver's one JOIN: every `t`.`c` AS `t__c`, FROM the base table,
  // LEFT JOIN the rest, anchors bound joins-first then the base.
  const resolverJoin = (flat, params) => {
    const base = /FROM `(\w+)`/.exec(flat)[1];
    const joins = [...flat.matchAll(/LEFT JOIN `(\w+)` ON `\w+`\.`(\w+)` = \?/g)].map((m) => ({ t: m[1], col: m[2] }));
    const baseCol = /WHERE `\w+`\.`(\w+)` = \?/.exec(flat)[1];
    const anchors = [...joins.map((j, i) => ({ ...j, val: params[i] })), { t: base, col: baseCol, val: params[joins.length] }];
    const rowOf = {};
    for (const a of anchors) {
      if (!tables[a.t] || PK[a.t] !== a.col) throw new Error(`brandsBr2World: no fixture table for ${a.t}.${a.col}`);
      rowOf[a.t] = tables[a.t][a.val] || null;
    }
    if (!rowOf[base]) return [[]];
    const out = {};
    for (const m of flat.matchAll(/`(\w+)`\.`(\w+)` AS `(\w+)`/g)) {
      const row = rowOf[m[1]];
      if (row && !(m[2] in row) && m[2] !== PK[m[1]]) throw new Error(`brandsBr2World: Unknown column '${m[1]}.${m[2]}'`);
      out[m[3]] = row ? (m[2] === PK[m[1]] && !(m[2] in row) ? anchors.find((a) => a.t === m[1]).val : row[m[2]]) : null;
    }
    return [[out]];
  };

  const query = async (text, params = []) => {
    const flat = String(text).replace(/\s+/g, ' ').trim();
    sql.push(flat);
    for (const [re, fn] of extra) if (re.test(flat)) return fn(params, flat);
    if (flat === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') {
      settingsAsked.push([...params[0]]);
      return [params[0].filter((k) => settings[k] != null).map((k) => ({ key: k, value: settings[k] }))];
    }
    if (flat === 'SELECT * FROM brands WHERE id = ? LIMIT 1') {
      const b = brands[params[0]];
      return [b ? [structuredClone(b)] : []];
    }
    if (flat === 'SELECT brand_id FROM appts WHERE appt_id = ? LIMIT 1') {
      const a = appts[params[0]];
      return [a ? [{ brand_id: a.brand_id ?? null }] : []];
    }
    if (flat === 'SELECT contact_phone, contact_email FROM contacts WHERE contact_id = ?') {
      const c = contacts[params[0]];
      return [c ? [{ contact_phone: c.contact_phone, contact_email: c.contact_email }] : []];
    }
    if (flat === 'SELECT contact_phone FROM contacts WHERE contact_id = ?') {
      const c = contacts[params[0]];
      return [c ? [{ contact_phone: c.contact_phone }] : []];
    }
    if (/^SELECT `\w+`\.`\w+` AS `\w+`/.test(flat)) return resolverJoin(flat, params);
    throw new Error(`brandsBr2World: unrouted SQL — ${flat.slice(0, 160)}`);
  };

  const db = { query, sql, settingsAsked };
  db.count = (re) => sql.filter((s) => re.test(s)).length;
  db.getConnection = async () => ({ query, release: () => {} });
  return db;
}

const BRAND_LOOKUP = /^SELECT brand_id FROM appts WHERE appt_id = \? LIMIT 1$/;
const BRAND_ROW = /^SELECT \* FROM brands WHERE id = \? LIMIT 1$/;
const SETTINGS_READ = /FROM app_settings WHERE `key` IN/;

/** Wait for a fire-and-forget pipeline: until pred() or `turns` event-loop turns (bounded). */
async function settle(pred = () => false, turns = 300) {
  for (let i = 0; i < turns && !pred(); i += 1) await new Promise((r) => setImmediate(r));
}

module.exports = { SETTINGS, FIRM_CONFIG, BRAND, brandWithout, makeDb, primeFirm, resetFirm, settle,
  BRAND_LOOKUP, BRAND_ROW, SETTINGS_READ };
