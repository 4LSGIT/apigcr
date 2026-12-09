// tests/followupSweep.test.js
//
/**
 * Follow-ups F1 — the sweep's pure helpers and its registration
 * (services/followupSweepService.js, lib/internal_functions/followupSweep.js).
 * The behaviour against a real engine is tests/followupSweep.mysql.test.js.
 *
 *   - globMatch: the sender-pattern matcher (followup_drop_senders) builds no
 *     regex from configuration; its worst case is pinned by a timing test.
 *   - bareAddress / addressTokens: display forms → bare lowercased addresses,
 *     linear (split, not a backtracking regex), worst case pinned.
 *   - droppedLabel: a label or anything nested under it, exact spelling.
 *   - the internal function is registered, hidden, CTA-denied.
 *   - the settings the sweep reads are registered (lib/settingsRegistry.js).
 *
 * Run: npx jest tests/followupSweep.test.js
 */
'use strict';

const s = require('../services/followupSweepService');

describe('globMatch', () => {
  test.each([
    ['*noreply*@*', 'noreply@x.com', true],
    ['*noreply*@*', 'billing-noreply-2@mail.vendor.com', true],
    ['*noreply*@*', 'NoReply@X.com', true],                  // case ignored
    ['*noreply*@*', 'reply@x.com', false],
    ['mailer-daemon@*', 'mailer-daemon@mx.google.com', true],
    ['mailer-daemon@*', 'x-mailer-daemon@mx.google.com', false], // anchored at the start
    ['*@clio.com', 'notify@clio.com', true],
    ['*@clio.com', 'notify@clio.com.evil.net', false],       // anchored at the end
    ['a@b.com', 'a@b.com', true],                             // no star = exact
    ['a@b.com', 'xa@b.com', false],
    ['*', 'anything@x', true],
    ['a*a', 'a', false],                                      // prefix and suffix may not overlap
    ['a*a', 'aa', true],
    ['*ab*ab*', 'xabyab', true],
    ['*ab*ab*', 'xab', false],
    ['x*.y', 'x.y', true],
    ['a*b*b', 'ab', false],                                   // a middle segment may not reach into the suffix
    ['a*b*b', 'abb', true],
  ])('%s vs %s → %s', (p, t, want) => {
    expect(s.globMatch(p, t)).toBe(want);
  });

  test('worst case is bounded: 200 patterns of 120 stars against a 254-character address, well under 200 ms', () => {
    const pat = '*a'.repeat(120) + '*b';
    const addr = 'a'.repeat(250) + '@x.c';
    const t0 = process.hrtime.bigint();
    let hits = 0;
    for (let i = 0; i < 200; i++) if (s.globMatch(pat, addr)) hits++;
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    expect(hits).toBe(0);
    expect(ms).toBeLessThan(200);
  });
});

describe('addresses', () => {
  test.each([
    ['Pat Doe <PAT@Example.com>', 'pat@example.com'],
    ['pat@example.com', 'pat@example.com'],
    ['"pat@decoy.com" <real@example.com>', 'real@example.com'],   // the angle address wins over a quoted name
    ['"Doe, Pat" <pat@example.com>', 'pat@example.com'],
    ['Pat <pat@example.com> via decoy@y.com', 'pat@example.com'],  // the angle address, not the last token
    ['Nobody', null],
    [null, null],
  ])('bareAddress(%j) → %j', (v, want) => {
    expect(s.bareAddress(v)).toBe(want);
  });

  test('addressTokens splits a display list, drops tokens that are not one address', () => {
    expect(s.addressTokens('"Doe, Pat" <pat@example.com>, Ann <ANN@x.org>; bad@@x, @x, y@')).toEqual(['pat@example.com', 'ann@x.org']);
    expect(s.addressTokens(null)).toEqual([]);
  });

  test('linear on a long list without any @ (no backtracking regex)', () => {
    const long = 'x'.repeat(200_000);
    const t0 = process.hrtime.bigint();
    expect(s.addressTokens(long)).toEqual([]);
    expect(s.bareAddress('<' + long)).toBeNull();
    expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(200);
  });
});

