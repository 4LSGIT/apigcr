// services/platform/schemaDriftWatch.js
//
// The platform operator is told when a tenant's schema falls behind the
// reference schema's (tenancy PC2.5), without anyone remembering to look. Run
// at the end of the error sweep of the alert sink's owner (lib/alerting.js,
// every 15 minutes; lib/platformDb.js sinkOwner); compares at most once in
// CHECK_EVERY_MS.
//
// TWO HANDLES, NEVER ONE (tenancy R2a). `reference` is read and nothing else:
// the schema every tenant's is compared with. `sink` is the operator's
// database: the alerts, the state row and the switch are there. While the
// wired tenant owns the sink both are its one handle; they are two parameters
// so that moving the sink cannot move the reference. A call without both does
// not run.
//
// THE DAY THE SINK'S OWNER CHANGES (tenancy R2c). The state row and the switch
// are rows of the SINK, so each store has its own and neither is copied:
//   - the new store starts with no state: its first sweep as the sink runs a
//     check at once, and what it finds is on its FIRST day there — a tenant
//     behind is a warning (mailed to nobody) and becomes an error on the next
//     day's check, as for a newly found difference. The move itself mails no
//     drift alert;
//   - the store that was left keeps its row untouched. When the sink comes
//     back, its `at` decides: within CHECK_EVERY_MS nothing runs; later, a
//     check runs with the `since` days it kept, so a tenant still behind is
//     an error at once (true: it has been behind since then);
//   - so with the owner changing any number of times in a day — the fallback
//     of lib/platformDb.js can do that — each store is checked at most once
//     in CHECK_EVERY_MS, and holds at most ONE row per subject and UTC day
//     (dedup_key). Two stores, never more: no storm;
//   - the switch is not carried: a watch switched off on one store ('0') is
//     on at the other until its own row says '0'.
//
// THE REFERENCE in this file's texts is the implicit tenant (lib/tenant.js
// implicit()), whose handle the caller passes as `reference`, said by its id as
// schemaDrift.js says it (REFERENCE_NAME: "tenant 1" while that id is 1).
// Nothing here compares an id with 1, and no key holds the reference's id:
// its own subject is the word `reference`, every other key is the COMPARED
// tenant's id. So when the implicit tenant gets another id (ruled: a platform
// tenant takes id 1) the words follow and no alert row or state entry moves.
//
//   run({ reference, sink }, { tenants, poolFor, now }) → { ran, reason?, checked, behind, raised, unread, skipped, reference? }
//       reference the reference tenant's handle: its schema is read, once
//       sink      the operator's handle: the alert rows, the state row and
//                 the switch
//       tenants   [{ id, slug }] — the ACTIVE tenants other than the reference
//       poolFor   (tenant) → that tenant's own handle (it may throw)
//       Never throws. ran = this run took the turn. raised = alert rows this
//       run WROTE (a row already there for the day is not one). skipped =
//       tenants the time budget did not reach. reference = the code, when the
//       reference schema could not be read.
//       reason: 'no_tenants' | 'switched_off' | 'not_due' | 'error' (ours,
//       and a call that did not name both handles), with `code`: what
//       stopped it. This file only logs that; the caller raises it on the
//       sink (lib/alerting.js, schema_drift_not_run) — the sink may be what
//       this file was not handed. The caller reads this file's state row
//       for `at` (STATE_KEY, CHECK_EVERY_MS): that alert is an error only
//       when no check has finished for more than a day past due.
//
// THE REFERENCE IS READ ONCE per run and every tenant is compared with that
// one reading (as `tenants.js drift` does). When it cannot be read nothing is
// compared and ONE alert says so — never one per tenant.
//
// WHAT IS RAISED (system_alerts on the sink, source 'app'; ONE row
// per subject and UTC day — dedup_key):
//   schema_drift         schema_drift:<tenant id>         the tenant is BEHIND
//       warning on the first day it is found behind, error from the next
//       day that still finds it so (the alert convention: a warning mails
//       nobody, so it must not stay one). The text is the slug, the counts,
//       at most MAX_NAMED differences by class and object, and the command
//       that prints them all. Never a schema's name.
//   schema_drift_unread  schema_drift:unread:<tenant id>  the tenant's schema
//                        schema_drift:unread:reference    the reference's
//       could not be read (a code). Nothing is concluded from it: what was
//       known about the tenant stays as it was. Severity by the same
//       convention, so the watch cannot go blind unnoticed: ERROR at once for
//       a code that does not pass by itself (PERMANENT: the account cannot
//       see, the schema is not there, access denied), else a warning on the
//       first day and an error from the second day in a row.
//   schema_drift_state   schema_drift:state               warning: the result
//       could not be written to the state row; the check runs again.
// A tenant that is only AHEAD, or differs only in comments or in custom
// columns, raises nothing: the Tenants page and `tenants.js drift` show it.
//
// BETWEEN CHECKS nothing is kept in memory. app_settings.schema_drift_watch_state
// (a row of the sink's database, this file's alone):
//   lease   a run in progress: taken by one conditional UPDATE before
//           anything is read, so of two instances one compares. It lasts
//           LEASE_MS; a run that dies leaves it to lapse and the next sweep
//           after that runs the check again, the same day.
//   at      when a check last FINISHED — written with the results, by the run
//           that holds the lease. Anything but a time in the last
//           CHECK_EVERY_MS means due. A run that could not read the reference
//           does not write it: it is tried again when its lease lapses.
//   behind  { "<tenant id>": { since: "YYYY-MM-DD" } } — the day a tenant was
//           first found behind; removed when a check finds it in step.
//   unread  { "<tenant id>" | "reference": { since } } — the day a schema was
//           first not readable; removed when it is read.
//   next    the tenant id the next check starts from: the first one the time
//           budget did not reach, so a long list is covered over the days
//           and its tail is never starved. null = from the lowest id.
// The setting schema_drift_watch = '0' (the sink's row: the operator's switch)
// switches the watch off. A sweep that is not due costs three statements.
//
// This file opens nothing and names no tenant module: the caller hands in the
// list and the handles.
'use strict';

