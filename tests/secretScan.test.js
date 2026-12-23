// tests/secretScan.test.js
//
/**
 * Pre-commit secret scan — access-control B4 (scripts/secret-scan.js,
 * .githooks/pre-commit; ref/ACCESS_CONTROL_DESIGN.md §5.5).
 *
 * WHAT IS LOCKED
 *   - Real key shapes are refused: yci_/yck_/ycro_ + a long hex body (today's
 *     mint), + a mixed-case base62 body (B3's), the ycro_ advisory suffix
 *     included; and every provider rule fires on a realistic sample.
 *   - FIXTURE DISCRIMINATION: every key-shaped WORD the test suite uses today
 *     passes (harvested from tests/ at run time, so a new fixture word that
 *     trips the scan fails HERE, not in someone's commit); the
 *     `secret-scan: allow` marker exempts one line.
 *   - Diff parsing: only ADDED lines, the right file and NEW-file line number
 *     across several hunks and files; removed lines, /dev/null targets and
 *     the generated / lock files are never scanned.
 *   - The hook runs the scan FIRST and refuses on its exit status.
 *
 * The end-to-end hook run (a planted key refused by a real `git commit`) is
 * documented in the B4 report — it needs a throwaway repository.
 *
 * Run: npx jest tests/secretScan.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { RULES, ALLOW_MARKER, scanLine, scanDiff, redact, skipped } = require('../scripts/secret-scan');

const ROOT = path.join(__dirname, '..');
const hex = (n) => crypto.randomBytes(n / 2).toString('hex');
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const base62 = (n) => Array.from(crypto.randomBytes(n), b => B62[b % 62]).join('');
const rulesHit = (line) => scanLine(line).map(f => f.rule);

describe('real secrets are refused', () => {
  test('YisraCase keys in today\'s mint shape (prefix + 64 hex)', () => {
    for (const p of ['yci_', 'yck_', 'ycro_']) {
      expect(rulesHit(`const k = '${p}${hex(64)}';`)).toEqual(['YisraCase key (hex body)']);
    }
    expect(rulesHit(`X-Readonly-Api-Key: ycro_${hex(64)}_20261231T0000Z`)).toEqual(['YisraCase key (hex body)']);
    expect(rulesHit(`yck_${hex(32)}`)).toEqual(['YisraCase key (hex body)']);   // the floor
  });

  test('B3 mint shape: 1000 REAL mints per prefix all trip (yci_, yck_, ycro_ + stamp)', () => {
    const { generateKey, randomBase62 } = require('../lib/apiKeys');
    const missed = [];
    for (let i = 0; i < 1000; i++) {
      for (const k of [generateKey('yci_'), generateKey('yck_'), `ycro_${randomBase62(22)}_20261231T0000Z`]) {
        if (!rulesHit(`x = '${k}';`).includes('YisraCase key (base62 body)')) missed.push(k);
      }
    }
    expect(missed).toEqual([]);
  });

  test('MCP OAuth codes and tokens: 500 REAL mints of each kind all trip; fixture words do not', () => {
    const T = require('../services/mcpOauthTokens');
    const { generateToken } = require('../lib/token');
    const missed = [];
    for (let i = 0; i < 500; i++) {
      for (const p of Object.values(T.PREFIX)) {
        const k = p + generateToken();
        if (T.kindOfToken(k) === null || !rulesHit(`Authorization: Bearer ${k}`).includes('YisraCase connector token')) missed.push(k);
      }
    }
    expect(Object.values(T.PREFIX).sort()).toEqual(['ycoa_', 'ycoc_', 'ycor_']);
    expect(missed).toEqual([]);
    for (const w of ['ycoa_not_a_real_token', 'ycor_' + 'A'.repeat(21), 'ycoc_' + 'A'.repeat(23), 'ycox_' + 'A'.repeat(22)]) expect({ w, hits: scanLine(w) }).toEqual({ w, hits: [] });
  });

  test('B3 shape with no class requirement: one-case and digit-less bodies still trip', () => {
    for (const body of ['A'.repeat(22), 'abcdefghijklmnopqrstuv', '0123456789012345678901', 'ABCDEFGHIJabcdefghijKL']) {
      expect(rulesHit(`yck_${body}`)).toEqual(['YisraCase key (base62 body)']);
    }
  });

  test('every provider rule fires on a realistic sample', () => {
    const samples = {
      'private key block': '-----BEGIN RSA PRIVATE KEY-----',   // secret-scan: allow (a header line, no key)
      'AWS access key id': 'AKIA' + 'Z7Q2X9W4M1P8K3J6',
      'Anthropic API key': 'sk-ant-api03-' + base62(40),
      'OpenAI API key': 'sk-proj-' + base62(40),
      'Google API key': 'AIza' + base62(35),
      'GitHub token': 'ghp_' + base62(36),
      'Slack token': 'xoxb-' + '1234567890-abcdefghij',
      'Slack webhook URL': 'https://hooks.slack.com/services/T0ABCDEF/B0ABCDEF/' + base62(24),
      'Stripe live key': 'sk_live_' + base62(24),
      'automation webhook URL': 'https://hooks.zapier.com/hooks/catch/1234567/abc1xyz/',   // secret-scan: allow (fake)
      'JWT': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.' + base62(43),
      // fixed, not base62(22): a random body can lack a class and miss by design
      'unsubscribe token URL': '/u/aB3dEf7hIj9kLm1nOp5qRs',   // secret-scan: allow
    };
    expect(Object.keys(samples).sort()).toEqual(RULES.map(r => r.name).filter(n => !n.startsWith('YisraCase')).sort());
    for (const [rule, s] of Object.entries(samples)) expect(rulesHit(`x = "${s}"`)).toContain(rule);
  });
});

describe('automation webhook URLs (the last-resort alert webhook, 2026-12-20)', () => {
  test('each vendor shape trips', () => {
    for (const u of [
      'https://discord.com/api/webhooks/123456789012345678/' + base62(40),
      'https://discordapp.com/api/webhooks/123456789012345678/' + base62(40),
      'https://hooks.zapier.com/hooks/catch/1234567/abc1xyz/',   // secret-scan: allow (fake)
      'https://hook.us1.make.com/' + base62(32).toLowerCase(),
      'https://hook.integromat.com/' + base62(32).toLowerCase(),
      'https://connect.pabbly.com/workflow/sendwebhookdata/' + base62(40),
      'https://connect.pabbly.com/webhook-listener/webhook/' + base62(40) + '/' + base62(40),
      'https://maker.ifttt.com/trigger/page_me/with/key/' + base62(22),
      'https://maker.ifttt.com/trigger/page_me/json/with/key/' + base62(22),
      'https://contoso.webhook.office.com/webhookb2/' + base62(36) + '@' + base62(36),
      'https://prod-12.westus.logic.azure.com:443/workflows/' + base62(32) + '/triggers/manual/paths/invoke?sig=x',
      'https://default1234.12.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/' + base62(32) + '/triggers/manual',
      'https://chat.googleapis.com/v1/spaces/AAAA' + base62(7) + '/messages?key=x&token=y',
      'https://eo' + base62(14).toLowerCase() + '.m.pipedream.net',
      'https://ntfy.sh/' + base62(16),
    ]) expect({ u, hits: rulesHit(`x = "${u}"`) }).toEqual({ u, hits: ['automation webhook URL'] });
  });

  test('vendor pages, docs links and fake fixture URLs pass', () => {
    for (const u of [
      'https://zapier.com/apps/webhook/integrations', 'https://hooks.zapier.com/hooks/catch/',
      'https://discord.com/developers/docs/resources/webhook', 'https://www.make.com/en/help/tools/webhooks',
      'https://connect.pabbly.com/', 'https://ntfy.sh/', 'https://ntfy.sh/docs', 'https://ifttt.com/maker_webhooks',
      'https://lr-hook.example.invalid/catch/FAKEPATHTOKEN987',
    ]) expect({ u, hits: scanLine(`x = "${u}"`) }).toEqual({ u, hits: [] });
  });
});

describe('fixtures pass', () => {
  test('every key-shaped word the suite uses today passes (harvested from tests/)', () => {
    const words = new Set();
    for (const f of fs.readdirSync(path.join(ROOT, 'tests'))) {
      const p = path.join(ROOT, 'tests', f);
      if (!fs.statSync(p).isFile()) continue;
      for (const m of fs.readFileSync(p, 'utf8').matchAll(/\b(?:yci|yck|ycro)_[A-Za-z0-9_]+/g)) words.add(m[0]);
    }
    expect(words.size).toBeGreaterThan(15);
    const tripped = [...words].filter(w => scanLine(`'${w}'`).length);
    expect(tripped).toEqual([]);
  });

  test('named fixture words, and near-misses', () => {
    for (const w of ['yck_not_a_real_key', 'yci_test_internal_key', 'ycro_legacy', 'ycro_scoped_20991231T0000Z',
                     'yci_SUPER_SECRET', `yck_${hex(30)}`, 'yck_alllowercaseletterslong',
                     'yck_' + 'A'.repeat(21), 'yck_' + 'A'.repeat(23)]) {   // 21 / 23 alnum: not the 22-char mint
      expect({ w, hits: scanLine(w) }).toEqual({ w, hits: [] });
    }
  });

  test(`the "${ALLOW_MARKER}" marker exempts its line only`, () => {
    const key = `yck_${hex(64)}`;
    expect(scanLine(`const k = '${key}'; // ${ALLOW_MARKER}`)).toEqual([]);
    expect(scanLine(`const k = '${key}';`)).toHaveLength(1);
  });

  test('unsubscribe token URLs: a real-shaped token trips; the all-upper placeholder convention and the allow marker pass (C6c)', () => {
    // real shape: 22 random base62 mixing cases and digits — secret-scan: allow
    expect(rulesHit('"List-Unsubscribe": "<https://4lsg.com/u/jNl9j35NeYnFcqlzBLJQtb>"')).toEqual(['unsubscribe token URL']);   // secret-scan: allow
    expect(rulesHit('href="https://app.4lsg.com/u/aB3dEf7hIj9kLm1nOp5qRs"')).toEqual(['unsubscribe token URL']);   // secret-scan: allow
    // a DIGIT-LESS random token still trips — ~2% of real mints lack one (S1) — secret-scan: allow
    expect(rulesHit('"/u/aBcDeFgHiJkLmNoPqRsTuV"')).toEqual(['unsubscribe token URL']);   // secret-scan: allow
    // the fixture-placeholder convention: no lowercase → passes.
    // C6CAPTURE… is EXACTLY 22 chars (the convention at the matching length);
    // T1ACCEPTANCE… is the real 21-char fixture value (short of the window).
    expect('C6CAPTURE0000000000000').toHaveLength(22);
    expect(rulesHit('"/u/C6CAPTURE0000000000000"')).toEqual([]);
    expect(rulesHit('"/u/T1ACCEPTANCE000000000"')).toEqual([]);
    // not 22 clean base62 (too short, too long, or broken by punctuation) → passes
    expect(rulesHit('/u/aB3dEf7hIj9kLm1nOp5q')).toEqual([]);
    expect(rulesHit('/u/aB3dEf7hIj9kLm1nOp5qRsTu')).toEqual([]);
    expect(rulesHit('POST /u/${TOKEN_PATTERN}/prefs')).toEqual([]);
    // the marker exempts a deliberate fixture line
    expect(scanLine('const u = "/u/zX8cVb6nMq2wEr4tYu1iOp"; // secret-scan: allow')).toEqual([]);
  });

  test('a refusal never prints the whole secret', () => {
    const key = `yck_${hex(64)}`;
    const r = redact(key);
    expect(r.length).toBeLessThan(20);
    expect(key.includes(r.replace('…', ''))).toBe(false);
  });
});

describe('diff parsing', () => {
  const key = `yck_${hex(64)}`;
  const diff = [
    'diff --git a/lib/a.js b/lib/a.js',
    '--- a/lib/a.js',
    '+++ b/lib/a.js',
    '@@ -10,0 +11,2 @@',
    '+const ok = 1;',
    `+const k = '${key}';`,
    '@@ -40 +42 @@',
    `-const old = '${key}';`,
    `+const nu = 'clean';`,
    'diff --git a/tests/b.test.js b/tests/b.test.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/tests/b.test.js',
    '@@ -0,0 +1,3 @@',
    '+a',
    '+b',
    `+  token: 'ghp_${base62(36)}',`,
    'diff --git a/gone.js b/gone.js',
    '--- a/gone.js',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    `-const k = '${key}';`,
    'diff --git a/ref/database.sql b/ref/database.sql',
    '--- a/ref/database.sql',
    '+++ b/ref/database.sql',
    '@@ -1 +1 @@',
    `+-- ${key}`,
  ].join('\n');

  test('only added lines; the right file and new-file line numbers', () => {
    expect(scanDiff(diff).map(f => `${f.file}:${f.line} ${f.rule}`)).toEqual([
      'lib/a.js:12 YisraCase key (hex body)',
      'tests/b.test.js:3 GitHub token',
    ]);
  });

  test('generated and lock files are never scanned', () => {
    for (const f of ['ref/database.sql', 'ref/routes.md', 'TRACKED_FILES.txt', 'package-lock.json']) expect(skipped(f)).toBe(true);
    for (const f of ['lib/a.js', 'ref/migrations/x.sql', 'manual/README.md']) expect(skipped(f)).toBe(false);
  });

  test('an empty diff is clean', () => {
    expect(scanDiff('')).toEqual([]);
  });
});

describe('the hook', () => {
  const hookSrc = fs.readFileSync(path.join(ROOT, '.githooks', 'pre-commit'), 'utf8');
  // Order is judged on CODE lines — the header comment names the same commands.
  const hook = hookSrc.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');

  test('runs the scan before every regen step and refuses on its status', () => {
    const scan = hook.indexOf('node scripts/secret-scan.js || exit 1');
    expect(scan).toBeGreaterThan(0);
    for (const later of ['node scripts/updateRoutes.js', 'node scripts/dump-schema.js', 'git ls-files > TRACKED_FILES.txt']) {
      expect(hook.indexOf(later)).toBeGreaterThan(scan);
    }
  });

  test('documents the SKIP_SECRET_SCAN escape hatch', () => {
    expect(hookSrc).toMatch(/SKIP_SECRET_SCAN=1 git commit/);
  });
});
