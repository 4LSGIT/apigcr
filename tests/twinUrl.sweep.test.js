// tests/twinUrl.sweep.test.js
//
/**
 * Every gated real-engine twin (tests/*.mysql.test.js) that reads a MySQL URL
 * from the environment goes through tests/helpers/twinUrl.js checkTwinUrl() —
 * or is named in EXEMPT below with the gate it has instead. CI, no database.
 *
 * On a dev machine 127.0.0.1:3306 is the Cloud SQL Auth Proxy, i.e.
 * production, and an absent port IS 3306. checkTwinUrl refuses both (and a
 * socket path, and a database not matching /^[a-z0-9_]+_test$/). A twin that
 * uses it is held here to the shape tests/dbLock.mysql.test.js set (Tenancy
 * T5 review):
 *   - the URL is judged ONCE, at module scope:
 *       const TWIN = checkTwinUrl(process.env.<VAR>);
 *   - the suite gate is that verdict (plus any rule of the twin's own):
 *       const <gate> = TWIN.ok … ? describe : describe.skip;
 *   - the env var is read nowhere else (bar the refusal warning), so no
 *     connection can be built from the raw URL — no `uri:`, no `new URL(`;
 *   - no hook and no describe outside the gated suite, so a refused URL runs
 *     nothing.
 *
 * EXEMPT: the twins not moved yet, each with the gate it has today (its
 * shape is re-derived from the source and must match). Moving one = delete
 * its row; strengthening a gate without moving it = change its row. The
 * classes, weakest first:
 *   hook-name       a *_test database-name check inside beforeAll, nothing on
 *                   the port: a URL with no port (or :3306) dials production
 *                   if its database name ends in _test.
 *   hook-name-3306  the name check plus a refusal of an EXPLICIT 3306 only —
 *                   a URL with no port still dials 3306.
 *   hook-port-local the name check plus `Number(port || 3306) === 3306`
 *                   refused on 127.0.0.1/localhost — inside beforeAll.
 *   hook-port       name, local host, and `Number(port || 3306) === 3306`
 *                   refused — inside beforeAll (the suite fails, not skips).
 *   hook-script     its migration script's assertTestUrl (a local *_test
 *                   database off 3306), called inside beforeAll.
 *   module          its own module-scope check (local *_test, a port other
 *                   than 3306 with an absent port counted as 3306): skipped
 *                   with nothing connected — the same protection by another
 *                   helper.
 *
 *   npx jest tests/twinUrl.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const TWINS = fs.readdirSync(DIR).filter((f) => f.endsWith('.mysql.test.js')).sort();
const SRC = Object.fromEntries(TWINS.map((f) => [f, fs.readFileSync(path.join(DIR, f), 'utf8')]));
const ENV_RE = /process\.env\.(YC_[A-Z0-9_]*MYSQL[A-Z0-9_]*)/g;
const envsOf = (s) => [...new Set([...s.matchAll(ENV_RE)].map((m) => m[1]))];
const READERS = TWINS.filter((f) => envsOf(SRC[f]).length > 0);

/** Source without block comments and whole-line `//` comments (strings keep their `//`). */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