describe('droppedLabel', () => {
  const drop = ['Court Notices', 'Marketing', 'IT'];
  test.each([
    [['\\Inbox', 'Court Notices'], 'Court Notices'],
    [['Court Notices/341 Ch7'], 'Court Notices'],
    [['Marketing/Linkedin'], 'Marketing'],
    [['IT/Pabbly'], 'IT'],
    [['ITEMS'], null],                       // a prefix without the separator is another label
    [['court notices'], null],               // exact spelling (Gmail labels are case-sensitive here)
    [['\\Inbox', 'DOCS'], null],
    [[], null],
  ])('%j → %j', (labels, want) => {
    expect(s.droppedLabel(labels, drop)).toBe(want);
  });
});

describe('registration', () => {
  test('followup_sweep is a registered, hidden, CTA-denied internal function', () => {
    const registry = require('../lib/internal_functions');
    const cta = require('../services/ctaService');
    expect(typeof registry.followup_sweep).toBe('function');
    expect(registry.followup_sweep.__meta).toMatchObject({ category: 'system', uiHidden: true, params: [] });
    expect(cta.isCtaEligible('followup_sweep')).toBe(false);
  });

  test('every key the sweep reads is registered; the switch is a system switch, the rest firm → Follow-ups', () => {
    const reg = require('../lib/settingsRegistry');
    for (const k of Object.values(s.KEYS)) expect(reg.isRegistered(k)).toBe(true);
    expect(reg.get(s.KEYS.enabled)).toMatchObject({ kind: 'system', home: 'system', section: 'switches', type: 'bool' });
    for (const k of ['mailboxes', 'excludedLines', 'dropLabels', 'dropSenders', 'callMinS']) {
      expect(reg.get(s.KEYS[k])).toMatchObject({ kind: 'firm', home: 'firm', section: 'followups' });
    }
    expect(reg.SECTIONS.firm.map((x) => x.id)).toContain('followups');
  });

  test('the registry validators refuse what the sweep would stop on', () => {
    const reg = require('../lib/settingsRegistry');
    expect(reg.validate('followup_mailbox_ids', '2, 7')).toBe(true);
    expect(reg.validate('followup_mailbox_ids', '0')).not.toBe(true);
    expect(reg.validate('followup_excluded_lines', '2485592400,2489654574')).toBe(true);
    expect(reg.validate('followup_excluded_lines', '248559240')).not.toBe(true);
    expect(reg.validate('followup_drop_labels', '["Court Notices"]')).toBe(true);
    expect(reg.validate('followup_drop_labels', '[""]')).not.toBe(true);
    expect(reg.validate('followup_drop_senders', '["no reply@*"]')).not.toBe(true);
    expect(reg.validate('followup_reply_call_min_s', '3601')).not.toBe(true);
    expect(reg.validate('followup_reply_call_min_s', '0')).toBe(true);
    expect(reg.validate('followup_reply_call_min_s', '')).toBe(true);
  });

  test('COMMIT_LAG_S is the named hold-back, one minute', () => {
    expect(s.COMMIT_LAG_S).toBe(60);
  });
});

