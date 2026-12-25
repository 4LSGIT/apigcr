// tests/helpers/zoneSwallowCapture.js
//
// What each site of tenancy T8d-3 lane D answers for the IMPLICIT tenant, at
// fixed instants and with scripted databases — one plain object, compared with
// tests/fixtures/zoneSwallow.golden.json, which THIS helper wrote on the commit
// before the lane (d9a90dd). Nothing in it depends on the machine: every
// instant is given, the zone is the firm's, no path and no clock is read.
// The caller sets the clock (jest fake timers) and mocks ./calendarService's
// openStates through `calendar` below.
'use strict';

const NOW = new Date('2026-07-15T16:00:00.000Z');

/** A database that answers the reads these sites make; `hit` = an earlier crash alert exists today. */
function scriptedDb({ hit = false, fails = null, prevButtons = 0 } = {}) {
  const calls = [];
  const alerts = [];
  const query = async (sql, params = []) => {
    const f = String(sql).replace(/\s+/g, ' ').trim();
    calls.push([f.slice(0, 80), params.map((p) => (p instanceof Date ? p.toISOString() : p))]);
    if (fails) throw Object.assign(new Error(fails), { code: 'ER_SCRIPTED' });
    if (f.startsWith('SELECT 1 AS hit FROM system_alerts')) return [hit ? [{ hit: 1 }] : [], []];
    if (f.startsWith('SELECT COUNT(*) AS n FROM system_alerts')) return [[{ n: prevButtons }], []];
    if (f.startsWith('SELECT `user`, user_auth, roles FROM users')) return [[], []];   // no superuser: every button mint fails
    if (/INTO system_alerts/.test(f)) { alerts.push(params.map((p) => (p instanceof Date ? p.toISOString() : p))); return [{ affectedRows: 1, insertId: 5 }, []]; }
    return [[], []];
  };
  return { calls, alerts, query };
}

const show = (v) => (v instanceof Date ? v.toISOString() : v);
const held = (h) => (h === null ? null : { state: h.state, name: h.name, until: show(h.until) });

/**
 * @param {{ openStates: (fn: Function|null) => void, UNKNOWN: string }} calendar  how the caller scripts the calendar mock
 */
async function capture(calendar) {
  const out = {};

  const task = require('../../services/taskService');
  out.fmtStampDate = [null, '', new Date('2026-03-08T04:30:00Z'), new Date('2026-03-08T05:30:00Z'), '2026-11-01 03:30:00', '2026-11-01 05:30:00',
    '2026-07-01T23:59:59Z', 'garbage', 'not a date at all'].map((d) => task.fmtStampDate(d));

  const card = require('../../lib/caseyCardPreview');
  out.cardFirmTime = [null, '', '2026-12-02T14:15:00.000Z', '2026-03-08T06:59:00Z', '2026-03-08T07:00:00Z', 'nope'].map((iso) => card.firmTime(iso));

  const triage = require('../../services/followupTriageService');
  const expiry = require('../../services/followupExpiryService');
  const transient = Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' });
  const plain = new Error('a verdict could not be parsed');
  const late = new Date('2026-07-16T03:30:00.000Z');   // still the 15th in the firm's zone
  out.crashGrade = {};
  for (const [name, mod] of [['triage', triage], ['expiry', expiry]]) {
    const rows = [];
    for (const [label, err, opts, at] of [
      ['transient, first today', transient, {}, NOW],
      ['transient, a repeat', transient, { hit: true }, NOW],
      ['not transient', plain, {}, NOW],
      ['transient, the read fails', transient, { fails: 'gone away' }, NOW],
      ['transient, late evening', transient, {}, late],
    ]) {
      const db = scriptedDb(opts);
      rows.push([label, await mod.crashGrade(db, err, at), db.calls]);
    }
    out.crashGrade[name] = rows;
  }

  const digest = require('../../services/followupDigestService');
  out.digestButtons = [];
  for (const prevButtons of [0, 2]) {
    const db = scriptedDb({ prevButtons });
    let links = null; let threw = null;
    try {
      links = await digest.mintButtons(db, { digestId: 9, user: { user: 7 }, now: late, g: BUTTON_GROUP() });
    } catch (e) { threw = String(e && e.message); }
    out.digestButtons.push({ prevButtons, links: links ? [...links.keys()] : null, threw, alerts: db.alerts });
  }

  const revoke = require('../../routes/api.keySelfRevoke');
  out.revokeEmail = ['api_key', 'session_key'].map((kind) => revoke.buildEmail({
    kind, key: { id: 12, label: 'night sweep', key_prefix: 'yck_abcd', parent_key_id: kind === 'session_key' ? 4 : null },
    reason: 'rotation', ip: '192.0.2.7', userAgent: 'curl/8', at: late,
  }));

  const gate = require('../../services/sendGate');
  out.sendGate = {};
  for (const purpose of ['later', 'automated', 'staff', 'reminder', 'alert', 'reply', 'person']) {
    const row = {};
    calendar.openStates(() => { throw Object.assign(new Error('[calendar] the days are unknown'), { code: calendar.UNKNOWN }); });
    row.unknown = held(await gate.check(scriptedDb(), { purpose, now: NOW }));
    calendar.openStates(() => { throw new Error('the read broke'); });
    row.broken = held(await gate.check(scriptedDb(), { purpose, now: NOW }));
    calendar.openStates(() => () => ({ state: 'open', name: null, until: null }));
    row.open = held(await gate.check(scriptedDb(), { purpose, now: NOW }));
    out.sendGate[purpose] = row;
  }
  calendar.openStates(null);
  out.why = ['unknown', 'night', 'closed', 'quiet'].map((state) => gate.why({ state, name: 'a day' }));

  return JSON.parse(JSON.stringify(out));
}

/** A digest group with two listed rows that can carry buttons — the shape followupDigestService.group() builds. */
function BUTTON_GROUP() {
  const row = (id) => ({ id, last_inbound_at: '2026-07-15 12:00:00', contact_name: 'A Person', why: 'asked a question', category: 'client', priority: 'normal' });
  return { due_soon: [row(31)], new: [row(32)], open: [], folded: { count: 0, ids: [] }, unknown: { count: 0, ids: [] } };
}

module.exports = { capture, scriptedDb, NOW };
