// tests/commTagsPhone.mysql.test.js
//
/**
 * Migadu-native T3 on REAL MySQL: tags on a phone conversation over the real
 * routes (routes/api.phoneComms.js, routes/api.mail.js beside it).
 *   - which: one line and one number; the same number on another line, or a
 *     mail conversation whose thread key spells the same, is another one;
 *   - who: the line is judged first; a number the line has nothing with, or
 *     only what the filters caught, is a 404 and nothing is written;
 *   - reads: the tags of the lines the CALLER reads, one statement a list;
 *   - ?tag_id= on one line and on All numbers against a plain reading of the
 *     tables, page by page, for three readers, with Texts and a search;
 *   - many people at once on one tag: one link, one event, no 500;
 *   - the plans, over 40,000 events and 20,000 links.
 *
 * Gated on YC_TEST_MYSQL_URL (tests/helpers/twinUrl.js). It DROPS and builds
 * its tables from ref/database.sql: give it a database of its own.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/t3_phone_tags_test npx jest --runInBand tests/commTagsPhone.mysql.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'comm-tags-phone-twin-secret';
process.env.EMAIL_DOMAINS = 'firm.test';

const { checkTwinUrl } = require('./helpers/twinUrl');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[commTagsPhone.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TAG_TABLES = ['comm_tags', 'comm_tag_links', 'comm_tag_events'];
const TABLES = ['users', 'mailboxes', 'channel_grants', 'mail_messages', 'mail_read_state', 'mail_sends', 'mail_image_senders', 'mail_attachment_filings', 'email_ingest_executions', 'email_ingest_sources', 'email_log',
  'phone_lines', 'phone_event_log', 'phone_read_state', 'contacts', 'contact_phones', 'contact_emails', 'log', 'cases', 'case_relate', 'tasks',
  'comms_media', 'comms_transcripts', 'app_settings', 'admin_audit_log', 'jwt_api_audit_log', ...TAG_TABLES];

maybe('tags on a phone conversation on real MySQL', () => {
  jest.setTimeout(120_000);
  const mysql = require('mysql2/promise');
  const express = require('express');
  const jwt = require('jsonwebtoken');

  let pool; let server; let base;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const SS = 1; const READER = 5; const OTHER = 6; const NOBODY = 9;     // SS an attorney: reads every line and box
  const L1 = '2485550101'; const L2 = '2485550102'; const L3 = '2485550103';
  const X = '3135550111'; const Y = '3135550112'; const Z = '3135550113'; const SPAM = '3135550114'; const CODE = '22395';
  const URGENT = 1; const BILLING = 2;

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 12 });
    // no lock is waited for longer than 10 s, so a run that would block fails
    pool.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`); c.query('SET SESSION innodb_lock_wait_timeout = 10'); });
    const { creates, alters } = schemaFor(TABLES);
    expect(creates.length).toBe(TABLES.length);
    const conn = await pool.getConnection();
    try {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
      for (const s of [...creates, ...alters]) await conn.query(s);
      for (const [id, roles] of [[SS, 'staff,attorney'], [READER, 'staff'], [OTHER, 'staff'], [NOBODY, 'staff']]) {
        await conn.query(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles)
                          VALUES (?, ?, 1, ?, 'f', 'l', ?, 'authorized', 0, ?)`, [id, `u${id}`, `User ${id}`, `U${id}`, roles]);
      }
      await conn.query("INSERT INTO phone_lines (id, phone_number, display_name, provider, active) VALUES (1, ?, 'one', 'quo', 1), (2, ?, 'two', 'quo', 1), (3, ?, 'three', 'quo', 1)", [L1, L2, L3]);
      // READER reads lines 1 and 3, OTHER line 2, and may send from line 1 without reading it
      await conn.query(`INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES
        (?, 'phone_line', 1, 1, 0, 0, 6), (?, 'phone_line', 3, 1, 0, 0, 6), (?, 'phone_line', 2, 1, 0, 0, 6), (?, 'phone_line', 1, 0, 1, 0, 6)`, [READER, READER, OTHER, OTHER]);
      await conn.query(`INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, ingest_folders) VALUES (1, 'billing@firm.test', 'firm.test', 'h', 'u', '{"INBOX":{"emit_to_rules":true}}')`);
      await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    } finally { conn.release(); }
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    for (const r of ['api.commTags', 'api.mail', 'api.phoneComms']) app.use(require(`../routes/${r}`));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
  });

  const event = (id, line, party, over = {}) => {
    const e = { direction: 'incoming', event_type: 'sms', suppressed: 0, ...over };
    const [from, to] = e.direction === 'incoming' ? [party, line] : [line, party];
    return [id, 'quo', `r${id}`, e.event_type, e.direction, from, to, party, 'x', e.suppressed, new Date(Date.UTC(2026, 9, 1) + id * 60_000)];
  };
  const record = async (rows) => { for (let i = 0; i < rows.length; i += 2000) await q('INSERT INTO phone_event_log (id, provider, provider_ref, event_type, direction, from_number, to_number, other_party, body, suppressed, processed_at) VALUES ?', [rows.slice(i, i + 2000)]); };

  beforeEach(async () => {
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    for (const t of ['phone_event_log', 'phone_read_state', 'mail_messages', 'comm_tag_links', 'comm_tag_events', 'comm_tags']) await q(`DELETE FROM ${t}`);
    await q("INSERT INTO comm_tags (id, name, colour, created_by) VALUES (?, 'Urgent', 'red', 1), (?, 'billing', 'blue', 1)", [URGENT, BILLING]);
    await record([
      event(1, L1, X), event(2, L1, X, { direction: 'outgoing' }), event(3, L2, X), event(4, L1, Y, { event_type: 'call' }), event(5, L2, Z),
      event(6, L1, SPAM, { suppressed: 1 }), event(7, L1, CODE), event(8, L3, Y), event(9, L1, L2, { direction: 'outgoing' }), event(10, L2, L1), event(11, L1, null, { event_type: 'call' }),
    ]);
  });
  afterEach(() => jest.restoreAllMocks());

  const http = async (method, url, user, body) => {
    const t = jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles: [], aud: 'staff' }, process.env.JWT_SECRET);
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const at = (line, party) => `/api/phone-lines/${line}/conversations/${party}/tags`;
  const put = (user, line, party, tag = URGENT) => http('POST', at(line, party), user, { tag_id: tag });
  const take = (user, line, party, tag = URGENT) => http('DELETE', `${at(line, party)}/${tag}`, user);
  const list = async (user, line, qs = '') => Object.fromEntries((await http('GET', `/api/phone-lines/${line}/conversations${qs}`, user)).json.conversations.map((c) => [` ${c.other_party}`, c.tags && c.tags.map((t) => t.name)]));
  const parties = async (...a) => Object.keys(await list(...a)).map((k) => k.trim());
  const within = (ps) => { let t; return Promise.race([Promise.all(ps), new Promise((_, no) => { t = setTimeout(() => no(new Error('not settled in 30 s')), 30_000); })]).finally(() => clearTimeout(t)); };
  const watch = () => { const real = pool.query.bind(pool); const seen = []; jest.spyOn(pool, 'query').mockImplementation((sql, p) => { seen.push([sql, p]); return real(sql, p); }); return { seen, real }; };

  test('one line and one number: another reader of the line sees it and takes it off; the number\'s other line, and any other number, do not have it', async () => {
    const r = await put(READER, 1, X);
    expect([r.status, r.json.changed, r.json.tags[0]]).toMatchObject([200, true, { id: URGENT, name: 'Urgent', colour: 'red', by: { id: READER, name: 'User 5', initials: 'U5' } }]);
    expect(await q('SELECT kind, conv_key, tag_id, set_by FROM comm_tag_links')).toEqual([{ kind: 'phone', conv_key: `${L1}|${X}`, tag_id: URGENT, set_by: READER }]);
    expect(await list(SS, 1)).toEqual({ [` ${L2}`]: [], [` ${CODE}`]: [], [` ${Y}`]: [], [` ${X}`]: ['Urgent'] });
    expect(await list(SS, 2)).toEqual({ [` ${L1}`]: [], [` ${Z}`]: [], [` ${X}`]: [] });
    expect((await take(OTHER, 2, X)).json.changed).toBe(false);
    expect((await take(SS, 1, X)).json).toMatchObject({ changed: true, tags: [], history: [{ action: 'removed', by: { id: SS } }, { action: 'set', by: { id: READER } }] });
    expect(await q('SELECT COUNT(*) AS n FROM comm_tag_links')).toEqual([{ n: 0 }]);
    await put(SS, 1, X);
    expect((await take(READER, 1, X)).json.history[0]).toMatchObject({ action: 'removed', tag: 'Urgent', by: { id: READER, name: 'User 5' } });
  });

  test('a tag left on a pair whose events were all caught by the filters is not shown: on the line, and in All numbers for that line', async () => {
    await put(SS, 1, X); await put(SS, 2, X); await put(SS, 2, X, BILLING);
    await q('UPDATE phone_event_log SET suppressed = 1 WHERE line_number = ? AND other_party = ?', [L2, X]);
    const open = async (line) => (await http('GET', `/api/phone-lines/${line}/conversations/${X}`, SS)).json;
    expect(await open(2)).toMatchObject({ messages: [], tags: [] });
    const all = await open('all');
    expect([all.line_ids, all.tags.map((t) => [t.name, t.line_ids])]).toEqual([[1], [['Urgent', [1]]]]);
  });

  test('a mail conversation whose thread key spells the same is another conversation, and a message with the same digits for an id', async () => {
    const key = `${L1}|${X}`;
    await q(`INSERT INTO mail_messages (id, mailbox_id, folder, uid, message_id, thread_key, from_addr, subject, date, attachments, ingested_at) VALUES
      (101, 1, 'INBOX', 101, 'm101@x.test', ?, 'a@x.test', 's', '2026-10-01 00:00:00', '[]', '2026-10-01 00:00:00'), (102, 1, 'INBOX', 102, 'm102@x.test', NULL, 'a@x.test', 's', '2026-10-01 00:00:00', '[]', '2026-10-01 00:00:00')`, [key]);
    const mail = async (qs = '') => Object.fromEntries((await http('GET', `/api/mail/messages${qs}`, SS)).json.messages.map((m) => [m.id, m.tags.map((t) => t.name)]));
    await put(SS, 1, X);
    expect(await mail()).toEqual({ 101: [], 102: [] });
    expect(await mail(`?tag_id=${URGENT}`)).toEqual({});
    await http('POST', '/api/mail/messages/101/tags', SS, { tag_id: BILLING });
    expect(await q('SELECT kind, conv_key, tag_id FROM comm_tag_links ORDER BY kind')).toEqual([{ kind: 'email', conv_key: key, tag_id: BILLING }, { kind: 'phone', conv_key: key, tag_id: URGENT }]);
    expect([(await list(SS, 1))[` ${X}`], (await list(SS, 'all'))[` ${X}`]]).toEqual([['Urgent'], ['Urgent']]);
    for (const line of [1, 'all']) {
      expect([line, await parties(SS, line, `?tag_id=${BILLING}`)]).toEqual([line, []]);
      expect((await http('GET', `/api/phone-lines/${line}/conversations/${X}`, SS)).json.tags.map((t) => t.name)).toEqual(['Urgent']);
    }
    expect((await http('GET', at(1, X), SS)).json.history).toHaveLength(1);
    expect((await take(SS, 1, X, BILLING)).json.changed).toBe(false);
    expect(await mail(`?tag_id=${BILLING}`)).toEqual({ 101: ['billing'] });
  });

  test('a line they cannot read: one 404 whatever the number; send without read 403; a number the line has nothing with, or only spam: 404; nothing is written', async () => {
    const all = async (who, line, party) => [await http('GET', at(line, party), who), await put(who, line, party), await take(who, line, party)];
    for (const [who, line, party] of [[READER, 2, X], [READER, 2, '3135559999'], [READER, 99, X], [NOBODY, 1, X]]) {
      for (const r of await all(who, line, party)) expect([who, line, party, r]).toEqual([who, line, party, { status: 404, json: { status: 'error', message: 'Phone line not found' } }]);
    }
    for (const party of [X, '3135559999']) for (const r of await all(OTHER, 1, party)) expect([party, r.status]).toEqual([party, 403]);
    for (const party of [SPAM, Z, '3135559999']) for (const r of await all(READER, 1, party)) expect([party, r]).toEqual([party, { status: 404, json: { status: 'error', message: 'Conversation not found' } }]);
    expect(await q('SELECT (SELECT COUNT(*) FROM comm_tag_links) AS links, (SELECT COUNT(*) FROM comm_tag_events) AS events')).toEqual([{ links: 0, events: 0 }]);
  });

  test('All numbers: the tags of the lines the caller reads, each once, the first to put it on; one statement for the page', async () => {
    await put(SS, 2, X); await put(SS, 2, X, BILLING); await q("UPDATE comm_tag_links SET set_at = '2026-01-01 00:00:00'");
    await put(READER, 1, X); await put(READER, 3, Y, BILLING);
    const { seen } = watch();
    const rows = (await http('GET', '/api/phone-lines/all/conversations', SS)).json.conversations;
    expect(seen.filter(([sql]) => /comm_tag/.test(sql))).toHaveLength(1);
    expect(rows.find((c) => c.other_party === X).tags).toEqual([{ id: BILLING, name: 'billing', colour: 'blue', line_ids: [2] }, { id: URGENT, name: 'Urgent', colour: 'red', line_ids: [2, 1] }]);
    expect((await http('GET', `/api/phone-lines/all/conversations/${X}`, SS)).json.tags.map((t) => [t.name, t.by.id, t.line_ids])).toEqual([['billing', SS, [2]], ['Urgent', SS, [2, 1]]]);
    expect(await list(READER, 'all')).toEqual({ [` ${Y}`]: ['billing'], [` ${CODE}`]: [], [` ${X}`]: ['Urgent'] });
    expect(await list(OTHER, 'all')).toEqual({ [` ${Z}`]: [], [` ${X}`]: ['billing', 'Urgent'] });
  });

  test('tag = X against a plain reading of the tables: three readers, one line and All numbers, texts only, a search, page by page', async () => {
    const LINES = { 1: L1, 2: L2, 3: L3 }; const READS = { [SS]: [1, 2, 3], [READER]: [1, 3], [OTHER]: [2] };
    let seed = 7; const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 12) % n; };
    const nums = Array.from({ length: 25 }, (_, i) => `73455501${String(i).padStart(2, '0')}`);
    const more = Array.from({ length: 260 }, (_, i) => event(100 + i, LINES[1 + rnd(3)], nums[rnd(25)], { event_type: rnd(3) ? 'sms' : 'call', suppressed: rnd(6) ? 0 : 1, direction: rnd(2) ? 'incoming' : 'outgoing' }));
    await record(more);
    const links = new Map();
    for (let i = 0; i < 26; i++) { const k = `${LINES[1 + rnd(3)]}|${nums[rnd(25)]}`; const t = rnd(2) ? URGENT : BILLING; links.set(`${k}/${t}`, ['phone', k, t, SS]); }
    await q('INSERT INTO comm_tag_links (kind, conv_key, tag_id, set_by) VALUES ?', [[...links.values()]]);
    const plain = (lineIds, all, { sms, like }) => {
      const lines = lineIds.map((id) => LINES[id]); const groups = new Map();
      for (const [id, , , type, dir, from, to, party, , suppressed] of more) {
        const line = dir === 'incoming' ? to : from;
        if (suppressed || !lines.includes(line) || (sms && type !== 'sms') || (like && !party.includes(like))) continue;
        const g = groups.get(party) || { last: 0, n: 0, on: false, lines: new Set() };
        g.last = Math.max(g.last, id); g.n++; g.lines.add(line); g.on = g.on || links.has(`${line}|${party}/${URGENT}`);
        groups.set(party, g);
      }
      return [...groups].filter(([, g]) => g.on).sort((a, b) => b[1].last - a[1].last).map(([party, g]) => [party, g.n, all ? [...g.lines].sort().map((l) => lines.indexOf(l)).map((i) => lineIds[i]) : undefined]);
    };
    let compared = 0;
    for (const who of [SS, READER, OTHER]) for (const line of [...READS[who], 'all']) for (const how of [{}, { sms: true }, { like: '5501' }, { like: '55010', sms: true }]) {
      const qs = `?tag_id=${URGENT}&limit=3${how.sms ? '&kind=sms' : ''}${how.like ? `&q=${how.like}` : ''}`;
      const got = []; let cursor = null;
      for (let page = 0; page < 20; page++) {
        const r = (await http('GET', `/api/phone-lines/${line}/conversations${qs}${cursor ? `&cursor=${cursor}` : ''}`, who)).json;
        got.push(...r.conversations.map((c) => [c.other_party, c.count, c.line_ids])); cursor = r.next_cursor;
        if (!cursor) break;
      }
      expect([who, line, how, got]).toEqual([who, line, how, plain(line === 'all' ? READS[who] : [line], line === 'all', how)]);
      compared += got.length;
    }
    expect(compared).toBeGreaterThan(100);
  });

  test('many people at once: one link, one event; set against remove ends as its own history says, with no 500', async () => {
    const all = await within(Array.from({ length: 20 }, (_, i) => put(i % 2 ? READER : SS, 1, X)));
    expect([all.map((r) => r.status), all.filter((r) => r.json.changed).length]).toEqual([Array(20).fill(200), 1]);
    expect(await q('SELECT (SELECT COUNT(*) FROM comm_tag_links) AS links, (SELECT COUNT(*) FROM comm_tag_events) AS events')).toEqual([{ links: 1, events: 1 }]);
    for (let round = 0; round < 5; round++) {
      const mixed = await within(Array.from({ length: 24 }, (_, i) => (i % 2 ? put : take)(SS, ...[[1, X], [2, X], [1, Y], [3, Y]][i % 4], i % 3 ? URGENT : BILLING)));
      expect(mixed.map((r) => r.status)).toEqual(Array(24).fill(200));
    }
    const last = new Map();
    for (const e of await q('SELECT tag_id, conv_key AS k, action FROM comm_tag_events ORDER BY id')) { const k = `${e.tag_id}/${e.k}`; expect([k, e.action]).not.toEqual([k, last.get(k)]); last.set(k, e.action); }
    expect((await q('SELECT tag_id, conv_key AS k FROM comm_tag_links')).map((l) => `${l.tag_id}/${l.k}`).sort()).toEqual([...last].filter(([, a]) => a === 'set').map(([k]) => k).sort());
  });

  test('the plans, over 40,000 events and 20,000 links: every tag lookup by its key; the filter costs the walk the list makes without it', async () => {
    const N = 40_000; const num = (i) => `734${String(5_000_000 + (i % 8000))}`;
    await record(Array.from({ length: N }, (_, i) => event(1000 + i, [L1, L2, L3][i % 3], num(i), { event_type: i % 4 ? 'sms' : 'call' })));
    const links = Array.from({ length: 20_000 }, (_, i) => ['phone', `${[L1, L2, L3][i % 3]}|${num(Math.floor(i / 3))}`, i % 40 ? 900 : URGENT, SS]);
    for (let i = 0; i < links.length; i += 2000) await q('INSERT INTO comm_tag_links (kind, conv_key, tag_id, set_by) VALUES ?', [links.slice(i, i + 2000)]);
    await q('ANALYZE TABLE phone_event_log, comm_tag_links, comm_tags, comm_tag_events');
    const { seen, real } = watch();
    const ms = async (fn) => { const t0 = Date.now(); const out = await fn(); return [out, Date.now() - t0]; };
    const cost = {};
    for (const line of [1, 'all']) for (const [name, qs] of [['no tag', '?limit=50'], ['a tag on many', `?limit=50&tag_id=${URGENT}`], ['a tag on nothing', `?limit=50&tag_id=${BILLING}`]]) {
      const [rows, took] = await ms(() => parties(SS, line, qs));
      cost[`${line}, ${name}`] = took;
      expect([line, name, rows.length]).toEqual([line, name, name === 'a tag on nothing' ? 0 : 50]);
    }
    seen.length = 0;
    await parties(SS, 1, `?limit=50&tag_id=${URGENT}`); await parties(SS, 'all', `?limit=50&tag_id=${URGENT}`);
    await http('GET', at(1, X), SS);
    const tagged = seen.filter(([sql]) => /comm_tag_links|comm_tag_events|LIMIT 1$/.test(sql) && /comm_tag|other_party = \?/.test(sql));
    expect(tagged).toHaveLength(7);       // each list and its page's tags; the conversation, its tags, its history
    const plan = async ([sql, p]) => (await real(`EXPLAIN ${sql}`, p))[0].filter((r) => r.table && !r.table.startsWith('<'));
    const [one, onePage, all, allPage, conversation, now, history] = await Promise.all(tagged.map(plan));
    const say = (rows) => rows.map((r) => [r.table, r.type, r.key, r.rows, r.Extra]);
    process.stdout.write(`${JSON.stringify({ one: say(one), onePage: say(onePage), all: say(all), allPage: say(allPage), conversation: say(conversation), now: say(now), history: say(history), ms: cost }, null, 1)}\n`);
    for (const rows of [one, all]) expect(rows.filter((r) => r.table === 'tl').map((r) => [r.type, r.key])).toEqual([['eq_ref', 'PRIMARY']]);
    expect(one.find((r) => r.table === 'phone_event_log').key).toBe('idx_phone_event_line');
    for (const rows of [onePage, allPage]) expect(rows.find((r) => r.table === 'tl')).toMatchObject({ type: 'range', key: 'PRIMARY' });
    expect(['idx_phone_event_other_party', 'idx_phone_event_line']).toContain(conversation[0].key);
    expect(now.find((r) => r.table === 'tl')).toMatchObject({ type: 'ref', key: 'PRIMARY' });
    expect(history.find((r) => r.table === 'e')).toMatchObject({ type: 'ref', key: 'idx_comm_tag_events_conv' });
  });
});