describe("--job's backend check (scripts/followupsF1Migrate.js liveBackendKnows)", () => {
  // A throwaway git repo stands in for the checkout: one commit without the
  // function, one with it. Nothing touches this repo's own .git.
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const { liveBackendKnows, FN_MARK } = require('../scripts/followupsF1Migrate');
  let dir, without, withFn;
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a],
    { cwd: dir, encoding: 'utf8', timeout: 30_000 }).trim();
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-job-'));
    git('init', '-q');
    fs.mkdirSync(path.join(dir, 'lib', 'internal_functions'), { recursive: true });
    // Every place the registry does NOT load from (lib/internal_functions/index.js: top-level *.js,
    // not index.js, not _-prefixed), plus a mention in a comment of a file it does load.
    const fnDir = path.join(dir, 'lib', 'internal_functions');
    fs.mkdirSync(path.join(fnDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(fnDir, 'other.js'), `fns.other = async () => {};\n// ${FN_MARK}… lands in F1\n *  ${FN_MARK}x\n`);
    fs.writeFileSync(path.join(fnDir, 'README.md'), `${FN_MARK}async () => {}\n`);
    fs.writeFileSync(path.join(fnDir, '_draft.js'), `${FN_MARK}async () => {};\n`);
    fs.writeFileSync(path.join(fnDir, 'index.js'), `${FN_MARK}async () => {};\n`);
    fs.writeFileSync(path.join(fnDir, 'sub', 'deep.js'), `${FN_MARK}async () => {};\n`);
    fs.writeFileSync(path.join(fnDir, 'notes.txt'), `${FN_MARK}async () => {};\n`);
    fs.writeFileSync(path.join(dir, 'notes.js'), `${FN_MARK}async () => {};\n`);
    git('add', '-A'); git('commit', '-q', '-m', 'without');
    without = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, 'lib', 'internal_functions', 'followupSweep.js'), `${FN_MARK}async () => {};\n`);
    git('add', '-A'); git('commit', '-q', '-m', 'with');
    withFn = git('rev-parse', 'HEAD');
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const live = (body, status = 200) => {
    const seen = [];
    const fetchImpl = async (url, opts) => { seen.push({ url, opts }); return { ok: status === 200, status, json: async () => body }; };
    return { fetchImpl, seen };
  };
  const check = (f) => liveBackendKnows({ url: 'https://app.example/api/version', fetchImpl: f.fetchImpl, cwd: dir }).catch((e) => e);

  test('the live commit registers the function → resolves with it; the read has a time limit and refuses redirects', async () => {
    const f = live({ commit: withFn });
    expect(await check(f)).toEqual({ commit: withFn });
    expect(f.seen[0].url).toBe('https://app.example/api/version');
    expect(f.seen[0].opts.signal).toBeInstanceOf(AbortSignal);
    expect(f.seen[0].opts.redirect).toBe('error');
  });

  test('a live commit without it (only in a README, a comment, index.js, a _-file, a subfolder, a .txt, outside) → refused: deploy first', async () => {
    const e = await check(live({ commit: without }));
    expect(e.message).toMatch(new RegExp(`the live backend \\(${without.slice(0, 7)}\\) does not register followup_sweep`));
    expect(e.next).toBe('nothing was written; land and deploy the F1 code, then rerun');
  });

  test('a live commit this checkout lacks → refused: fetch first', async () => {
    const e = await check(live({ commit: 'f'.repeat(40) }));
    expect(e.message).toMatch(/the live commit fffffff is not in this checkout/);
    expect(e.next).toMatch(/git fetch origin, then rerun/);
  });

  test('no commit, a bad answer, or no answer → refused, nothing written', async () => {
    for (const body of [{}, { commit: 'unknown' }, { commit: withFn.toUpperCase() }, null]) {
      const e = await check(live(body));
      expect(e.message).toMatch(/names no commit/);
      expect(e.next).toMatch(/^nothing was written/);
    }
    let e = await check(live({ commit: withFn }, 503));
    expect(e.message).toMatch(/could not read the live build from https:\/\/app\.example\/api\/version: it answered 503/);
    e = await check({ fetchImpl: async () => { throw new Error('The operation was aborted due to timeout'); } });
    expect(e.message).toMatch(/could not read the live build.*timeout/);
    expect(e.next).toMatch(/^nothing was written; rerun when the app answers/);
  });
});

describe("the mobile survey's settings fixture carries the follow-ups keys", () => {
  // scripts/mobile-survey/fixtures/api/app-settings.json is what the survey's
  // mock GET /api/app-settings serves; a key missing from it never draws, so a
  // survey "passes" without the section. Each row must be what the route
  // (routes/api.appSettings.js) builds from the registry, valued with the seed.
  const reg = require('../lib/settingsRegistry');
  const { SEED } = require('../scripts/followupsF1Migrate');
  const fixture = require('../scripts/mobile-survey/fixtures/api/app-settings.json');

  test.each(SEED.map(([k, v]) => [k, v]))('%s', (key, value) => {
    const rows = fixture.settings.filter((r) => r.key === key);
    expect(rows).toHaveLength(1);
    const e = reg.SETTINGS[key];
    const sec = reg.SECTIONS[e.home].find((x) => x.id === e.section);
    expect(rows[0]).toEqual({
      key, value, updated_at: expect.any(String), exists: true, registered: true,
      kind: e.kind, home: e.home, section: e.section, type: e.type, options: e.options ? e.options.slice() : null,
      label: e.label || key, description: e.desc || null, sort_order: e.sort == null ? null : e.sort,
      edit: reg.editOf(e), editor: e.editor || null, env: e.env || null, required: e.required === true,
      can_edit: true, also_write: null, category: sec.title,
    });
  });

  test('every key the sweep reads is seeded, so the table above covers them all', () => {
    expect(SEED.map(([k]) => k).sort()).toEqual(Object.values(s.KEYS).sort());
  });
});