const drift = require('./schemaDrift');

const STATE_KEY = 'schema_drift_watch_state';
const SWITCH_KEY = 'schema_drift_watch';
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
// How long a run may hold the turn without finishing. Far above BUDGET_MS; a run that died is retried after it.
const LEASE_MS = 30 * 60 * 1000;
// Two instances' clocks differ a little: a stamp this far ahead is a turn just taken, not a wrong date.
const CLOCK_SLACK_MS = 5 * 60 * 1000;
// The sweep runs inside the job runner's request: past this the tenants left are not compared this time.
const BUDGET_MS = 60 * 1000;
const MAX_NAMED = 10;
const MAX_TENANTS_KEPT = 500;
const REFERENCE = 'reference';
const REF = drift.REFERENCE_NAME;                                  // 'tenant <the implicit id>'
const REF_CAPITAL = REF.charAt(0).toUpperCase() + REF.slice(1);
const CODE_SHAPE = /^[A-Za-z0-9_:.-]{1,80}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// A failure that does not pass by itself: an error at once. Anything else (a timeout, a lost connection, a code
// this file has not seen) is a warning on its first day.
const PERMANENT = /^(?:DRIFT_BLIND(?::.*)?|DRIFT_NO_SCHEMA|DRIFT_BAD_SCHEMA|ER_BAD_DB_ERROR|ER_NO_SUCH_TABLE|ER_[A-Z_]*ACCESS_DENIED[A-Z_]*)$/;

// Our row as a JSON object: anything else in it (blank, cut, edited by hand) counts as empty.
const STATE = "IF(IF(JSON_VALID(`value`), JSON_TYPE(`value`), '') = 'OBJECT', `value`, '{}')";

// A failure as a code, the way the Tenants page says it: the server ending a statement is DRIFT_TIMEOUT.
const codeOf = (err) => {
  const raw = String((err && err.code) || 'ERROR');
  const code = (raw === 'ER_QUERY_TIMEOUT' ? 'DRIFT_TIMEOUT' : raw) + (err && typeof err.reason === 'string' ? `:${err.reason}` : '');
  return CODE_SHAPE.test(code) ? code : 'ERROR';
};

async function switchedOff(db) {
  const [[row]] = await db.query('SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', [SWITCH_KEY]);
  return !!row && String(row.value == null ? '' : row.value).trim() === '0';
}

const AT = `COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${STATE}, '$.at')), '')`;
const LEASE = `COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${STATE}, '$.lease')), '')`;

// Take the turn for this run: its stamp (the lease), or null when no check is due or another run holds it. Of two
// runs at once, one gets it.
async function takeTurn(db, now) {
  const stamp = new Date(now).toISOString();
  const ahead = new Date(now + CLOCK_SLACK_MS).toISOString();
  await db.query('INSERT IGNORE INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, \'{}\', 0, 0)', [STATE_KEY]);
  const [r] = await db.query(
    `UPDATE app_settings SET \`value\` = JSON_SET(${STATE}, '$.lease', ?)
      WHERE \`key\` = ?
        AND NOT (${AT} > ? AND ${AT} <= ?)
        AND NOT (${LEASE} > ? AND ${LEASE} <= ?)`,
    [stamp, STATE_KEY, new Date(now - CHECK_EVERY_MS).toISOString(), ahead, new Date(now - LEASE_MS).toISOString(), ahead]
  );
  return r.affectedRows === 1 ? stamp : null;
}

