// tests/followupDigest.test.js
//
// Follow-ups F3 — the digest's pure parts (services/followupDigestService.js,
// lib/internal_functions/followupDigest.js, scripts/followupsF3Migrate.js,
// the survey fixture). The engine-bound behaviour — who is due, the ledger,
// the content from the read model, the route — is tests/followupDigest.mysql.test.js.
// Fixture data is synthetic.
'use strict';

const fs = require('fs');
const path = require('path');

process.env.FIRM_TIMEZONE = 'America/Detroit';
const svc = require('../services/followupDigestService');

describe('followup_digest — the function', () => {
  test('a registered, hidden, CTA-denied internal function with no params', () => {
    process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString('base64');
    const registry = require('../lib/internal_functions');
    const cta = require('../services/ctaService');
    expect(typeof registry.followup_digest).toBe('function');
    expect(registry.followup_digest.__meta).toMatchObject({ category: 'system', uiHidden: true, params: [] });
    expect(cta.isCtaEligible('followup_digest')).toBe(false);
    expect(cta.CTA_FN_DENYLIST).toContain('followup_digest');
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'ctaManager.html'), 'utf8');
    expect(page).toMatch(/const CTA_FN_DENYLIST = \[[^\]]*'followup_digest'[^\]]*\];/);
  });
});

describe('per-person preferences (the update-profile check)', () => {
  test('days: a list or a comma string, normalised to week order; null = the firm default; unknown refused', () => {
    expect(svc.parseDays('Thursday, Sunday')).toEqual({ ok: true, value: 'Sunday,Thursday' });
    expect(svc.parseDays(['Monday', 'Monday'])).toEqual({ ok: true, value: 'Monday' });
    expect(svc.parseDays('')).toEqual({ ok: true, value: '' });
    expect(svc.parseDays(null)).toEqual({ ok: true, value: null });
    expect(svc.parseDays('monday').ok).toBe(false);                       // the SET is spelled exactly
    expect(svc.parseDays('Sunday,Funday')).toEqual({ ok: false, error: 'Digest days: unknown day "Funday"' });
  });

  test('time: HH:MM (or :00 seconds), 24-hour, on the 5-minute grid up to 23:50; blank / null = the firm default', () => {
    expect(svc.parseTime('07:05')).toEqual({ ok: true, value: '07:05:00' });
    expect(svc.parseTime('00:00')).toEqual({ ok: true, value: '00:00:00' });
    expect(svc.parseTime('23:50:00')).toEqual({ ok: true, value: '23:50:00' });
    expect(svc.parseTime('')).toEqual({ ok: true, value: null });
    expect(svc.parseTime(null)).toEqual({ ok: true, value: null });
    for (const bad of ['24:00', '7:05', '18:60', '6pm', '18:00 ', 'x18:00', '23:55', '23:58', '17:47', '18:00:30']) {
      expect([bad, svc.parseTime(bad).ok]).toEqual([bad, bad === '18:00 ']);   // surrounding space is trimmed
    }
  });

  test('prefsFromBody writes only the keys present', () => {
    expect(svc.prefsFromBody({})).toEqual({ sets: [], vals: [] });
    expect(svc.prefsFromBody({ followup_digest_on: '1', followup_digest_time: '' })).toEqual({
      sets: ['followup_digest_on = ?', 'followup_digest_time = ?'], vals: [1, null] });
    expect(svc.prefsFromBody({ followup_digest_on: false }).vals).toEqual([0]);
    expect(svc.prefsFromBody({ followup_digest_on: 2 })).toEqual({ error: 'Digest on/off must be 0 or 1' });
  });
});

