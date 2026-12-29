// tests/mailProvider.lists.test.js
//
/**
 * The driver's three lists (services/mailProvider: listDomains, listMailboxes,
 * listAliases) and its DNS checks (domainChecks) — the REAL driver over a fake db and a fake global.fetch that
 * answers by address. No network.
 *
 * FIXTURE. tests/fixtures/mailProviderPanel.capture.json is a capture of the
 * provider's real answers, keyed by path, each {status, body}. It is SCRUBBED:
 * addresses and names were replaced (domains firmN.test, mailbox names boxN,
 * display names "Mailbox N", outside addresses personN@elsewhere.test) and every
 * time was shifted by one fixed offset (order and nulls kept). It holds logins and
 * forwards waiting or confirmed; what it does not hold is HAND-MADE below: a
 * blocked forward, one switched off, an inactive domain, broken items.
 *
 * The DNS checks: one REAL body, all ok; every failing body is INVENTED
 * (tests/helpers/mailProviderDiagnostics.js), because none has ever been seen.
 *
 * Mutation-checked by exit code (list in the slice's report).
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

const driver = require('../services/mailProvider/migaduDriver');
const { ok: DNS_OK, INVENTED } = require('./helpers/mailProviderDiagnostics');
const CAPTURE = { ...require('./fixtures/mailProviderPanel.capture.json'), ...DNS_OK };

const API = 'https://api.migadu.com/v1/';
const db = {
  query: async (sql) => {
    if (/FROM app_settings/.test(sql)) return [[{ value: '7' }]];
    if (/FROM credentials/.test(sql)) {
      return [[{ id: 7, type: 'basic', name: 'mail host', config: JSON.stringify({ username: 'u', password: 'k' }), allowed_urls: JSON.stringify([`${API}*`]) }]];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  },
};

let answers;
beforeEach(() => {
  answers = { ...CAPTURE };
  global.fetch = jest.fn(async (url) => {
    const a = answers[url.slice(API.length)];
    if (!a) throw new Error(`no answer for ${url}`);
    return { ok: a.status < 300, status: a.status, text: async () => JSON.stringify(a.body) };
  });
});
const sent = () => global.fetch.mock.calls.map(([url, o]) => [o.method, url, o.body]);
const say = (path, body, status = 200) => { answers[path] = { status, body }; };
const F = { domain: 'firm1.test' };

const DOMAIN_KEYS = ['name', 'active', 'canSend', 'canReceive', 'catchAll'];
const MAILBOX_KEYS = ['address', 'local', 'name', 'active', 'maySend', 'mayReceive', 'mayReadImap', 'forwards', 'logins', 'whole'];
const ALIAS_KEYS = ['address', 'local', 'destinations'];

describe('the captured answers', () => {
  test('listDomains: one GET, the contract\'s keys alone', async () => {
    const got = await driver.listDomains(db);
    expect(sent()).toEqual([['GET', `${API}domains`, undefined]]);
    expect(got).toHaveLength(7);
    for (const d of got) expect(Object.keys(d)).toEqual(DOMAIN_KEYS);
    expect(got[0]).toEqual({ name: 'firm1.test', active: true, canSend: true, canReceive: true, catchAll: ['box1@firm1.test'] });
  });

  test('listMailboxes and listAliases: one GET each for every domain, the contract\'s keys alone', async () => {
    for (const { name } of await driver.listDomains(db)) {
      global.fetch.mockClear();
      const boxes = await driver.listMailboxes(db, { domain: name });
      const aliases = await driver.listAliases(db, { domain: name });
      expect(sent()).toEqual([['GET', `${API}domains/${name}/mailboxes`, undefined], ['GET', `${API}domains/${name}/aliases`, undefined]]);
      expect(boxes).toHaveLength(CAPTURE[`domains/${name}/mailboxes`].body.mailboxes.length);
      expect(aliases).toHaveLength(CAPTURE[`domains/${name}/aliases`].body.address_aliases.length);
      for (const b of boxes) {
        expect(Object.keys(b)).toEqual(MAILBOX_KEYS);
        for (const f of b.forwards) expect(Object.keys(f)).toEqual(['address', 'state', 'askedAt']);
        for (const l of b.logins) expect(Object.keys(l)).toEqual(['address', 'local']);
      }
      for (const a of aliases) expect(Object.keys(a)).toEqual(ALIAS_KEYS);
    }
  });

  test('a mailbox with two forwards, one with a login, an alias: the values', async () => {
    const at = async (domain, address) => (await driver.listMailboxes(db, { domain })).find((b) => b.address === address);
    expect((await at('firm3.test', 'box4@firm3.test')).forwards).toEqual([
      { address: 'person1@elsewhere.test', state: 'waiting', askedAt: '2026-11-12T16:47:01Z' }, { address: 'person4@elsewhere.test', state: 'confirmed', askedAt: '2026-11-12T16:47:02Z' },
    ]);
    expect(await at('firm4.test', 'box14@firm4.test')).toMatchObject({
      local: 'box14', active: true, maySend: true, mayReceive: true, mayReadImap: true, logins: [{ address: 'box15@firm4.test', local: 'box15' }],
    });
    expect(await driver.listAliases(db, F)).toEqual([{ address: 'box6@firm1.test', local: 'box6', destinations: ['box3@firm1.test'] }]);
  });
});

describe('hand-made answers', () => {
  const fwd = (over) => ({ address: 'P@Elsewhere.test', is_active: true, blocked_at: null, confirmed_at: '2026-01-02T03:04:05Z', ...over });
  const stateOf = async (f) => {
    say('domains/firm1.test/mailboxes', { mailboxes: [{ local_part: 'a', forwardings: [f] }] });
    return (await driver.listMailboxes(db, F))[0].forwards[0].state;
  };

  test('the four forward states; blocked outranks switched off, which outranks confirmed', async () => {
    expect(await stateOf(fwd())).toBe('confirmed');
    expect(await stateOf(fwd({ confirmed_at: null }))).toBe('waiting');
    expect(await stateOf(fwd({ is_active: false }))).toBe('off');
    expect(await stateOf(fwd({ blocked_at: '2026-12-24T00:00:00Z' }))).toBe('blocked');
    expect(await stateOf(fwd({ blocked_at: '2026-12-24T00:00:00Z', is_active: false }))).toBe('blocked');
  });

  test('a forward is confirmed only when every field says so', async () => {
    for (const over of [{ is_active: undefined }, { is_active: 'true' }, { is_active: 1 }, { blocked_at: undefined }, { confirmed_at: true }, { confirmed_at: '' }, { confirmed_at: undefined }]) {
      expect([over, await stateOf(fwd(over))]).toEqual([over, 'waiting']);
    }
    for (const f of [null, 'x', 5, {}]) expect([f, await stateOf(f)]).toEqual([f, 'waiting']);
  });

  test('a domain: not active, and every right it does not clearly have reads as no', async () => {
    say('domains', { domains: [
      { name: 'Off.Test', state: 'inactive', can_send: false, can_receive: false, catchall_destinations: ['A@Off.test', 5, null] },
      { name: 'odd.test', state: true, can_send: 1, can_receive: 'true', catchall_destinations: 'a@odd.test' },
      {}, null, 'x',
    ] });
    const nothing = { name: '', active: false, canSend: false, canReceive: false, catchAll: null };
    expect(await driver.listDomains(db)).toEqual([
      { ...nothing, name: 'off.test', catchAll: ['a@off.test'] }, { ...nothing, name: 'odd.test' }, nothing, nothing, nothing,
    ]);
  });

  test('a catch-all: none, some, or not said are three answers', async () => {
    for (const [said, want] of [[[], []], [['A@x.test'], ['a@x.test']], [[5, null], null], [undefined, null], [null, null], ['a@x.test', null]]) {
      say('domains', { domains: [{ name: 'x.test', catchall_destinations: said }] });
      expect([said, (await driver.listDomains(db))[0].catchAll]).toEqual([said, want]);
    }
  });

  test('whether a mailbox receives: only a real false is false', async () => {
    for (const [said, want] of [[true, true], [false, false], [undefined, null], [null, null], ['false', null], [0, null]]) {
      say('domains/firm1.test/mailboxes', { mailboxes: [{ address: 'a@firm1.test', may_receive: said }] });
      expect([said, (await driver.listMailboxes(db, F))[0].mayReceive]).toEqual([said, want]);
    }
  });

  test('a broken mailbox or alias is one cautious item, the rest of the list stands', async () => {
    const good = CAPTURE['domains/firm1.test/mailboxes'].body.mailboxes[0];
    const nothing = { address: '', local: '', name: '', active: false, maySend: false, mayReceive: null, mayReadImap: false, forwards: [], logins: [], whole: false };
    say('domains/firm1.test/mailboxes', { mailboxes: [
      null, 7, { address: 5, name: {}, is_active: 'true', may_send: 1, may_receive: 'yes', may_access_imap: {}, forwardings: {}, identities: 'x' },
      { local_part: 'Only' }, { address: 'Whole@Firm1.test' }, good,
    ] });
    const got = await driver.listMailboxes(db, F);
    expect(got.slice(0, 5)).toEqual([
      nothing, nothing, nothing, { ...nothing, address: 'only@firm1.test', local: 'only' }, { ...nothing, address: 'whole@firm1.test', local: 'whole' },
    ]);
    expect(got[5]).toMatchObject({ address: 'box3@firm1.test', active: true, maySend: true, mayReceive: true, mayReadImap: true });
    say('domains/firm1.test/aliases', { address_aliases: [null, { address: 'A@Firm1.test', destinations: 'b@firm1.test' }] });
    expect(await driver.listAliases(db, F)).toEqual([{ address: '', local: '', destinations: [] }, { address: 'a@firm1.test', local: 'a', destinations: [] }]);
  });

  test('an answer that is not the list is an error, never an empty one', async () => {
    const calls = [
      ['domains', () => driver.listDomains(db)],
      ['domains/firm1.test/mailboxes', () => driver.listMailboxes(db, F)],
      ['domains/firm1.test/aliases', () => driver.listAliases(db, F)],
    ];
    for (const [path, go] of calls) {
      for (const body of [null, [], 'x', 5, {}, { domains: {}, mailboxes: {}, address_aliases: {} }, { domains: null, mailboxes: null, address_aliases: null }]) {
        say(path, body);
        await expect(go()).rejects.toMatchObject({ code: 'PROVIDER_FAILED', provider: true, ambiguous: false });
      }
    }
  });
});

describe('domainChecks', () => {
  const AT = 'domains/firm1.test/diagnostics';
  const given = (body) => { say(AT, body); return driver.domainChecks(db, 'firm1.test'); };
  const checks = (over) => ({ verify: 'ok', nameservers: 'ok', spf: 'ok', mx: 'ok', dkim: 'ok', ...over });
  const NAMES = Object.keys(checks());

  test('the captured answer: one GET, all passing', async () => {
    expect(await driver.domainChecks(db, 'firm1.test')).toEqual({ ok: true, failing: [], passing: NAMES });
    expect(sent()).toEqual([['GET', `${API}${AT}`, undefined]]);
  });
  test('anything that is not exactly "ok" fails, and is quoted as text', async () => {
    expect(await given(INVENTED.failing.body)).toEqual({ ok: false, failing: [{ check: 'spf', value: 'record not found' }], passing: NAMES.filter((n) => n !== 'spf') });
    for (const [v, value] of [['OK', 'OK'], ['', ''], [null, 'null'], [true, 'true'], [{ why: 'x' }, '{"why":"x"}'], [['ok'], '["ok"]']]) {
      expect(await given({ status: 'ok', checks: checks({ mx: v }) })).toMatchObject({ ok: false, failing: [{ check: 'mx', value }] });
    }
    expect((await given({ status: 'error', checks: checks({ spf: 'a', dkim: 'b' }) })).failing).toEqual([{ check: 'spf', value: 'a' }, { check: 'dkim', value: 'b' }]);
    expect((await given({ checks: { spf: 'a' } })).failing).toEqual([{ check: 'spf', value: 'a' }]);
  });
  test('a status that is not ok with every check ok fails, and says so', async () => {
    expect(await given({ status: 'pending', checks: checks() })).toEqual({ ok: false, failing: [{ check: 'status', value: 'pending' }], passing: NAMES });
  });
  test('an answer that does not say is an error, neither passing nor failing', async () => {
    const mute = [INVENTED.noChecks, INVENTED.emptyChecks, INVENTED.notAnObject].map((a) => a.body);
    for (const body of [...mute, null, [], 5, ...[null, 'ok', ['ok'], 5].map((c) => ({ status: 'error', checks: c })), { checks: checks() }]) {
      await expect(given(body)).rejects.toMatchObject({ code: 'PROVIDER_FAILED', provider: true });
    }
  });
  test('a name and a value are cut at 200 characters', async () => {
    const { failing } = await given({ status: 'ok', checks: { ['n'.repeat(300)]: 'v'.repeat(201), long: { x: 'y'.repeat(300) } } });
    expect(failing.map((f) => [f.check.length, f.value.length])).toEqual([[200, 200], [4, 200]]);
  });
  test('a failed call is an error', async () => {
    for (const [status, code] of [[404, 'PROVIDER_NOT_FOUND'], [401, 'PROVIDER_UNAUTHORIZED'], [503, 'PROVIDER_FAILED']]) {
      say(AT, {}, status);
      await expect(driver.domainChecks(db, 'firm1.test')).rejects.toMatchObject({ code, provider: true, ambiguous: false });
    }
  });
  test('what is not a domain, and an address with "activate" in it, are refused before any request', async () => {
    for (const domain of [undefined, { domain: 'firm1.test' }, 'firm1', '..', 'firm1.test/activate', 'Firm1.test', 'activate-me.test']) {
      await expect(driver.domainChecks(db, domain)).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('whole: did the provider say everything a judgement rests on', () => {
  const box = (over) => ({ local_part: 'a', is_active: true, may_access_imap: true, identities: [], forwardings: [], ...over });
  const fwd = (over) => ({ address: 'p@elsewhere.test', is_active: true, blocked_at: null, confirmed_at: null, ...over });
  const whole = async (m) => { say('domains/firm1.test/mailboxes', { mailboxes: [m] }); return (await driver.listMailboxes(db, F))[0].whole; };

  test('every captured mailbox is', async () => {
    for (const { name } of await driver.listDomains(db)) for (const b of await driver.listMailboxes(db, { domain: name })) expect([b.address, b.whole]).toEqual([b.address, true]);
  });
  test('"no" is an answer; a field left out, or of another type, is not', async () => {
    for (const m of [box(), box({ is_active: false, may_access_imap: false }), box({ forwardings: [fwd(), fwd({ blocked_at: 'x', confirmed_at: 'y', is_active: false })] })]) expect([m, await whole(m)]).toEqual([m, true]);
    for (const over of [
      { local_part: undefined }, { is_active: undefined }, { is_active: 'true' }, { may_access_imap: undefined }, { may_access_imap: 1 },
      { identities: undefined }, { forwardings: undefined }, { forwardings: {} }, { forwardings: null },
      ...[null, 'x', fwd({ address: '' }), fwd({ is_active: undefined }), fwd({ blocked_at: undefined }), fwd({ confirmed_at: true })].map((f) => ({ forwardings: [fwd(), f] })),
    ]) expect([over, await whole(box(over))]).toEqual([over, false]);
  });
});

describe('the domain is checked before any request', () => {
  const long = (n) => `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(n - 244)}`;
  test('what is not one is refused, and nothing is sent', async () => {
    expect(long(254)).toHaveLength(254);
    for (const domain of [['firm1.test'], 5, null, undefined, {}, '', 'firm1', 'firm1.', '.test', 'firm1..test', '..', 'firm1.test/mailboxes', 'firm1.test?x=1', 'a b.test', 'Firm1.test', 'firm1.test\n', '-a.test', long(254)]) {
      for (const go of [driver.listMailboxes, driver.listAliases]) {
        await expect(go(db, { domain })).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS', provider: true });
      }
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
  test('253 characters are fine; a domain with "activate" in it stays refused', async () => {
    say(`domains/${long(253)}/aliases`, { address_aliases: [] });
    await expect(driver.listAliases(db, { domain: long(253) })).resolves.toEqual([]);
    global.fetch.mockClear();
    await expect(driver.listMailboxes(db, { domain: 'activate-me.test' })).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
