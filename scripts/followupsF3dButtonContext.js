#!/usr/bin/env node
// scripts/followupsF3dButtonContext.js
//
/**
 * Follow-ups F3d — a one-off backfill: the digest buttons minted before F3c carry no
 * item text on their pages (cta_links.context_html NULL). This fills it, for the links
 * still live, with what F3c mints today: services/followupDigestService.buttonContext of
 * the item as the read model shows it NOW (followupListService.rowById — the row the
 * digest itself builds from; the escaping is the service's, not re-implemented here).
 *
 *   node scripts/followupsF3dButtonContext.js            # CHECK — read-only (default)
 *   node scripts/followupsF3dButtonContext.js --apply    # fill context_html
 *
 * Which links: every link id recorded in `shown.buttons` of a followup_digests row in
 * state 'sent', and only when the link is still active, unexpired, unused, su-minted,
 * named buttonName(item, digest) for that digest and item, and has no context_html.
 * Its item must still be open or snoozed (a closed, merged or missing item is skipped
 * and counted — its button can only answer "Nothing changed" now), and not personal
 * (buttonContext gives nothing for one — skipped and counted).
 *
 * The write: UPDATE cta_links SET context_html = ? WHERE id = ? AND the same live,
 * unused, NULL-context conditions — one column, nothing else; a link that changed
 * between the read and the write is left alone and counted. Re-runnable: a filled link
 * is "already filled" next time. The click binding (lib/internal_functions/
 * followupDigest.js) never reads context_html, so a filled link acts exactly as before;
 * the /c/ pages show it on the landing and confirm pages only (a spent or expired
 * link's page shows the prompt alone). The result page of these older links keeps
 * showing the action's sentence only: their options (result_template) are not touched.
 *
 * A recorded link the digest could not have recorded — another name, or no such cta_links row — is a
 * NO-GO naming it, nothing written (Fred rules on it). A failure during --apply says how many links the
 * run had already written; a written link that does not read back as written is a NO-GO naming it.
 *
 * One connection; innodb_lock_wait_timeout and lock_wait_timeout 5 on it. Ends on ONE
 * GO / NO-GO line.
 *
 * Test override: FOLLOWUPS_F3D_TEST_DB_URL (a local *_test database on a port other
 * than 3306 — 3306 is production on a dev machine).
 */
'use strict';

const path = require('path');

const CMD = 'node scripts/followupsF3dButtonContext.js';
const LIVE = "status = 'active' AND uses_count = 0 AND expires_at > UTC_TIMESTAMP() AND mint_source = 'su' AND context_html IS NULL";