describe('which send failures are retried (fix 2: only those before any provider call)', () => {
  test('every PRE_SEND entry is text its file throws, and in an adapter it comes before the network call', () => {
    for (const p of svc.PRE_SEND) {
      const src = fs.readFileSync(path.join(__dirname, '..', p.file), 'utf8');
      const text = p.src || p.prefix;
      const at = src.indexOf(text);
      expect([p.file, text, at >= 0]).toEqual([p.file, text, true]);
      if (p.before) {
        const net = src.indexOf(p.before);
        expect([p.before, net > 0]).toEqual([p.before, true]);
        expect([text, at < net]).toEqual([text, true]);
      }
    }
    const es = fs.readFileSync(path.join(__dirname, '..', 'services/emailService.js'), 'utf8');
    for (const c of svc.PRE_SEND_CODES) expect([c, es.includes(`fenceError('${c}'`)]).toEqual([c, true]);
  });
  test('preSend: the listed failures only — a timeout, an HTTP answer, a fetch failure are not', () => {
    for (const e of [new Error('No credentials found for sender: a@example.com'), new Error('Missing required email fields (from, to, subject)'),
      new Error('email_credentials 2 references credential 7 but it was not found'),
      new TypeError('emailService.sendEmail: sentBy must be a users.user (0-127) or absent, got "x"'),
      Object.assign(new Error('x'), { code: 'adapter_lacks_capability' }),
      new Error('Gmail adapter: could not obtain access token for credential 3 (G).'), new Error('app_settings missing key: pabbly_internal_url')]) {
      expect([e.message, svc.preSend(e)]).toEqual([e.message, true]);
    }
    for (const e of [Object.assign(new Error('t'), { code: 'ETIMEDOUT' }), Object.assign(new Error('Gmail API 500: x'), { status: 500 }),
      new TypeError('fetch failed'), new Error('email_credentials 2 references credential 7 but it was not found!'), new Error('x No credentials found for sender: a')]) {
      expect([e.message, svc.preSend(e)]).toEqual([e.message, false]);
    }
    expect(svc.preSend(null)).toBe(false);
  });
  test('isTransient: coded socket errors (or their cause), an SMTP 4xx, HTTP 429 / 5xx', () => {
    const E = (o) => Object.assign(new Error('x'), o);
    for (const e of [E({ code: 'ETIMEDOUT' }), E({ cause: { code: 'ECONNRESET' } }), E({ responseCode: 451 }), E({ status: 503 }), E({ status: 429 })]) {
      expect(svc.isTransient(e)).toBe(true);
    }
    for (const e of [E({}), E({ status: 400 }), E({ responseCode: 550 }), E({ code: 'bulk_sender_refused' }), null]) expect(svc.isTransient(e)).toBe(false);
  });
  test('errorCode reads a fetch failure\'s cause code, never a message', () => {
    expect(svc.errorCode(Object.assign(new TypeError('fetch failed for a@example.com'), { cause: { code: 'UND_ERR_SOCKET' } }))).toBe('TypeError:UND_ERR_SOCKET');
  });
});

describe('the slot', () => {
  const cfg = { defaultDays: 'Sunday,Thursday', defaultTime: '18:00:00' };
  test('NULL columns take the firm defaults; a day not chosen has no slot', () => {
    const s = svc.slotFor({ followup_digest_days: null, followup_digest_time: null }, new Date('2026-12-10T12:00:00Z'), cfg);
    expect(s.toUTC().toISO()).toBe('2026-12-10T23:00:00.000Z');
    expect(svc.slotFor({ followup_digest_days: null, followup_digest_time: null }, new Date('2026-12-09T12:00:00Z'), cfg)).toBeNull();
    expect(svc.slotFor({ followup_digest_days: 'Wednesday', followup_digest_time: '07:30:00' }, new Date('2026-12-09T12:00:00Z'), cfg)
      .toUTC().toISO()).toBe('2026-12-09T12:30:00.000Z');
  });
  test('the office date, not the UTC date: 03:00Z Friday is still Thursday in Detroit', () => {
    const s = svc.slotFor({ followup_digest_days: 'Thursday', followup_digest_time: '18:00:00' }, new Date('2026-12-11T03:00:00Z'), cfg);
    expect(s.toISODate()).toBe('2026-12-10');
  });
});

