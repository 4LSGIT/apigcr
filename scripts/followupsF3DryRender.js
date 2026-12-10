#!/usr/bin/env node
// scripts/followupsF3DryRender.js
//
/**
 * Follow-ups F3 — render one person's follow-ups digest as of now and write it
 * to files. SENDS NOTHING and WRITES NOTHING to the database: it reads the
 * settings, the person's users row and F4's read model, renders through the
 * same code the tick uses (followupDigestService.buildFor), and writes
 * (it MINTS NO BUTTON: with followup_digest_buttons on, each item's Done /
 * Snooze / Not needed links carry ctaLinks' '<token>' placeholder on the real
 * host — the layout and URL shape the mail would have, no cta_links row)
 *   <out>.html   the mail's HTML part
 *   <out>.txt    the subject line, then the plain-text part
 *   <out>.json   what the ledger's `shown` would record (item ids per group)
 *
 *   node scripts/followupsF3DryRender.js --user 6 [--at 2026-12-10T23:00:00Z] [--since 2026-12-09T23:00:00Z] [--out local/digest-6]
 *
 * Works before the F3 migration has run: without the followup_digests table
 * "new since your last digest" is the first-digest default (opened in the last
 * 24 h), or --since. It ignores the person's own switch, days and time and the
 * global switch — it shows what they WOULD get. Default out:
 * local/<YYYY-MM-DD>_followup_digest_user<id> (local/ is gitignored: the
 * render holds client content — never commit it).
 * FOLLOWUPS_TEST_DB_URL (a *_test database) points it at a scratch MySQL.
 */
'use strict';

const path = require('path');
const fs = require('fs');

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!['--user', '--at', '--since', '--out'].includes(a)) throw new Error(`unknown argument ${a} — use --user <id> [--at ISO] [--since ISO] [--out path]`);
    if (argv[i + 1] == null) throw new Error(`${a} needs a value`);
    o[a.slice(2)] = argv[++i];
  }
  if (!/^\d{1,3}$/.test(String(o.user || ''))) throw new Error('--user <users.user> is required');
  for (const k of ['at', 'since']) {
    if (o[k] != null && Number.isNaN(Date.parse(o[k]))) throw new Error(`--${k} is not a date-time`);
  }
  return o;
}

/** The render, given a pool. Returns { user, built, files }. */
async function dryRender(pool, opts, { log = console.log, writeFile = fs.writeFileSync } = {}) {
  const digest = require('../services/followupDigestService');
  const now = opts.at ? new Date(opts.at) : new Date();
  const [[user]] = await pool.query('SELECT user, user_fname, user_name, email FROM users WHERE user = ?', [Number(opts.user)]);
  if (!user) throw new Error(`no users row ${opts.user}`);
  const cfg = await digest.readConfig(pool);
  if (cfg.problems.length) log(`  ! settings the live tick would stop on: ${cfg.problems.join('; ')}`);
  const [[t]] = await pool.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_digests'");
  // F3b: never mints — the buttons carry ctaLinks' placeholder token (the real host and URL shape).
  const deps = { buttons: cfg.buttons ? (g) => digest.placeholderButtons(g) : null };
  if (opts.since) deps.since = new Date(opts.since);
  else if (!Number(t.n)) deps.since = null;   // no ledger yet: the first-digest default
  const built = await digest.buildFor(pool, user, now, cfg, deps);
  const shown = digest.shownOf(built.group);
  const out = opts.out || path.join(__dirname, '..', 'local', `${now.toISOString().slice(0, 10)}_followup_digest_user${user.user}`);
  const files = [];
  if (writeFile === fs.writeFileSync) fs.mkdirSync(path.dirname(out), { recursive: true });
  if (built.mail) {
    writeFile(`${out}.html`, built.mail.html); files.push(`${out}.html`);
    writeFile(`${out}.txt`, `Subject: ${built.mail.subject}\n\n${built.mail.text}`); files.push(`${out}.txt`);
  }
  writeFile(`${out}.json`, JSON.stringify({ user: user.user, as_of: now.toISOString(), since: built.since.toISOString(), shown }, null, 2));
  files.push(`${out}.json`);
  const g = built.group;
  log(`  user ${user.user}: due soon ${g.due_soon.length}, new ${g.new.length}, still open ${g.open.length}, unknown callers without a message ${g.unknown.count}; new since ${built.since.toISOString()}`);
  log(built.mail
    ? `\nGO — rendered (nothing sent, nothing written to the database): ${files.join(', ')}`
    : `\nGO — nothing to show for user ${user.user}: the tick would send nothing and record 'empty'. Wrote ${files.join(', ')}`);
  return { user, built, files };
}

module.exports = { dryRender, args };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  (async () => {
    let pool;
    try {
      const opts = args(process.argv.slice(2));
      const testUrl = process.env.FOLLOWUPS_TEST_DB_URL;
      let conn;
      if (testUrl) {
        if (!/_test$/.test(new URL(testUrl).pathname)) throw new Error('FOLLOWUPS_TEST_DB_URL must name a *_test database');
        conn = { uri: testUrl, timezone: 'Z' };
      } else {
        const proxy = await ensureSqlProxy();
        if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
        for (const k of ['host', 'user', 'password', 'database']) if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
        conn = { host: process.env.host, user: process.env.user, password: process.env.password,
          database: process.env.database, timezone: 'Z', connectTimeout: 15_000 };
      }
      pool = mysql.createPool({ ...conn, connectionLimit: 2 }).promise();
      require('../lib/firmConfig')._test({ db: pool, resetCache: true });
      await dryRender(pool, opts);
      process.exitCode = 0;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped; nothing was sent or written.`);
      process.exitCode = 1;
    } finally {
      if (pool) await pool.end().catch(() => {});
      process.exit();
    }
  })();
}