function assertTestUrl(testUrl) {
  let u;
  try { u = new URL(testUrl); } catch (_) { u = null; }
  if (!u || !/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
    throw new Error('FOLLOWUPS_F3D_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
  }
  return u;
}

const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

/**
 * The plan: one entry per recorded link — { digest_id, item_id, link_id, outcome, html? }.
 * outcome: fill | filled (already has context) | not_live (used, expired, inactive, not su) |
 * wrong_name | missing_link | closed (item not open / snoozed) | gone (no item) | personal.
 */
async function plan(conn, { now = new Date() } = {}) {
  const digest = require('../services/followupDigestService');   // lazy require (convention)
  const list = require('../services/followupListService');       // lazy require (convention)
  const [digests] = await conn.query("SELECT id, shown FROM followup_digests WHERE state = 'sent' ORDER BY id");
  const out = [];
  for (const d of digests) {
    let shown = d.shown;
    if (typeof shown === 'string') { try { shown = JSON.parse(shown); } catch { shown = null; } }
    const buttons = shown && typeof shown.buttons === 'object' && shown.buttons ? shown.buttons : {};
    for (const [k, v] of Object.entries(buttons)) {
      const itemId = posInt(k), linkId = posInt(v);
      if (!itemId || !linkId) { out.push({ digest_id: Number(d.id), item_id: itemId, link_id: linkId, outcome: 'missing_link' }); continue; }
      const e = { digest_id: Number(d.id), item_id: itemId, link_id: linkId };
      const [[l]] = await conn.query(
        `SELECT id, name, context_html, (${LIVE.replace(' AND context_html IS NULL', '')}) AS live FROM cta_links WHERE id = ?`, [linkId]);
      if (!l) { out.push({ ...e, outcome: 'missing_link' }); continue; }
      if (l.name !== digest.buttonName(itemId, d.id)) { out.push({ ...e, outcome: 'wrong_name' }); continue; }
      if (l.context_html != null) { out.push({ ...e, outcome: 'filled' }); continue; }
      if (!Number(l.live)) { out.push({ ...e, outcome: 'not_live' }); continue; }
      const row = await list.rowById(conn, itemId, { now });
      if (!row) { out.push({ ...e, outcome: 'gone' }); continue; }
      if (!['open', 'snoozed'].includes(row.state)) { out.push({ ...e, outcome: 'closed' }); continue; }
      const html = digest.buttonContext(row);
      if (!html) { out.push({ ...e, outcome: 'personal' }); continue; }
      out.push({ ...e, outcome: 'fill', html });
    }
  }
  return out;
}

const tally = (entries) => entries.reduce((m, e) => ({ ...m, [e.outcome]: (m[e.outcome] || 0) + 1 }), {});
const fmt = (t) => Object.entries(t).sort().map(([k, n]) => `${k} ${n}`).join(', ') || 'no recorded links';

const ids = (es) => es.map((e) => (e.link_id == null ? `item ${e.item_id}` : e.link_id)).join(', ');

async function run(conn, { apply = false, log = console.log, now = new Date() } = {}) {
  await conn.query('SET SESSION innodb_lock_wait_timeout = 5');
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const entries = await plan(conn, { now });
  const todo = entries.filter((e) => e.outcome === 'fill');
  log(`recorded links: ${entries.length} — ${fmt(tally(entries))}`);
  // A recorded link the tick could not have recorded (another name, or no such row) is an anomaly, not a skip: stop, write nothing.
  const odd = entries.filter((e) => e.outcome === 'wrong_name' || e.outcome === 'missing_link');
  if (odd.length) {
    const wn = odd.filter((e) => e.outcome === 'wrong_name'), ml = odd.filter((e) => e.outcome === 'missing_link');
    log(`\nNO-GO — ${odd.length} recorded link(s) the digest could not have recorded${wn.length ? `; wrong name: ${ids(wn)}` : ''}${ml.length ? `; missing: ${ids(ml)}` : ''}. Nothing written. Fred rules on these before any --apply.`);
    return { ok: false, filled: 0, entries };
  }
  if (!todo.length) {
    log('\nGO — nothing to fill.');
    return { ok: true, filled: 0, entries };
  }
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. --apply fills context_html on ${todo.length} link(s). Next: ${CMD} --apply`);
    return { ok: true, filled: 0, entries };
  }
  const written = [];
  let raced = 0;
  try {
    for (const e of todo) {
      const [r] = await conn.query(`UPDATE cta_links SET context_html = ? WHERE id = ? AND ${LIVE}`, [e.html, e.link_id]);
      if (r.affectedRows === 1) written.push(e); else raced++;
    }
  } catch (err) {
    log(`\n${err.message}\n\nNO-GO — stopped after this run wrote ${written.length} link(s)${written.length ? ` (${ids(written)})` : ''}. Rerun to resume: a filled link is left alone.`);
    return { ok: false, filled: written.length, raced, entries };
  }
  // The end state, re-read: every link this run wrote holds exactly what was planned (a refused one is not ours to judge).
  if (written.length) {
    const [rows] = await conn.query('SELECT id, context_html FROM cta_links WHERE id IN (?)', [written.map((e) => e.link_id)]);
    const got = new Map(rows.map((r) => [Number(r.id), r.context_html]));
    const wrong = written.filter((e) => got.get(e.link_id) !== e.html);
    if (wrong.length) {
      log(`\nNO-GO — this run wrote ${written.length} link(s), but link(s) ${ids(wrong)} do not hold what was written: they need a look. A rerun will not fix them — it counts them as filled.`);
      return { ok: false, filled: written.length, raced, mismatched: wrong.map((e) => e.link_id), entries };
    }
  }
  const filled = written.length;
  log(`\nGO — filled ${filled} link(s)${raced ? `; ${raced} changed since the read and were left alone (rerun to re-plan)` : ''}; nothing else written.`);
  return { ok: true, filled, raced, entries };
}

module.exports = { run, plan, assertTestUrl, LIVE };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  (async () => {
    let conn;
    try {
      const unknown = process.argv.slice(2).filter((a) => a !== '--apply');
      if (unknown.length) throw new Error(`unknown argument ${unknown.join(' ')} — the only stage is --apply`);
      const apply = process.argv.includes('--apply');
      const testUrl = process.env.FOLLOWUPS_F3D_TEST_DB_URL;
      if (testUrl) {
        assertTestUrl(testUrl);
        conn = mysql.createConnection({ uri: testUrl, timezone: 'Z' }).promise();
      } else {
        const proxy = await ensureSqlProxy();
        if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
        for (const k of ['host', 'user', 'password', 'database']) {
          if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
        }
        conn = mysql.createConnection({
          host: process.env.host, user: process.env.user, password: process.env.password,
          database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
        }).promise();
      }
      const r = await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped. Rerun to resume: a filled link is left alone.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      process.exit();
    }
  })();
}
