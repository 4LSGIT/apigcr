// tests/mailProviderWatch.test.js
//
/**
 * The mail provider's watch, without a database: what counts as wrong
 * (services/mailProviderWatchService.js conditionsOf, unlisted, groupKey), what run() asks
 * the provider and when, and how the error sweep reports it (lib/alerting.js).
 * Its SQL is proven in tests/mailProviderWatch.mysql.test.js, which CI skips.
 *
 * REAL: the service, the panel's line-up, the driver over a stubbed fetch, the
 * sweep. STUBBED: global.fetch (the scrubbed capture described in
 * tests/mailProvider.lists.test.js; the DNS answers of
 * tests/helpers/mailProviderDiagnostics.js, whose failing ones are INVENTED) and
 * the database (one answer per statement; an alert row is an object in `alerts`).
 * Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

const { run, conditionsOf, unlisted, groupKey } = require('../services/mailProviderWatchService');
const alerting = require('../lib/alerting');
const { ok: DNS_OK, INVENTED } = require('./helpers/mailProviderDiagnostics');
const CAPTURE = { ...require('./fixtures/mailProviderPanel.capture.json'), ...DNS_OK };

const NOW = Date.parse('2026-11-13T00:00:00Z');   // the capture's forwards were asked on 2026-11-12 or before
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

describe('conditionsOf: what is wrong in one domain', () => {
  const box = (over = {}) => ({ address: 'box1@firm1.test', active: true, mayReadImap: true, forwards: [], yc: { id: 1, reads: true, own_login: true }, ...over });
  const seen = (over = {}) => ({ domain: 'firm1.test', checks: { ok: true, failing: [] }, mailboxes: [box()], absent: [], ...over });
  const at = (over, opts) => conditionsOf(seen(over), { now: NOW, provider: 'MailHost', ...opts });
  const short = (over, opts) => at(over, opts).conditions.map((c) => [c.key, c.kind, c.severity]);
  const fwd = (over) => ({ mailboxes: [box({ forwards: [{ address: 'person1@elsewhere.test', state: 'waiting', askedAt: null, ...over }] })] });

  test('nothing wrong, nothing said', () => expect(at()).toEqual({ conditions: [], undated: [], unconfirmed: [] }));

  test('DNS: one per domain, naming each failing check and what it said', () => {
    const { conditions: [c, ...more] } = at({ checks: { ok: false, failing: [{ check: 'spf', value: 'x' }, { check: 'dkim', value: 'y' }] } });
    expect(more).toEqual([]);
    expect(c).toMatchObject({ key: 'mailprov:dns:firm1.test', kind: 'dns_failing', severity: 'warning', domain: 'firm1.test', title: 'firm1.test: DNS checks failing at MailHost (spf, dkim)' });
    expect(c.message).toContain('spf = x; dkim = y');
    expect(c.message).toContain('Admin → Channels → At the mail provider');
  });

  test('a forward: blocked at once; waiting only after more than 3 days; confirmed and switched off never', () => {
    const key = 'mailprov:fwd:box1@firm1.test:person1@elsewhere.test';
    expect(short(fwd({ state: 'blocked' }))).toEqual([[key, 'forward_blocked', 'error']]);
    expect(short(fwd({ askedAt: iso(NOW - 3 * DAY - 1) }))).toEqual([[key, 'forward_waiting', 'warning']]);
    expect(short(fwd({ askedAt: iso(NOW - 3 * DAY) }))).toEqual([]);
    for (const state of ['confirmed', 'off']) expect(short(fwd({ state, askedAt: iso(NOW - 90 * DAY) }))).toEqual([]);
  });

  test('a waiting forward with no date counts from when it was first seen, and asks to be remembered', () => {
    const key = 'mailprov:fwd:box1@firm1.test:person1@elsewhere.test';
    for (const askedAt of [null, 'soon']) expect(at(fwd({ askedAt }))).toEqual({ conditions: [], undated: [key], unconfirmed: [key] });
    expect(short(fwd(), { waiting: { [key]: { since: iso(NOW - 3 * DAY) } } })).toEqual([]);
    expect(short(fwd(), { waiting: { [key]: { since: iso(NOW - 4 * DAY) } } })).toEqual([[key, 'forward_waiting', 'warning']]);
    // A date the provider gives outranks what was remembered, and is not remembered.
    expect(at(fwd({ askedAt: iso(NOW - DAY) }), { waiting: { [key]: { since: iso(NOW - 4 * DAY) } } })).toEqual({ conditions: [], undated: [], unconfirmed: [key] });
    for (const state of ['blocked', 'confirmed', 'off']) expect(at(fwd({ state })).unconfirmed).toEqual([]);
  });

  test('a mailbox read here: not there, not active, not readable over IMAP', () => {
    const say = (over) => at(over).conditions.map((c) => [c.key, c.severity, /, but (.*?)\. /.exec(c.message)[1], c.ref]);
    expect(say({ absent: [{ id: 7, address: 'gone@firm1.test' }] })).toEqual([['mailprov:read:7', 'error', 'MailHost does not have it as a mailbox', { table: 'mailboxes', id: 7 }]]);
    expect(say({ mailboxes: [box({ active: false, mayReadImap: false })] })).toEqual([['mailprov:read:1', 'error', 'MailHost lists it as not active', { table: 'mailboxes', id: 1 }]]);
    expect(say({ mailboxes: [box({ mayReadImap: false })] })).toEqual([['mailprov:read:1', 'error', 'MailHost does not let it be read over IMAP', { table: 'mailboxes', id: 1 }]]);
    // One that is not ours, not read here, a send-as address, a box read at another host.
    for (const yc of [null, { id: 1, reads: false, own_login: true }, { id: 1, reads: true, own_login: null }]) expect(short({ mailboxes: [box({ active: false, yc })] })).toEqual([]);
  });

  test('a mailbox read here that the provider says takes no mail; one it said nothing about is not judged', () => {
    const [c, ...more] = at({ mailboxes: [box({ mayReceive: false })] }).conditions;
    expect(more).toEqual([]);
    expect(c).toEqual({
      key: 'mailprov:recv:1', kind: 'not_receiving', severity: 'error', domain: 'firm1.test', title: 'box1@firm1.test: MailHost takes no mail for this mailbox',
      message: 'YisraCase is set to read box1@firm1.test (mailbox #1), but MailHost is set to take no mail for it, so new mail to it does not arrive. In Admin → Channels → At the mail provider press Show on firm1.test, then "Receive mail again" on the mailbox\'s row. If it is not meant to receive, retire it or switch off reading for it there.',
      context: { domain: 'firm1.test', mailbox_id: 1, address: 'box1@firm1.test' }, ref: { table: 'mailboxes', id: 1 },
    });
    for (const mayReceive of [true, null, undefined]) expect([mayReceive, short({ mailboxes: [box({ mayReceive })] })]).toEqual([mayReceive, []]);
    for (const yc of [null, { id: 1, reads: false, own_login: true }, { id: 1, reads: true, own_login: null }]) expect(short({ mailboxes: [box({ mayReceive: false, yc })] })).toEqual([]);
  });

  test('more than 10 failing checks: 10 and how many more; every name is kept', () => {
    const failing = Array.from({ length: 12 }, (_, i) => ({ check: `c${i}`, value: `v${i}` }));
    const [c] = at({ checks: { ok: false, failing } }).conditions;
    expect(c.title).toBe('firm1.test: DNS checks failing at MailHost (c0, c1, c2, c3, c4, c5, c6, c7, c8, c9 and 2 more)');
    expect(c.message).toMatch(/c9 = v9 and 2 more$/);
    expect(c.context.failing).toHaveLength(10);
    expect(c.context.names).toHaveLength(12);
    const many = Array.from({ length: 51 }, (_, i) => ({ check: `c${i}`, value: 'x' }));
    expect(at({ checks: { ok: false, failing: many } }).conditions[0].context.names).toHaveLength(50);
  });
});

test('unlisted: read here and in no list, or there only as an alias', () => {
  const missing = { id: 7, address: 'gone@firm1.test', alias: false, active: true, reads: true };
  const alias = (yc) => ({ address: 'a@firm1.test', yc });
  const mine = { id: 8, alias_of: null, own_login: false, reads: true };
  const of = (over) => unlisted({ mailboxes: [], aliases: [], missing: [], ...over });
  expect(of({ missing: [missing], aliases: [alias(mine)] })).toEqual([{ id: 7, address: 'gone@firm1.test' }, { id: 8, address: 'a@firm1.test' }]);
  expect(of({ missing: [{ ...missing, reads: false }, { ...missing, alias: true }], aliases: [alias(null), alias({ ...mine, reads: false }), alias({ ...mine, own_login: null })] })).toEqual([]);
  expect(of({ mailboxes: [{ address: 'a@firm1.test' }], aliases: [alias(mine)] })).toEqual([]);
});

test('a group key fits its column, and a long one is still its own', () => {
  expect(groupKey('fwd', 'a@b.test:c@d.test')).toBe('mailprov:fwd:a@b.test:c@d.test');
  const long = (tail) => groupKey('fwd', `${'a'.repeat(250)}@firm1.test:${tail}`);
  expect(long('x')).toHaveLength(200);
  expect(long('x')).not.toBe(long('y'));
  expect(long('x')).toBe(long('x'));
  expect(groupKey('dns', 'd'.repeat(187))).toBe(`mailprov:dns:${'d'.repeat(187)}`);
});

// ── run() and the sweep, over a stubbed database and the real driver ────────
const STATE = 'mail_provider_watch_state';
let settings; let allowed; let rows; let alerts; let answers; let asked; let sql;
const db = {
  query: async (text, params = []) => {
    const s = String(text).replace(/\s+/g, ' ').trim();
    sql.push(s);
    const byKey = /FROM app_settings WHERE `key` = (?:'(\w+)'|\?)/.exec(s);
    if (byKey) { const v = settings[byKey[1] || params[0]]; return [v === undefined ? [] : [{ value: v }]]; }
    if (/FROM credentials WHERE id/.test(s)) return [[{ id: 7, type: 'basic', name: 'mail host', config: JSON.stringify({ username: 'u', password: 'k' }), allowed_urls: JSON.stringify(allowed) }]];
    if (/FROM mailboxes WHERE id IN/.test(s)) return [rows.filter((r) => params[0].includes(r.id))];
    if (/FROM mailboxes WHERE/.test(s)) return [rows.filter((r) => r.address.endsWith(`@${params[0]}`))];
    if (/^INSERT IGNORE INTO app_settings .*mail_provider_watch_state/.test(s)) { if (settings[STATE] === undefined) settings[STATE] = '{}'; return [{ affectedRows: 1 }]; }
    if (/^UPDATE app_settings .*mail_provider_watch_state/.test(s)) {
      const state = JSON.parse(settings[STATE]);
      const waiting = /'\$\.waiting'/.test(s);
      if (waiting ? state.at !== params[2] : (state.at || '') > params[1] && state.at <= params[2]) return [{ affectedRows: 0 }];
      settings[STATE] = JSON.stringify(waiting ? { ...state, waiting: JSON.parse(params[0]), unread: JSON.parse(params[1]) } : { ...state, at: params[0] });
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO app_settings/.test(s)) { settings[params[0]] = params[1]; return [{ affectedRows: 1 }]; }
    if (/^SELECT id, kind, group_key, severity, context, ref_id FROM system_alerts WHERE source = \?/.test(s)) return [alerts.filter((a) => !a.closed && a.source === params[0]).map((a) => ({ ...a }))];
    if (/^INSERT (IGNORE )?INTO system_alerts/.test(s)) { alerts.push({ id: alerts.length + 1, source: params[0], kind: params[1], group_key: params[2], severity: params[3], title: params[4], message: params[5], context: params[6], ref_id: params[8], digested: true, closed: false }); return [{ affectedRows: 1, insertId: alerts.length }]; }
    if (/^UPDATE system_alerts SET digested_at/.test(s)) { Object.assign(alerts[params[6] - 1], { severity: params[1], kind: params[2], title: params[3], message: params[4], context: params[5], ...(params[0] ? { digested: false } : {}) }); return [{ affectedRows: 1 }]; }
    if (/^UPDATE system_alerts SET resolved_at = NOW\(\) WHERE id = \?/.test(s)) { alerts[params[0] - 1].closed = true; return [{ affectedRows: 1 }]; }
    if (/COALESCE\(MAX\(id\), 0\) AS m/.test(s)) return [[{ m: 0 }]];
    if (/^(INSERT|UPDATE)/.test(s)) return [{ affectedRows: 1 }];
    return [[]];
  },
};
const realQuery = db.query;
const openKeys = () => alerts.filter((a) => !a.closed && a.source === 'mail_provider').map((a) => a.group_key).sort();
const refuse = (status, re) => { for (const k of Object.keys(answers)) if (re.test(k)) answers[k] = { status, body: { error: 'no' } }; };
const realFetch = global.fetch;

beforeEach(() => {
  settings = { mail_provider_credential_id: '7', error_sweep_state: '{"wf_step_id":5}' };
  allowed = ['https://api.migadu.com/*']; rows = []; alerts = []; asked = []; sql = []; answers = { ...CAPTURE };
  global.fetch = jest.fn(async (url, o) => {
    asked.push(`${o.method} ${url.split('/v1/')[1]}`);
    const a = answers[url.split('/v1/')[1]] || (/\/mailboxes\/./.test(url) ? { status: 404, body: {} } : null);
    if (!a) throw new Error('no answer');
    return { ok: a.status < 300, status: a.status, text: async () => JSON.stringify(a.body) };
  });
  for (const k of ['log', 'warn', 'error']) jest.spyOn(console, k).mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); global.fetch = realFetch; });

describe('run()', () => {
  test('no credential chosen: one read of the setting and nothing else', async () => {
    for (const v of [undefined, '', '  ']) {
      settings.mail_provider_credential_id = v; sql = [];
      expect(await run(db, { now: NOW })).toEqual({ ran: false, reason: 'no_credential', found: 0, opened: 0, closed: 0, raised: 0, unread: [] });
      expect(sql).toHaveLength(1);
    }
    expect(asked).toEqual([]);
  });

  test('switched off by exactly 0; anything else is on', async () => {
    for (const v of ['0', ' 0 ']) {
      settings.mail_provider_watch = v;
      expect(await run(db, { now: NOW })).toMatchObject({ ran: false, reason: 'switched_off' });
    }
    expect(asked).toEqual([]);
    expect(settings[STATE]).toBeUndefined();
    for (const v of ['1', '', null, 'off']) {
      settings.mail_provider_watch = v; delete settings[STATE];
      expect((await run(db, { now: NOW })).ran).toBe(true);
    }
  });

  test('a whole look: the domains, then for each its checks and its two lists; only GETs', async () => {
    expect(await run(db, { now: NOW })).toMatchObject({ ran: true, unread: [] });
    const domains = CAPTURE.domains.body.domains.map((d) => d.name);
    expect(asked).toEqual(['GET domains', ...domains.flatMap((d) => ['diagnostics', 'mailboxes', 'aliases'].map((x) => `GET domains/${d}/${x}`))]);
  });

  test('one domain unread: nothing of its own opens or closes; the rest is judged', async () => {
    for (const n of [1, 2]) answers[`domains/firm${n}.test/diagnostics`] = INVENTED.failing;
    await run(db, { now: NOW });
    expect(openKeys()).toEqual(['mailprov:dns:firm1.test', 'mailprov:dns:firm2.test']);
    for (const [n, what] of ['diagnostics', 'mailboxes', 'aliases'].entries()) {
      answers = { ...CAPTURE };
      refuse(503, new RegExp(`firm1.test/${what}`));
      expect(await run(db, { now: NOW + (n + 1) * DAY / 4 })).toMatchObject({ ran: true, unread: ['firm1.test'] });
      expect(openKeys()).toEqual(['mailprov:dns:firm1.test']);
    }
    answers = { ...CAPTURE };
    await run(db, { now: NOW + 2 * DAY });
    expect(openKeys()).toEqual([]);
  });

  // One mailbox read here that the provider does not have, and a DNS check that fails.
  const goneBox = (n) => ({ id: n, address: `gone@firm${n}.test`, alias_of: null, imap_host: 'imap.migadu.com', imap_user: 'x', active: 1, ingest_enabled: 1 });
  const lists = (over) => ({ status: 200, body: { mailboxes: CAPTURE['domains/firm1.test/mailboxes'].body.mailboxes.map((m, i) => (i ? m : { ...m, ...over })) } });
  async function broken1() {
    rows = [goneBox(1)];
    answers['domains/firm1.test/diagnostics'] = INVENTED.failing;
    await run(db, { now: NOW });
    expect(openKeys()).toEqual(['mailprov:dns:firm1.test', 'mailprov:read:1']);
    rows = []; answers = { ...CAPTURE };   // both put right, if only it could be read
  }

  test('a mailbox that does not receive: one error, not raised or mailed again; closed when it is seen to receive, or is not read here', async () => {
    rows = [{ ...goneBox(1), address: 'box3@firm1.test' }];
    let n = 0;
    const look = (may_receive) => {
      const { body } = CAPTURE['domains/firm1.test/mailboxes'];
      answers['domains/firm1.test/mailboxes'] = { status: 200, body: { mailboxes: body.mailboxes.map((m) => (`${m.local_part || m.address}`.split('@')[0] === 'box3' ? { ...m, may_receive } : m)) } };
      return run(db, { now: NOW + (n++) * DAY / 4 });
    };
    expect(await look(undefined)).toMatchObject({ opened: 0, unread: [] });
    expect(await look(false)).toMatchObject({ opened: 1 });
    expect(alerts[0]).toMatchObject({ kind: 'not_receiving', group_key: 'mailprov:recv:1', severity: 'error', ref_id: 1 });
    expect(await look(false)).toMatchObject({ opened: 0, raised: 0, closed: 0 });
    expect(alerts[0].digested).toBe(true);
    expect(await look(undefined)).toMatchObject({ closed: 0, unread: [] });      // not said: neither wrong nor fixed
    expect(openKeys()).toEqual(['mailprov:recv:1']);
    expect(await look(true)).toMatchObject({ closed: 1 });
    expect(await look(false)).toMatchObject({ opened: 1 });
    rows = [{ ...rows[0], active: 0 }];                                          // retired: not receiving is what was wanted
    expect(await look(false)).toMatchObject({ opened: 0, closed: 1 });
  });

  test('an answer with something left out opens and closes nothing for its domain', async () => {
    await broken1();
    rows = [goneBox(1)];
    let at = NOW;
    const said = [
      ...[{ address: undefined, local_part: undefined }, { forwardings: undefined }, { forwardings: {} }, { is_active: undefined }, { may_access_imap: undefined }].map((over) => ['mailboxes', lists(over)]),
      ['mailboxes', { status: 200, body: { mailboxes: [null] } }],
      ...[INVENTED.noChecks, INVENTED.emptyChecks, INVENTED.notAnObject].map((a) => ['diagnostics', a]),
    ];
    for (const [what, answer] of said) {
      answers = { ...CAPTURE, [`domains/firm1.test/${what}`]: answer }; at += DAY / 4;
      settings[STATE] = '{}';   // four in a row would open the domain_unread warning
      expect(await run(db, { now: at })).toMatchObject({ ran: true, opened: 0, closed: 0, raised: 0, unread: ['firm1.test'] });
    }
    alerts = [];
    answers = { ...CAPTURE, 'domains/firm1.test/mailboxes': lists({ is_active: undefined }) };
    rows = [{ ...goneBox(1), address: 'box3@firm1.test' }];
    expect(await run(db, { now: at + DAY / 4 })).toMatchObject({ opened: 0, unread: ['firm1.test'] });
  });

  test('an empty list of domains is no answer; a domain that left it closes nothing', async () => {
    await broken1();
    rows = [goneBox(1)];
    for (const [n, body] of [{ domains: [] }, { domains: [{}, null] }, { domains: {} }].entries()) {
      answers.domains = { status: 200, body };
      expect(await run(db, { now: NOW + (n + 1) * DAY / 4 })).toMatchObject({ ran: true, reason: 'unreadable', closed: 0 });
    }
    answers.domains = { status: 200, body: { domains: CAPTURE.domains.body.domains.slice(1) } };
    expect(await run(db, { now: NOW + DAY })).toMatchObject({ closed: 0, unread: [] });
    // Its mailbox is no longer read here: that YisraCase knows without the provider.
    rows = [{ ...goneBox(1), ingest_enabled: 0 }];
    expect(await run(db, { now: NOW + 2 * DAY })).toMatchObject({ closed: 1 });
    expect(openKeys()).toEqual(['mailprov:dns:firm1.test']);
  });

  test('not listed is asked again: gone → the alert; there after all, or no answer → the domain is unread', async () => {
    rows = [goneBox(1), { ...goneBox(9), address: 'box6@firm1.test' }];   // box6 is an alias there
    const [GONE, ALIAS] = ['gone', 'box6'].map((n) => `domains/firm1.test/mailboxes/${n}`);
    answers['domains/firm1.test/diagnostics'] = INVENTED.failing;
    answers[ALIAS] = { status: 404, body: {} };
    for (const [n, a] of [{ status: 200, body: { address: 'gone@firm1.test' } }, { status: 500, body: {} }, { status: 403, body: {} }].entries()) {
      answers[GONE] = a;
      expect(await run(db, { now: NOW + n * DAY / 4 })).toMatchObject({ opened: 0, unread: ['firm1.test'] });
    }
    answers[GONE] = { status: 404, body: {} }; asked = [];
    expect(await run(db, { now: NOW + DAY })).toMatchObject({ opened: 3, unread: [] });
    expect(openKeys()).toEqual(['mailprov:dns:firm1.test', 'mailprov:read:1', 'mailprov:read:9']);
    expect(asked.filter((a) => /mailboxes\/./.test(a))).toEqual([`GET ${GONE}`, `GET ${ALIAS}`]);
  });

  test('the credential refused at the list, or a 401 anywhere: one alert, nothing else moves; a 403 on one domain is that domain unread', async () => {
    await broken1();
    const before = openKeys();
    const steps = [
      [503, /^domains$/, 'unreadable'], [401, /^domains$/, 'not_authorized'], [403, /^domains$/, 'not_authorized'], [401, /firm3.test\/mailboxes/, 'not_authorized'],
    ];
    let at = NOW;
    for (const [status, re, reason] of steps) {
      alerts = alerts.filter((a) => a.group_key !== 'mailprov:auth').map((a, i) => ({ ...a, id: i + 1 }));
      answers = { ...CAPTURE }; refuse(status, re); at += DAY / 4;
      expect([status, await run(db, { now: at })]).toEqual([status, expect.objectContaining({ ran: true, reason, closed: 0 })]);
      expect(openKeys()).toEqual(reason === 'unreadable' ? before : ['mailprov:auth', ...before].sort());
    }
    // The list is read again, so the credential works, though one domain is refused.
    answers = { ...CAPTURE }; refuse(403, /firm1.test\/mailboxes/);
    const got = await run(db, { now: at + DAY / 4 });
    expect(got).toMatchObject({ ran: true, unread: ['firm1.test'] });
    expect(got).not.toHaveProperty('reason');
    expect(openKeys()).toEqual(['mailprov:dns:firm1.test']);   // the mailbox row went with its YisraCase row, auth with the list
  });

  test('a DNS row closes only when what it named is seen to pass', async () => {
    const dns = (checks) => ({ status: 200, body: { status: 'ok', checks } });
    const say = async (n, checks) => { answers['domains/firm1.test/diagnostics'] = dns(checks); return run(db, { now: NOW + n * DAY }); };
    await say(0, { spf: 'x', dkim: 'x', mx: 'ok' });
    expect(await say(1, { mx: 'ok' })).toMatchObject({ closed: 0 });
    await say(2, { spf: 'x', mx: 'ok' });                      // dkim: not said
    expect(await say(3, { spf: 'ok', mx: 'ok' })).toMatchObject({ closed: 0 });
    expect(await say(4, { spf: 'ok', dkim: 'ok' })).toMatchObject({ closed: 1 });
  });

  test('mailed again when a check fails that did not before, and only then', async () => {
    const digested = async (n, over) => {
      alerts.forEach((a) => { a.digested = true; });
      answers['domains/firm1.test/diagnostics'] = { status: 200, body: { status: 'ok', checks: { mx: 'ok', spf: 'ok', dkim: 'ok', ...over } } };
      await run(db, { now: NOW + n * DAY });
      return alerts[0].digested;
    };
    await digested(0, { spf: 'x' });
    expect(await digested(1, { spf: 'x' })).toBe(false);              // raised
    expect(await digested(2, { spf: 'y' })).toBe(true);
    expect(await digested(3, { spf: 'y', dkim: 'x' })).toBe(false);   // gained
    expect(await digested(4, { dkim: 'x', spf: 'z' })).toBe(true);
    expect(await digested(5, { dkim: 'x' })).toBe(true);              // shrank
    expect(await digested(6, { mx: 'x' })).toBe(false);               // another one, though no more of them
  });

  // firm1.test with `n` waiting forwards of its first mailbox, asked at `askedAt`.
  const forwards = (n, askedAt) => {
    const f = CAPTURE['domains/firm1.test/mailboxes'].body.mailboxes.find((m) => m.forwardings.length).forwardings[0];
    return lists({ forwardings: Array.from({ length: n }, (_, i) => ({ ...f, address: `p${i}@elsewhere.test`, is_active: true, blocked_at: null, confirmed_at: null, confirmation_sent_at: askedAt })) });
  };
  const stored = () => JSON.parse(settings[STATE]);

  test('an open alert of a forward that still waits stays open when its date goes, or the memory of it', async () => {
    const only = (a) => { answers = Object.fromEntries(Object.entries(CAPTURE).filter(([k]) => /firm1/.test(k))); answers.domains = { status: 200, body: { domains: [CAPTURE.domains.body.domains.find((d) => d.name === 'firm1.test')] } }; answers['domains/firm1.test/mailboxes'] = a; };
    only(forwards(1, iso(NOW - 4 * DAY)));
    await run(db, { now: NOW });
    const waits = openKeys().filter((k) => k.endsWith(':p0@elsewhere.test'));
    expect(waits).toHaveLength(1);
    only(forwards(1, null));
    expect(await run(db, { now: NOW + DAY })).toMatchObject({ closed: 0, unread: [] });
    settings[STATE] = '{}';
    expect(await run(db, { now: NOW + 2 * DAY })).toMatchObject({ closed: 0 });
    only(forwards(1, iso(NOW + 2 * DAY)));                       // asked again: it still waits
    expect(await run(db, { now: NOW + 3 * DAY })).toMatchObject({ closed: 0 });
    expect(openKeys()).toEqual(expect.arrayContaining(waits));
    only(forwards(0));
    expect(await run(db, { now: NOW + 4 * DAY })).toMatchObject({ closed: 1 });
  });

  test('the dates kept: one with an open alert is never the one dropped, and the row always fits its column', async () => {
    answers['domains/firm1.test/mailboxes'] = forwards(130, null);
    const box = CAPTURE['domains/firm1.test/mailboxes'].body.mailboxes[0];
    const key = (i) => `mailprov:fwd:${box.address || `${box.local_part}@firm1.test`}:p${i}@elsewhere.test`;
    const row = (k) => { alerts.push({ id: alerts.length + 1, source: 'mail_provider', kind: 'forward_waiting', group_key: k, severity: 'error', context: '{"domain":"firm1.test"}', closed: false }); };
    row(key(129));
    await run(db, { now: NOW });
    expect(Object.keys(stored().waiting)).toHaveLength(100);
    expect(stored().waiting).toHaveProperty([key(129)]);
    for (let i = 0; i < 129; i++) row(key(i));
    await run(db, { now: NOW + DAY });
    expect(Object.keys(stored().waiting)).toHaveLength(130);
    expect(openKeys()).toEqual(expect.arrayContaining([key(0), key(129)]));
    answers['domains/firm1.test/mailboxes'] = forwards(900, null);
    for (let i = 130; i < 900; i++) row(key(i));
    await run(db, { now: NOW + 2 * DAY });
    expect(settings[STATE].length).toBeGreaterThan(50000);
    expect(settings[STATE].length).toBeLessThan(65535);
  });

  test('what was kept and is not what it writes is dropped, and stops nothing', async () => {
    const good = { since: iso(NOW - DAY), domain: 'gone.test' };
    settings[STATE] = JSON.stringify({ waiting: { good, a: null, b: 5, c: {}, d: { ...good, since: 'soon' }, e: { ...good, since: 5 }, f: { since: good.since }, g: { ...good, since: iso(NOW + DAY) } },
      unread: { 'firm1.test': null, 'firm2.test': { looks: '2', since: good.since }, 'firm3.test': { looks: 9 }, 'firm4.test': { looks: -3, since: good.since } } });
    refuse(503, /firm[1-4].test\/diagnostics/);
    const out = await run(db, { now: NOW });
    expect(out).toMatchObject({ ran: true, opened: 0, unread: ['firm1.test', 'firm2.test', 'firm3.test', 'firm4.test'] });
    expect(out).not.toHaveProperty('reason');
    expect(stored().waiting.good).toEqual(good);
    for (const k of 'abcdefg') expect(stored().waiting).not.toHaveProperty(k);
    expect(Object.values(stored().unread)).toEqual(Array(4).fill({ looks: 1, since: iso(NOW) }));
    for (const v of [5, null, 'x', []]) {
      settings[STATE] = JSON.stringify({ waiting: v, unread: v });
      expect(await run(db, { now: NOW })).not.toHaveProperty('reason');
    }
  });

  test('a domain not read on 4 looks in a row: one warning that says why, never raised; closed by the first look that reads it', async () => {
    const reasons = [
      [() => refuse(503, /firm1.test\/diagnostics/), 'its DNS checks could not be read'],
      [() => refuse(503, /firm1.test\/aliases/), 'its lists of mailboxes and aliases could not be read'],
      [() => { answers['domains/firm1.test/mailboxes'] = lists({ is_active: undefined }); }, 'a mailbox in the list came with something left out'],
      [() => { rows = [goneBox(1)]; answers['domains/firm1.test/mailboxes/gone'] = { status: 500, body: { error: 'their words' } }; }, 'it could not be asked whether gone@firm1.test is there'],
      [() => { rows = [goneBox(1)]; answers['domains/firm1.test/mailboxes/gone'] = { status: 200, body: { address: 'gone@firm1.test' } }; }, 'the list of mailboxes was incomplete (gone@firm1.test is there and was not in it)'],
    ];
    let n = 0;
    const look = () => run(db, { now: NOW + (n++) * DAY / 4 });
    const row = () => alerts.find((a) => a.group_key === 'mailprov:unread:firm1.test');
    for (const [spoil] of reasons.slice(0, 3)) { answers = { ...CAPTURE }; spoil(); await look(); }
    expect(row()).toBeUndefined();
    for (const [spoil, why] of [reasons[3], reasons[4], ...reasons.slice(0, 3)]) {
      answers = { ...CAPTURE }; rows = []; spoil();
      expect(await look()).toMatchObject({ raised: 0, unread: ['firm1.test'] });
      expect(row()).toMatchObject({ kind: 'domain_unread', severity: 'warning', closed: false, title: 'firm1.test: not checked at Migadu since 2026-11-13 00:00 UTC' });
      expect(row().message).toContain(`has not been able to check firm1.test at Migadu since 2026-11-13 00:00 UTC, so problems there would not be reported. At the last look ${why}. Look in Admin`);
      expect(row().message).not.toContain('their words');
      expect(row().digested).toBe(true);
    }
    expect(alerts.filter((a) => a.kind === 'domain_unread')).toHaveLength(1);
    answers = { ...CAPTURE }; rows = [];
    await look();
    expect(row().closed).toBe(true);
    expect(stored().unread).toEqual({});
  });

  test('the count: in a row, of that domain; an unreadable list counts for none, a domain off the list starts again', async () => {
    let n = 0;
    const look = (spoil) => { answers = { ...CAPTURE }; spoil(); return run(db, { now: NOW + (n++) * DAY / 4 }); };
    const bad = () => refuse(503, /firm1.test\/diagnostics/);
    const count = () => (stored().unread['firm1.test'] || {}).looks;
    await look(bad); await look(bad);
    await look(() => refuse(503, /^domains$/));
    await look(() => refuse(401, /^domains$/));
    expect(count()).toBe(2);
    await look(bad);
    expect(count()).toBe(3);
    await look(() => {});
    expect(count()).toBeUndefined();
    await look(bad);
    await look(() => { answers.domains = { status: 200, body: { domains: CAPTURE.domains.body.domains.filter((d) => d.name !== 'firm1.test') } }; });
    expect(count()).toBeUndefined();
    expect(alerts.filter((a) => a.kind === 'domain_unread')).toEqual([]);
  });

  test('a mailbox whose name cannot be asked for: skipped alone, said once; the rest of its domain is judged', async () => {
    rows = [{ ...goneBox(1), address: '50%off@firm1.test' }, goneBox(2), { ...goneBox(3), address: 'Mixed@Firm1.test' }].map((r) => ({ ...r, address: r.address.replace('firm2', 'firm1') }));
    db.query = ((q) => async (s, p) => (/SUBSTRING_INDEX/.test(s) ? [rows.filter((r) => r.address.toLowerCase().endsWith(`@${p[0]}`))] : q(s, p)))(realQuery);
    try {
      answers['domains/firm1.test/diagnostics'] = INVENTED.failing;
      alerts.push({ id: 1, source: 'mail_provider', kind: 'cannot_read', group_key: 'mailprov:read:1', severity: 'error', context: '{"domain":"firm1.test"}', ref_id: 1, closed: false });
      expect(await run(db, { now: NOW })).toMatchObject({ opened: 3, closed: 0, unread: [] });
      expect(openKeys()).toEqual(['mailprov:dns:firm1.test', 'mailprov:read:1', 'mailprov:read:2', 'mailprov:read:3']);
      expect(asked.filter((a) => /mailboxes\/./.test(a))).toEqual(['gone', 'mixed'].map((l) => `GET domains/firm1.test/mailboxes/${l}`));
      expect(console.warn.mock.calls.filter(([m]) => /mailbox #1 is not judged/.test(m))).toHaveLength(1);
    } finally { db.query = realQuery; }
  });

  test('more than 50 failing checks: 50 names are kept, and the rest is not taken for news at every look', async () => {
    answers['domains/firm1.test/diagnostics'] = { status: 200, body: { status: 'ok', checks: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`c${i}`, 'x'])) } };
    await run(db, { now: NOW }); await run(db, { now: NOW + DAY / 4 });
    alerts[0].digested = true;
    answers['domains/firm1.test/diagnostics'] = { status: 200, body: { status: 'ok', checks: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`c${59 - i}`, 'x'])) } };
    await run(db, { now: NOW + DAY / 2 });
    expect(JSON.parse(alerts[0].context).names).toHaveLength(50);
    expect(alerts[0].digested).toBe(true);
    expect(alerts[0].title).toContain('and 50 more');
  });

  test('what is stored fits: 100 waiting forwards at most, a title of 500 characters, a message of 2000', async () => {
    const f = CAPTURE['domains/firm1.test/mailboxes'].body.mailboxes.find((m) => m.forwardings.length).forwardings[0];
    answers['domains/firm1.test/mailboxes'] = lists({ forwardings: Array.from({ length: 130 }, (_, i) => ({ ...f, address: `p${i}@elsewhere.test`, confirmation_sent_at: null })) });
    answers['domains/firm1.test/diagnostics'] = { status: 200, body: { status: 'ok', checks: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`${i}${'n'.repeat(199)}`, 'v'.repeat(200)])) } };
    await run(db, { now: NOW });
    expect(Object.keys(JSON.parse(settings[STATE]).waiting)).toHaveLength(100);
    expect(alerts.map((a) => [a.title.length, a.message.length, a.title.slice(-1), a.message.slice(-1)])).toEqual([[500, 2000, '…', '…']]);
  });

  test('a credential no longer allowed for the provider\'s address is the same condition, and nothing is sent', async () => {
    allowed = ['https://elsewhere.test/*'];
    expect(await run(db, { now: NOW })).toMatchObject({ ran: true, reason: 'not_authorized', opened: 1 });
    expect(openKeys()).toEqual(['mailprov:auth']);
    expect(asked).toEqual([]);
  });

  test('past its time budget the domains left are unread', async () => {
    let t = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => { t += 50_000; return t; });
    expect((await run(db, { now: NOW })).unread).toEqual(['firm3.test', 'firm4.test', 'firm5.test', 'firm6.test', 'firm7.test']);
  });

  test('a domain that never gets its turn is reported as such', async () => {
    settings[STATE] = JSON.stringify({ unread: { 'firm7.test': { looks: 3, since: iso(NOW - DAY) } } });
    let t = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => { t += 50_000; return t; });
    expect(await run(db, { now: NOW })).toMatchObject({ opened: 1 });
    expect(alerts[0]).toMatchObject({ group_key: 'mailprov:unread:firm7.test', message: expect.stringContaining('At the last look there was no time left for it.') });
  });

  test('asking for one mailbox after another stays inside it too', async () => {
    rows = [1, 2, 3].map((id) => ({ ...goneBox(1), id, address: `gone${id}@firm1.test` }));
    let t = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => { t += 50_000; return t; });
    expect(await run(db, { now: NOW })).toMatchObject({ opened: 0, unread: expect.arrayContaining(['firm1.test']) });
    expect(asked.filter((a) => /mailboxes\/./.test(a))).toEqual(['GET domains/firm1.test/mailboxes/gone1']);
  });

  test('"not ok" with no failing check: closed when it is ok, and mailed again when it comes back beside another', async () => {
    const say = async (n, status, spf = 'ok') => {
      alerts.forEach((a) => { a.digested = true; });
      answers['domains/firm1.test/diagnostics'] = { status: 200, body: { status, checks: { mx: 'ok', spf } } };
      const out = await run(db, { now: NOW + n * DAY / 4 });
      return [out.closed, alerts[0].digested];
    };
    await say(0, 'bad'); await say(1, 'bad');
    expect(await say(2, 'ok', 'x')).toEqual([0, false]);
    expect(await say(3, 'bad')).toEqual([0, false]);
    expect((await say(4, 'ok'))[0]).toBe(1);
  });

  test('our own database failing: said, never thrown', async () => {
    const broken = { query: async (s, p) => { if (/FROM mailboxes/.test(s)) throw new Error('the database went away'); return db.query(s, p); } };
    expect(await run(broken, { now: NOW })).toMatchObject({ ran: true, reason: 'error', opened: 0, closed: 0 });
    await expect(run({ query: async () => { throw new Error('gone'); } })).resolves.toMatchObject({ ran: false, reason: 'error' });
  });
});

describe('in the error sweep', () => {
  test('its counts join the others\'; a sweep that does not ask adds nothing', async () => {
    answers['domains/firm1.test/diagnostics'] = INVENTED.failing;
    settings.error_sweep_state = null;
    const out = await alerting.runErrorSweep(db);
    expect(out.mail_provider).toMatchObject({ ran: true, unread: [] });
    expect(out.scanned.mail_provider).toBe(out.mail_provider.found);
    expect(out.opened).toBe(out.mail_provider.opened);
    expect(openKeys()).toContain('mailprov:dns:firm1.test');
    expect(settings.alert_last_sweep_at).toBeDefined();
    const calls = asked.length;
    const again = await alerting.runErrorSweep(db);
    expect(asked).toHaveLength(calls);
    expect(again).not.toHaveProperty('mail_provider');
    expect(again.scanned).not.toHaveProperty('mail_provider');
  });

  test('what it closed is counted', async () => {
    answers['domains/firm1.test/diagnostics'] = INVENTED.failing;
    await run(db, { now: NOW });
    answers = { ...CAPTURE };
    expect(await alerting.runErrorSweep(db)).toMatchObject({ closed: 1 });
  });

  test('it is the last thing: after the digest\'s read and the heartbeat, so a slow provider holds up neither', async () => {
    await alerting.runErrorSweep(db);
    const at = (re) => sql.findIndex((s) => re.test(s));
    expect(at(/FROM system_alerts a LEFT JOIN alert_state/)).toBeGreaterThan(0);
    expect(at(/mail_provider_watch_state/)).toBeGreaterThan(at(/FROM system_alerts a LEFT JOIN alert_state/));
    const beat = sql.reduce((last, s, i) => (/^INSERT INTO app_settings/.test(s) ? i : last), -1);
    expect(at(/mail_provider_credential_id/)).toBeGreaterThan(beat);
  });

  test('two sweeps that overlap: one look at the provider, and neither writes over what the watch keeps', async () => {
    await Promise.all([alerting.runErrorSweep(db), alerting.runErrorSweep(db)]);
    expect(asked.filter((a) => a === 'GET domains')).toHaveLength(1);
    const kept = settings[STATE] = JSON.stringify({ ...JSON.parse(settings[STATE]), waiting: { k: { since: iso(NOW), domain: 'x.test' } } });
    settings.error_sweep_state = null;   // every watermark is written again
    await alerting.runErrorSweep(db);
    expect(settings[STATE]).toBe(kept);
    expect(asked.filter((a) => a === 'GET domains')).toHaveLength(1);
  });

  test('a watch that cannot even load does not reject the sweep', async () => {
    // Its own registry: resetting the shared one hands the later tests a second copy of the driver.
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../services/mailProviderWatchService', () => { throw new Error('half a deploy'); });
      try {
        const out = await require('../lib/alerting').runErrorSweep(db);
        expect(out.scanned.mail_provider).toBeNull();
        expect(alerts.map((a) => a.group_key)).toEqual(['sweep:mail_provider']);
      } finally { jest.dontMock('../services/mailProviderWatchService'); }
    });
  });

  test('a dry run does not ask', async () => {
    await alerting.runErrorSweep(db, { dry_run: true });
    expect(asked).toEqual([]);
    expect(sql.some((s) => /mail_provider/.test(s))).toBe(false);
  });

  test('its own failure is a scan_error row and leaves the sweep healthy', async () => {
    const broken = { query: async (s, p) => { if (/UPDATE.*[\s\S]*mail_provider_watch_state/.test(s)) throw new Error('locked'); return db.query(s, p); } };
    const out = await alerting.runErrorSweep(broken);
    expect(out.scanned.mail_provider).toBeNull();
    expect(alerts.map((a) => [a.source, a.kind, a.group_key])).toEqual([['sweep', 'scan_error', 'sweep:mail_provider']]);
    expect(settings.alert_last_sweep_at).toBeDefined();
  });
});