const sinceOf = (bag) => Object.fromEntries(Object.entries(bag && typeof bag === 'object' && !Array.isArray(bag) ? bag : {})
  .filter(([id, v]) => (/^[0-9]{1,9}$/.test(id) || id === REFERENCE) && v && typeof v.since === 'string' && DAY.test(v.since))
  .map(([id, v]) => [id, { since: v.since }]));

// What the last check left: since which day each tenant has been behind / not readable, and where to start. An
// entry that is not ours is dropped.
async function readState(db) {
  const [[row]] = await db.query('SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', [STATE_KEY]);
  let state = {};
  try { state = JSON.parse(row.value); } catch (_e) { state = {}; }
  if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
  return { behind: sinceOf(state.behind), unread: sinceOf(state.unread), next: Number.isInteger(state.next) && state.next > 0 ? state.next : null };
}

// The results, only while the turn is still ours. `finished` writes `at` and gives the lease back; without it the
// lease stays and lapses, so the check is tried again. → whether our row took them.
async function keep(db, stamp, { behind, unread, next }, finished) {
  const cut = (bag) => JSON.stringify(Object.fromEntries(Object.entries(bag).slice(0, MAX_TENANTS_KEPT)));
  const set = `JSON_SET(${STATE}, '$.behind', CAST(? AS JSON), '$.unread', CAST(? AS JSON), '$.next', CAST(? AS JSON)${finished ? ", '$.at', ?" : ''})`;
  const [r] = await db.query(
    `UPDATE app_settings SET \`value\` = ${finished ? `JSON_REMOVE(${set}, '$.lease')` : set}
      WHERE \`key\` = ? AND ${LEASE} = ?`,
    [cut(behind), cut(unread), JSON.stringify(next), ...(finished ? [stamp] : []), STATE_KEY, stamp]
  );
  return r.affectedRows === 1;
}

// The alert's text for a tenant that is behind: the counts and at most MAX_NAMED differences. No schema name.
function behindText(slug, summary, findings) {
  const named = findings.filter((f) => drift.BEHIND.includes(f.class)).slice(0, MAX_NAMED).map((f) => `${f.class} ${f.object}`);
  const left = summary.behind - named.length;
  return [
    `${slug}: ${summary.behind} behind, ${summary.ahead} ahead of ${REF}'s schema.`,
    `${named.join('; ')}${left > 0 ? `; … and ${left} more` : ''}.`,
    `Every difference: node scripts/tenants.js drift --only ${slug}`,
    'What was run through the migration runner: node scripts/tenants.js migrations',
  ].join('\n');
}

// One alert row for a subject and a day, unless it is there already. → true when THIS call wrote it.
async function raise(db, alert, o) {
  const there = async () => { const [[row]] = await db.query('SELECT COUNT(*) AS n FROM system_alerts WHERE dedup_key = ?', [o.dedup_key]); return Number(row.n) > 0; };
  if (await there()) return false;
  await alert(db, { source: 'app', ...o });
  return there();
}

// A schema that could not be read, by the alert convention: permanent → error at once; else the first day a
// warning, a later day an error.
const unreadSeverity = (code, since, today) => (PERMANENT.test(code) || since !== today ? 'error' : 'warning');

const isHandle = (h) => !!h && typeof h.query === 'function';