/** The gate class of a twin that does not use checkTwinUrl — see the header. */
function gateClass(s) {
  const c = code(s);
  const gate = c.match(/^const \w+ = ([^\n]*) \? describe : describe\.skip;$/m);
  if (!gate) return 'no gate line';
  if (!/^\w+$/.test(gate[1].trim())) return 'module';
  const portLine = c.match(/Number\(\s*\w+\.port\s*\|\|\s*3306\s*\)\s*[!=]==\s*3306[^\n]*/);
  if (portLine) return /localhost|127\\\.0\\\.0\\\.1/.test(portLine[0]) ? 'hook-port-local' : 'hook-port';
  if (/assertTestUrl\(/.test(c)) return 'hook-script';
  if (/\.port\s*===\s*'3306'|Number\(\w+\.port\)\s*===\s*3306/.test(c)) return 'hook-name-3306';
  if (/_test\$/.test(c)) return 'hook-name';
  return 'none';
}

const EXEMPT = {
  'auditLogCredHeaderScrub.mysql.test.js': 'hook-name',
  'auditShape.mysql.test.js': 'hook-name',
  'bookingRedirectColumn.mysql.test.js': 'hook-name',
  'brands.mysql.test.js': 'hook-name',
  'brandsBr12.mysql.test.js': 'hook-name',
  'brandsBr13.mysql.test.js': 'hook-name',
  'brandsBr14a.mysql.test.js': 'hook-name-3306',
  'brandsBr14b.mysql.test.js': 'hook-name-3306',
  'brandsBr2.mysql.test.js': 'hook-name',
  'brandsBr5a.mysql.test.js': 'hook-name',
  'brandsBr5b.mysql.test.js': 'hook-name-3306',
  'brandsBr6a.mysql.test.js': 'hook-name',
  'brandsBr6b.mysql.test.js': 'hook-name-3306',
  'brandsBr6d.mysql.test.js': 'hook-name',
  'brandsBr6dEngine.mysql.test.js': 'hook-name-3306',
  'brandsBr7a.mysql.test.js': 'hook-name',
  'brandsBr7b.mysql.test.js': 'hook-name-3306',
  'brandsBr9a.mysql.test.js': 'hook-name',
  'brandsBr9c.mysql.test.js': 'hook-name',
  'campaignC1.mysql.test.js': 'hook-name-3306',
  'campaignC2.mysql.test.js': 'hook-name-3306',
  'campaignC4.mysql.test.js': 'hook-name-3306',
  'campaignC7.mysql.test.js': 'hook-name-3306',
  'caseCaption.mysql.test.js': 'hook-name-3306',
  'caseyCardNames.mysql.test.js': 'hook-name',
  'caseyCards.mysql.test.js': 'hook-name',
  'caseyChats.mysql.test.js': 'hook-name',
  'caseyNotes.mysql.test.js': 'hook-name',
  'caseyReview.mysql.test.js': 'hook-name',
  'caseyS6c.mysql.test.js': 'hook-name',
  'caseySqlRead.account.mysql.test.js': 'hook-name',
  'caseySqlRead.mysql.test.js': 'hook-name',
  'checklistsItemsOrder.mysql.test.js': 'hook-name-3306',
  'clientUploadBatchService.mysql.test.js': 'hook-name',
  'codeBox.mysql.test.js': 'hook-name-3306',
  'commsArchive.lockNames.mysql.test.js': 'hook-name',
  'commsArchive.registry.mysql.test.js': 'hook-name',
  'commsArchive.s1b.mysql.test.js': 'hook-name',
  'commsArchive.s1c.mysql.test.js': 'hook-name',
  'commsArchive.s4.mysql.test.js': 'hook-name',
  'commsArchive.s6.mysql.test.js': 'hook-name',
  'commsArchive.sweep.mysql.test.js': 'hook-name',
  'commsArchiveCommon.rowOps.mysql.test.js': 'hook-name',
  'commsEval.mysql.test.js': 'hook-name',
  'commsNoTranscribe.mysql.test.js': 'hook-name',
  'commsSummarize.audit.mysql.test.js': 'hook-name',
  'commsSummarize.mysql.test.js': 'hook-name',
  'commsTranscribe.migration.mysql.test.js': 'hook-name',
  'commsTranscribe.mysql.test.js': 'hook-name',
  'consentCore.mysql.test.js': 'hook-name-3306',
  'consentGapDeadlock.mysql.test.js': 'hook-name-3306',
  'consentReads.mysql.test.js': 'hook-name-3306',
  'contactNameLookup.mysql.test.js': 'hook-name',
  'contactSingleNameMigrate.mysql.test.js': 'hook-name-3306',
  'courtExtract.dedupe.mysql.test.js': 'hook-name',
  'ctaTierComments.mysql.test.js': 'module',
  'emailAttachments.mysql.test.js': 'hook-name',
  'emailDesigns.mysql.test.js': 'hook-name-3306',
  'emailIngestSurrogate.mysql.test.js': 'hook-name',
  'entitlements.mysql.test.js': 'hook-name',
  'followupActions.mysql.test.js': 'hook-name',
  'followupDigest.mysql.test.js': 'hook-name',
  'followupDigestButtons.mysql.test.js': 'hook-name',
  'followupFlag.mysql.test.js': 'hook-name',
  'followupList.mysql.test.js': 'hook-name',
  'followupSweep.mysql.test.js': 'hook-name',
  'followupTriage.mysql.test.js': 'hook-port',
  'followupsF0.mysql.test.js': 'hook-name-3306',
  'followupsF1bSentBy.mysql.test.js': 'hook-name',
  'followupsF3bComments.mysql.test.js': 'module',
  'followupsF3cShownComment.mysql.test.js': 'module',
  'followupsF3dButtonContext.mysql.test.js': 'hook-script',
  'followupsF4EventComments.mysql.test.js': 'module',
  'followupsF4bEventComments.mysql.test.js': 'module',
  'followupsT5ExpiryComments.mysql.test.js': 'module',
  'formsDraftPrecondition.mysql.test.js': 'hook-name-3306',
  'formsSubmitDraft.mysql.test.js': 'hook-name-3306',
  'frontDoorScript.mysql.test.js': 'module',
  'hookExecutionsHeaderScrub.mysql.test.js': 'hook-name',
  'hookSpoolReplay.mysql.test.js': 'hook-name',
  'hookTransformFailure.mysql.test.js': 'hook-port-local',
  'hostRoutes.mysql.test.js': 'hook-name',
  'hostsS3aMigrate.mysql.test.js': 'hook-port',
  'hostsS4dPortalRoleComment.mysql.test.js': 'module',
  'hostsS5bCustomHostname.mysql.test.js': 'module',
  'hostsS5eAdoptedAt.mysql.test.js': 'module',
  'ingestRuleChangeLog.mysql.test.js': 'hook-name-3306',
  'intakeNameReview.mysql.test.js': 'hook-name-3306',
  'issueReportRespond.mysql.test.js': 'hook-name-3306',
  'keyDelegation.mysql.test.js': 'hook-name',
  'keyEditRenew.mysql.test.js': 'hook-name',
  'keyExpiry.mysql.test.js': 'hook-name',
  'keyRenewalRequests.mysql.test.js': 'hook-name',
  'keyScopes.mysql.test.js': 'hook-name',
  'keySelfRevoke.mysql.test.js': 'hook-name',
  'keyWhoami.mysql.test.js': 'hook-name',
  'launcherC3.mysql.test.js': 'hook-name',
  'launcherL5.migration.mysql.test.js': 'hook-name',
  'launcherL5.pickers.mysql.test.js': 'hook-name',
  'leadSummary.mysql.test.js': 'hook-name',
  'leadsService.mysql.test.js': 'hook-name',
  'listSorting.mysql.test.js': 'hook-name-3306',
  'logCommDate.mysql.test.js': 'hook-name',
  'mailEventIngest.mysql.test.js': 'hook-name-3306',
  'mailboxContentKey.mysql.test.js': 'hook-name',
  'mailboxS2.mysql.test.js': 'hook-name',
  'mailboxS2P.mysql.test.js': 'hook-name',
  'mailboxS3.mysql.test.js': 'hook-name',
  'mailboxS3R.mysql.test.js': 'hook-name',
  'mailboxSendExtras.mysql.test.js': 'hook-name',
  'optout.mysql.test.js': 'hook-name-3306',
  'pageLandingSubmit.mysql.test.js': 'hook-port-local',
  'pagesHostPathDrop.mysql.test.js': 'hook-port',
  'phoneSPH.mysql.test.js': 'hook-name',
  'requestIdempotency.mysql.test.js': 'hook-name',
  'secretsAtRest.mysql.test.js': 'hook-name',
  'sensitiveTier.mysql.test.js': 'hook-name',
  'sequences.expectedBase.mysql.test.js': 'hook-name',
  'sharedValues.mysql.test.js': 'hook-name-3306',
  'storageReplay.mysql.test.js': 'hook-name',
  'storageSeamD1fStorageFunctions.mysql.test.js': 'hook-name',
  'tasksEmailLink.mysql.test.js': 'hook-name',
  'uiConfig.mysql.test.js': 'hook-name',
  'uiConfigS32.mysql.test.js': 'hook-name',
  'uiConfigS4a.mysql.test.js': 'hook-name',
  'uiConfigS5a.mysql.test.js': 'hook-name',
  'uiConfigS6c.mysql.test.js': 'hook-name',
  'uiCustomS5e.mysql.test.js': 'hook-name',
  'uiCustomS5e3.mysql.test.js': 'hook-name',
  'unsubService.mysql.test.js': 'hook-name-3306',
  'videoService.mysql.test.js': 'hook-name',
  'yisramailC1Migrate.mysql.test.js': 'hook-name',
  'yisramailC2Migrate.mysql.test.js': 'hook-name-3306',
  'yisramailC3Migrate.mysql.test.js': 'hook-name-3306',
  'yisramailT1Migrate.mysql.test.js': 'hook-name',
  'yisramailT2Migrate.mysql.test.js': 'hook-name',
};
const CLASSES = ['hook-name', 'hook-name-3306', 'hook-port-local', 'hook-port', 'hook-script', 'module'];

const GATED = READERS.filter((f) => !Object.prototype.hasOwnProperty.call(EXEMPT, f));

/** The ways a twin on checkTwinUrl breaks the shape; [] when it holds. */
function shapeProblems(s) {
  const c = s;   // the raw source: a comment-stripper could hide code behind a '/*' inside a string
  const problems = [];
  const envs = envsOf(c);
  if (envs.length !== 1) problems.push(`reads ${envs.length} MySQL URL env vars (${envs.join(', ')}), not one`);
  const env = envs[0];
  if (!/require\(\s*'\.\/helpers\/twinUrl'\s*\)/.test(c)) problems.push("does not require './helpers/twinUrl'");
  const judged = [...c.matchAll(/^const (\w+) = checkTwinUrl\(process\.env\.(\w+)\);$/gm)];
  if (judged.length !== 1 || judged[0][2] !== env) problems.push('the URL is not judged exactly once at module scope by checkTwinUrl(process.env.<VAR>)');
  const v = judged.length === 1 ? judged[0][1] : 'TWIN';
  const gates = [...c.matchAll(/^const (\w+) = ([^\n]*) \? describe : describe\.skip;$/gm)];
  if (gates.length !== 1 || !new RegExp(`^${v}\\.ok\\b`).test(gates[0][2])) problems.push(`the suite gate is not one module-scope \`const g = ${v}.ok … ? describe : describe.skip\``);
  const warnRe = new RegExp(`^if \\(!${v}\\.ok && process\\.env\\.${env}\\) \\{$`);
  const stray = c.split('\n').filter((l) => l.includes(`process.env.${env}`)
    && !/^const \w+ = checkTwinUrl\(process\.env\.\w+\);$/.test(l) && !warnRe.test(l));
  if (stray.length) problems.push(`reads process.env.${env} outside the gate: ${stray.map((l) => l.trim()).join(' | ')}`);
  if (/\buri\s*:/.test(c)) problems.push('connects with `uri:` (the raw URL)');
  if (/\bnew URL\(/.test(c)) problems.push('parses a URL itself (`new URL(`)');
  if (/\|\|\s*3306\b/.test(c)) problems.push('defaults a port to 3306');
  if (!new RegExp(`\\b${v}\\.config\\b`).test(c)) problems.push(`never builds a connection from ${v}.config`);
  const top = c.split('\n').filter((l) => /^(describe|test|it|beforeAll|afterAll|beforeEach|afterEach)(\.\w+)?\(/.test(l));
  if (top.length) problems.push(`runs outside the gated suite: ${top.map((l) => l.trim().slice(0, 60)).join(' | ')}`);
  if (/YC_[A-Z0-9_]*MYSQL[A-Z0-9_]*=mysql:\/\/[^\s/]*:3306\//.test(c)) problems.push('its header shows a run on port 3306');
  return problems;
}

describe('every gated MySQL twin is judged by tests/helpers/twinUrl.js — or is EXEMPT with its gate named', () => {
  test('the sweep sees the twins (guards an empty directory read or a broken env regex)', () => {
    expect(READERS.length).toBeGreaterThan(100);
    expect(GATED).toEqual(expect.arrayContaining([
      'bookingSrcTag.mysql.test.js', 'dbLock.mysql.test.js', 'keyTasks.mysql.test.js', 'mailboxRepairShellRows.mysql.test.js',
      'mailboxS2L.mysql.test.js', 'mcpAudit.mysql.test.js', 'phoneConsent.mysql.test.js', 'phoneDelivery.mysql.test.js',
      'sequences.enrollHardening.mysql.test.js',
    ]));
  });

  test('the twins on checkTwinUrl, exactly', () => {
    expect(GATED).toEqual([
      'apptBrandFollowsCase.mysql.test.js',
      'bookingSrcTag.mysql.test.js', 'dbLock.mysql.test.js', 'keyTasks.mysql.test.js', 'mailboxRepairShellRows.mysql.test.js',
      'mailboxS2L.mysql.test.js', 'mcpAudit.mysql.test.js', 'phoneConsent.mysql.test.js', 'phoneDelivery.mysql.test.js',
      'sequences.enrollHardening.mysql.test.js',
    ]);
  });

  test.each(TWINS.filter((f) => !Object.prototype.hasOwnProperty.call(EXEMPT, f) && envsOf(SRC[f]).length > 0))(
    '%s holds the checkTwinUrl shape', (f) => {
      expect(shapeProblems(SRC[f])).toEqual([]);
    });

  test('EXEMPT holds no stale row: each is a twin that reads a MySQL URL and does not use checkTwinUrl', () => {
    for (const f of Object.keys(EXEMPT)) {
      expect([f, TWINS.includes(f)]).toEqual([f, true]);
      expect([f, envsOf(SRC[f]).length > 0]).toEqual([f, true]);
      expect([f, /checkTwinUrl/.test(SRC[f])]).toEqual([f, false]);
    }
  });

  test("each EXEMPT row names the gate the twin really has", () => {
    for (const [f, cls] of Object.entries(EXEMPT)) {
      expect([f, CLASSES.includes(cls)]).toEqual([f, true]);
      expect([f, gateClass(SRC[f])]).toEqual([f, cls]);
    }
  });
});

describe('shapeProblems refuses the shapes it exists for (synthetic twins)', () => {
  const GOOD = [
    "const { checkTwinUrl } = require('./helpers/twinUrl');",
    'const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);',
    'if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {',
    "  console.warn('refused');",
    '}',
    'const d = TWIN.ok ? describe : describe.skip;',
    "d('x', () => { beforeAll(async () => { pool = mysql.createPool({ ...TWIN.config, timezone: 'Z' }); }); });",
  ].join('\n');

  test('the good shape passes', () => expect(shapeProblems(GOOD)).toEqual([]));
  test.each([
    ['the old gate', GOOD.replace('const d = TWIN.ok ? describe', 'const d = process.env.YC_TEST_MYSQL_URL ? describe')],
    ['a raw uri', GOOD.replace('{ ...TWIN.config,', '{ uri: process.env.YC_TEST_MYSQL_URL,')],
    ['a uri from a variable', GOOD.replace('{ ...TWIN.config,', '{ uri: U, ...TWIN.config,')],
    ['a hand-parsed URL', GOOD.replace('{ ...TWIN.config,', '{ port: new URL(U).port, ...TWIN.config,')],
    ['a 3306 default', GOOD.replace('{ ...TWIN.config,', '{ ...TWIN.config, port: Number(p) || 3306,')],
    ['a hook outside the suite', `${GOOD}\nafterAll(async () => { await pool.end(); });`],
    ['a describe outside the gate', `${GOOD}\ndescribe('y', () => {});`],
    ['the judgement inside a hook', GOOD.replace('const TWIN = checkTwinUrl', '  const TWIN = checkTwinUrl')],
    ['no helper', GOOD.replace("require('./helpers/twinUrl')", "require('./helpers/other')")],
    ['a second env read', `${GOOD}\nconst u = process.env.YC_TEST_MYSQL_URL;`],
    ['a 3306 run in the header', `/**\n *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3306/x_test npx jest\n */\n${GOOD}`],
    ['no connection from the config', GOOD.replace('...TWIN.config', 'host: H')],
    ['an ungated suite', GOOD.replace('const d = TWIN.ok ? describe : describe.skip;', 'const d = describe;')],
    ['a verdict not from checkTwinUrl', GOOD.replace('checkTwinUrl(process.env.YC_TEST_MYSQL_URL)', '{ ok: true, config: {} }')],
  ])('%s is refused', (_name, src) => {
    expect(shapeProblems(src)).not.toEqual([]);
  });
});