describe('the survey fixture holds the digest settings as the route serves them', () => {
  const reg = require('../lib/settingsRegistry');
  const { SEED, KEYS } = require('../scripts/followupsF3Migrate');
  const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts/mobile-survey/fixtures/api/app-settings.json'), 'utf8'));
  test('each key once, every registry-derived field equal, the value the seed', () => {
    const rows = FIXTURE.settings.filter((r) => KEYS.includes(r.key));
    expect(rows.map((r) => r.key).sort()).toEqual([...KEYS].sort());
    for (const r of rows) {
      const e = reg.SETTINGS[r.key];
      const sec = reg.SECTIONS[e.home].find((s) => s.id === e.section);
      expect([r.key, r]).toEqual([r.key, {
        key: r.key, value: SEED[r.key], updated_at: '{{TODAY}}T08:00:00.000Z', exists: true, registered: true,
        kind: e.kind, home: e.home, section: e.section, type: e.type, options: e.options ? e.options.slice() : null,
        label: e.label || r.key, description: e.desc || null, sort_order: e.sort == null ? null : e.sort,
        edit: reg.editOf(e), editor: e.editor || null, env: e.env || null, required: e.required === true,
        can_edit: true, also_write: null, category: sec.title,
      }]);
    }
  });
  test('the registry refuses what the digest cannot read', () => {
    expect(reg.validate('followup_digest_default_time', '6 PM')).not.toBe(true);
    for (const t of ['23:55', '23:58', '17:47']) expect([t, reg.validate('followup_digest_default_time', t)]).not.toEqual([t, true]);   // off the grid
    for (const t of ['00:00', '00:05', '22:55', '23:50']) expect([t, reg.validate('followup_digest_default_time', t)]).toEqual([t, true]);
    expect(reg.validate('followup_digest_default_days', 'Sunday,Funday')).not.toBe(true);
    expect(reg.validate('followup_digest_subject', 'a\nBcc: x@example.com')).not.toBe(true);
    for (const [k, v] of Object.entries(SEED)) expect([k, reg.validate(k, v)]).toEqual([k, true]);
  });
});