async function run(handles, { tenants = [], poolFor, now = Date.now() } = {}) {
  const out = { ran: false, checked: 0, behind: 0, raised: 0, unread: 0, skipped: 0 };
  try {
    // both by name: a bare handle (the call before R2a) or one of the two missing is a caller's bug, and nothing is read
    const { reference, sink: db } = handles && typeof handles === 'object' ? handles : {};
    if (!isHandle(reference) || !isHandle(db)) throw Object.assign(new Error('schemaDriftWatch.run takes { reference, sink }'), { code: 'DRIFT_WATCH_HANDLES' });
    const list = (Array.isArray(tenants) ? tenants : []).filter((t) => t && Number.isInteger(t.id) && typeof t.slug === 'string').sort((a, b) => a.id - b.id);
    if (!list.length) return { ...out, reason: 'no_tenants' };
    if (await switchedOff(db)) return { ...out, reason: 'switched_off' };
    const stamp = await takeTurn(db, now);
    if (stamp === null) return { ...out, reason: 'not_due' };
    out.ran = true;
    const { alert } = require('../../lib/alerting');   // lazy require (convention): alerting calls this file
    const today = new Date(now).toISOString().slice(0, 10);
    const before = await readState(db);
    const after = { behind: {}, unread: {}, next: null };
    // written however the run ends; a failure to write is said, not only logged
    const save = async (finished) => {
      let kept = true;
      let code = null;
      try { kept = await keep(db, stamp, after, finished); } catch (e) { kept = false; code = codeOf(e); }
      if (code === null) return kept;
      console.error(`[schemaDriftWatch] the state row could not be written (${code})`);
      await alert(db, {
        source: 'app', kind: 'schema_drift_state', group_key: 'schema_drift:state', severity: 'warning',
        title: 'The schema drift watch could not record its result',
        message: `${code}. The check runs again when its turn lapses (${LEASE_MS / 60000} minutes); a difference it found may be alerted as new again.`,
        context: { code },
        dedup_key: `schema_drift:state:${today}`,
      });
      return false;
    };

    // the reference, once
    let ref = null;
    try { ref = await drift.read(reference); } catch (e) { out.reference = codeOf(e); }
    if (ref === null) {
      const since = before.unread[REFERENCE] ? before.unread[REFERENCE].since : today;
      Object.assign(after, { behind: before.behind, unread: { ...before.unread, [REFERENCE]: { since } }, next: before.next });
      if (await raise(db, alert, {
        kind: 'schema_drift_unread', group_key: `schema_drift:unread:${REFERENCE}`, severity: unreadSeverity(out.reference, since, today),
        title: `${REF_CAPITAL}'s schema could not be read: no tenant's schema was compared with it`,
        message: `${out.reference}. Nothing is concluded from this about any tenant. Try: node scripts/tenants.js drift`,
        context: { code: out.reference, since },
        dedup_key: `schema_drift:unread:${REFERENCE}:${today}`,
      })) out.raised += 1;
      await save(false);
      return out;
    }

    // from where the last check stopped, round the list
    const at = before.next === null ? 0 : Math.max(0, list.findIndex((t) => t.id >= before.next));
    const order = [...list.slice(at), ...list.slice(0, at)];
    const started = Date.now();
    for (const t of order) {
      const key = String(t.id);
      if (Date.now() - started > BUDGET_MS) {
        // not reached: what was known stays, and the next check starts here
        out.skipped += 1;
        if (after.next === null) after.next = t.id;
        if (before.behind[key]) after.behind[key] = before.behind[key];
        if (before.unread[key]) after.unread[key] = before.unread[key];
        continue;
      }
      let res = null;
      let code = null;
      try {
        const got = await drift.read(poolFor(t));
        const findings = drift.diff(ref.snap, got.snap, { refCustom: ref.custom, tenantCustom: got.custom });
        res = { findings, summary: drift.summary(findings) };
      } catch (e) { code = codeOf(e); }
      if (res === null) {
        out.unread += 1;
        if (before.behind[key]) after.behind[key] = before.behind[key];   // not compared: what was known stays
        const since = before.unread[key] ? before.unread[key].since : today;
        after.unread[key] = { since };
        if (await raise(db, alert, {
          kind: 'schema_drift_unread', group_key: `schema_drift:unread:${t.id}`, severity: unreadSeverity(code, since, today),
          title: `Tenant ${t.slug}'s schema could not be compared with ${REF}'s`,
          message: `${code}. Nothing is concluded from this. Try: node scripts/tenants.js drift --only ${t.slug}`,
          context: { tenant_id: t.id, code, since },
          dedup_key: `schema_drift:unread:${t.id}:${today}`,
        })) out.raised += 1;
        continue;
      }
      out.checked += 1;
      if (!(res.summary.behind > 0)) continue;                    // in step, or only ahead: no longer behind
      out.behind += 1;
      const since = before.behind[key] ? before.behind[key].since : today;
      after.behind[key] = { since };
      if (await raise(db, alert, {
        kind: 'schema_drift', group_key: `schema_drift:${t.id}`,
        severity: since === today ? 'warning' : 'error',
        title: `Tenant ${t.slug}'s schema is behind ${REF}'s (${res.summary.behind} difference${res.summary.behind === 1 ? '' : 's'})`,
        message: behindText(t.slug, res.summary, res.findings),
        context: { tenant_id: t.id, behind: res.summary.behind, ahead: res.summary.ahead, since },
        dedup_key: `schema_drift:${t.id}:${today}`,
      })) out.raised += 1;
    }
    await save(true);
    return out;
  } catch (err) {
    console.error(`[schemaDriftWatch] the check did not finish (${codeOf(err)})`);
    return { ...out, reason: 'error', code: codeOf(err) };
  }
}

module.exports = Object.freeze({ run, behindText, STATE_KEY, SWITCH_KEY, CHECK_EVERY_MS, LEASE_MS, BUDGET_MS, MAX_NAMED, PERMANENT });