describe('render (pure)', () => {
  const row = (o) => ({ id: 1, who: { kind: 'contact', display: 'Pat Doe' }, channels: ['sms'], category: 'client', want: 'x',
    effective_priority: 'normal', case: null, next_event: null, opened_at: '2026-12-01T15:00:00.000Z', days_open: 9, state: 'open', group: 'main', ...o });
  const now = new Date('2026-12-10T23:00:00Z');
  test('the item link carries the id only; the page link is the constant', () => {
    const g = svc.group([row({ id: 42, who: { kind: 'email', display: 'pat@example.com' } })], { since: now });
    const m = svc.render(g, { now, user: { user_fname: 'Avery' }, subject: 'Follow-ups', baseUrl: 'https://app.example.com/' });
    expect(m.html).toContain('href="https://app.example.com/?open=tabFollowups~item-42"');
    expect(m.html).toContain('href="https://app.example.com/?open=tabFollowups"');
    expect([...m.html.matchAll(/href="([^"]*)"/g)].map((x) => x[1]).join(' ')).not.toMatch(/pat|example\.com\/.*@/);
  });
  test('file links: contact party → contact file, case → case file, ids only; an id without the shell\'s shape gets no link', () => {
    const B = 'https://app.example.com';
    expect(svc.fileLinks(B, row({ who: { kind: 'contact', contact_id: 7, display: 'Pat Doe' }, case: { case_id: 'AbC-_9', number: '26-1' } })))
      .toEqual({ who: `${B}/?files=p7&open=file:0`, matter: `${B}/?files=cAbC-_9&open=file:0` });
    expect(svc.fileLinks(B, row({ who: { kind: 'phone', contact_id: null, display: '(202) 555-0100' }, case: null }))).toEqual({ who: null, matter: null });
    expect(svc.fileLinks(B, row({ who: { kind: 'email', contact_id: 7, display: 'a@example.com' } }))).toEqual({ who: null, matter: null });   // only a contact party
    for (const bad of [NaN, 'Pat', '7 ', null]) expect([bad, svc.fileLinks(B, row({ who: { kind: 'contact', contact_id: bad, display: 'x' } })).who]).toEqual([bad, null]);
    for (const bad of ['a b', 'x&open=tabAdmin', '../c', null]) expect([bad, svc.fileLinks(B, row({ case: { case_id: bad, number: '1' } })).matter]).toEqual([bad, null]);
    const g = svc.group([row({ id: 9, who: { kind: 'contact', contact_id: 7, display: 'Pat <Doe>' }, case: { case_id: 'CASE0001', number: '26-1' } })], { since: now });
    const m = svc.render(g, { now, user: {}, subject: 'Follow-ups', baseUrl: `${B}/` });
    expect(m.html).toContain(`<a href="${B}/?files=p7&amp;open=file:0" style="color:#1a5fb4;text-decoration:none;font-weight:bold">Pat &lt;Doe&gt;</a>`);
    expect(m.html).toContain(`<a href="${B}/?files=cCASE0001&amp;open=file:0" style="color:#1a5fb4;text-decoration:none">26-1</a>`);
    expect(m.text).not.toContain('?files=');
  });
  describe('the intro (F3d, Fred 2026-12-11): what the mail is, what to do, one link — above the first section', () => {
    const B = 'https://app.example.com';
    const PAGE = `${B}/?open=tabFollowups`;
    const introOf = (html) => (html.match(/<p data-intro [^>]*>.*?<\/p>/) || [''])[0];
    const btn = (ids) => new Map(ids.map((id) => [id, { done: `${B}/c/X?o=done`, cta_id: id }]));
    test('with buttons: the time (firm-local), the buttons sentence, the page link; after the greeting, before the first section; the text part mirrors it', () => {
      const g = svc.group([row({ id: 1, who: { kind: 'contact', display: 'Pat Doe' }, want: 'call me 555' })], { since: now });
      const m = svc.render(g, { now, user: { user_fname: 'Avery' }, subject: 'Follow-ups', baseUrl: `${B}/`, buttons: btn([1]) });
      expect(introOf(m.html)).toBe('<p data-intro style="color:#444">These are the people waiting to hear back from the firm, as of 6:00 PM. ' +
        `Use the buttons under a line when it is handled, or open the full list: <a href="${PAGE}" style="color:#1a5fb4;font-weight:bold">Open Follow-ups</a></p>`);
      const at = m.html.indexOf('data-intro');
      expect(at).toBeGreaterThan(m.html.indexOf('Hi Avery'));
      expect(at).toBeLessThan(m.html.indexOf('<h3'));
      const t = m.text.split('\n');
      expect(t.slice(0, 4)).toEqual(['Hi Avery, one person is waiting on the office.', '',
        `These are the people waiting to hear back from the firm, as of 6:00 PM. Use the buttons under a line when it is handled, or open the full list: ${PAGE}`, '']);
      expect(m.html).not.toContain('data-intro-folded');
      expect(m.text).not.toContain('counted at the end of Still open');
    });
    test('the time is firm-local in summer too (EDT, not a fixed offset)', () => {
      const summer = new Date('2026-07-09T22:00:00Z');
      const m = svc.render(svc.group([row({ id: 1 })], { since: summer }), { now: summer, user: {}, subject: 'Follow-ups', baseUrl: B, buttons: btn([1]) });
      expect(introOf(m.html)).toContain('as of 6:00 PM.');
    });
    test('no buttons (switch off, or every mint failed): the sentence names no buttons', () => {
      const g = svc.group([row({ id: 1 })], { since: now });
      for (const buttons of [null, new Map()]) {
        const m = svc.render(g, { now, user: {}, subject: 'Follow-ups', baseUrl: B, buttons });
        expect(introOf(m.html)).toContain('as of 6:00 PM. To see them all or mark one handled, open the full list: <a ');
        expect(m.html).not.toContain('Use the buttons');
        expect(m.text.split('\n')[2]).toBe(`These are the people waiting to hear back from the firm, as of 6:00 PM. To see them all or mark one handled, open the full list: ${PAGE}`);
      }
    });
    test('only unknown callers: no buttons sentence even with a buttons map', () => {
      const g = svc.group([row({ id: 1, group: 'unknown_calls', category: null })], { since: now });
      const m = svc.render(g, { now, user: {}, subject: 'Follow-ups', baseUrl: B, buttons: btn([1]) });
      expect(introOf(m.html)).toContain('To see them all or mark one handled');
    });
    test('something folded: one more line, in HTML and text, before the first section; no names, no numbers', () => {
      const g = svc.group([row({ id: 1 }), row({ id: 2, category: 'vendor', who: { kind: 'contact', display: 'Acme 42' } })], { since: now, openDays: 3 });
      expect(g.folded.count).toBe(1);
      const m = svc.render(g, { now, user: {}, subject: 'Follow-ups', baseUrl: B, buttons: btn([1]) });
      const note = 'Older follow-ups that are not from a client, a lead, the court or trustee, or counsel are counted at the end of Still open.';
      expect(m.html).toContain(`<p data-intro-folded style="color:#444">${note}</p>`);
      expect(m.html.indexOf('data-intro-folded')).toBeLessThan(m.html.indexOf('<h3'));
      expect(m.html.indexOf('data-intro-folded')).toBeGreaterThan(m.html.indexOf('data-intro '));
      expect(m.text.split('\n')[3]).toBe(note);
      expect(introOf(m.html) + note).not.toMatch(/Pat|Acme|42/);
    });
  });
  test('a closed, snoozed, personal or dropped row is never shown', () => {
    const g = svc.group([row({ id: 1, state: 'snoozed' }), row({ id: 2, category: 'personal' }), row({ id: 3, group: 'dropped' }),
      row({ id: 4, state: 'done', group: 'closed' }), row({ id: 5 })], { since: now });
    expect(svc.shownOf(g)).toEqual({ due_soon: [], new: [], open: [5], open_folded: { count: 0, ids: [] }, unknown_no_message: { count: 0, ids: [] }, expired: { count: 0, ids: [] } });
  });
  test('due soon is effective priority high and nothing else: a near event alone does not move an item', () => {
    const g = svc.group([row({ id: 1, next_event: { date: '2026-12-11' }, opened_at: '2026-11-30T15:00:00.000Z' }), row({ id: 2 }),
      row({ id: 3, effective_priority: 'high' }), row({ id: 4, effective_priority: 'high', next_event: { date: '2026-12-11' } })], { since: now });
    expect(svc.shownOf(g)).toMatchObject({ due_soon: [4, 3], open: [1, 2] });   // high: by event date; open: oldest first
  });
});

describe('text caps (F3c review D1)', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const row = (over) => ({ id: 1, category: 'client', who: { kind: 'phone', display: '(202) 555-0100' }, channels: ['sms'], days_open: 1, ...over });
  test('a cap counts characters: an emoji at the cap is kept whole, one past it is dropped whole', () => {
    const E = '\u{1F600}';
    expect(svc.buttonItemLines(row({ want: 'a'.repeat(254) + E }))[1]).toBe('a'.repeat(254) + E);
    expect(svc.buttonItemLines(row({ want: 'a'.repeat(255) + E }))[1]).toBe('a'.repeat(255));
  });
  test('a lone surrogate in the input never reaches the CTA text (it becomes U+FFFD)', () => {
    const lines = svc.buttonItemLines(row({ want: 'x\uD83Dy', who: { kind: 'phone', display: '\uDE00z' } }));
    expect(lines.some((l) => lone.test(l))).toBe(false);
    expect(lines[1]).toBe('x\uFFFDy');
  });
});
