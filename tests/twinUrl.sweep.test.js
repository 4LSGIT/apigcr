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
 *     connection can be built from the raw URL — no `uri:` (bar one whose
 *     value is an http(s) string literal: a provider fixture's field), no
 *     `new URL(` (a stub that parses an http(s) URL uses the helper's
 *     httpUrl, which refuses any other protocol);
 *   - no hook outside the gated suite, and no describe or test outside it
 *     unless the line directly above it is DB_FREE (below) and its block —
 *     down to the next `});` at column 0 — names none of DB_TOUCH: no vetted
 *     config, no connection of its own, no environment, no raw-URL shape. That
 *     block runs in CI with no URL; a refused URL runs nothing that connects.
 *
 * EXEMPT: the twins not moved yet, each with the gate it has today (its
 * shape is re-derived from the source and must match) and, for a non-module
 * gate, why it was not moved mechanically. Moving one = delete its row;
 * strengthening a gate without moving it = change its row. Every row left is
 * `module`: none of them can dial 3306 or a portless URL. The classes,
 * weakest first (the hook classes have no rows left; a new twin written in
 * one of them has to be named here, or moved):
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
  'ctaTierComments.mysql.test.js': 'module',
  'followupsF3bComments.mysql.test.js': 'module',
  'followupsF3cShownComment.mysql.test.js': 'module',
  'followupsF4EventComments.mysql.test.js': 'module',
  'followupsF4bEventComments.mysql.test.js': 'module',
  'followupsT5ExpiryComments.mysql.test.js': 'module',
  'frontDoorScript.mysql.test.js': 'module',
  'hostsS4dPortalRoleComment.mysql.test.js': 'module',
  'hostsS5bCustomHostname.mysql.test.js': 'module',
  'hostsS5eAdoptedAt.mysql.test.js': 'module',
};
const CLASSES = ['hook-name', 'hook-name-3306', 'hook-port-local', 'hook-port', 'hook-script', 'module'];

const GATED = READERS.filter((f) => !Object.prototype.hasOwnProperty.call(EXEMPT, f));

/** The line directly above a describe / test a twin runs outside its gated suite. */
const DB_FREE = '// twin: db-free — runs with no URL; it builds no connection';
/** What such a block may not name: the vetted config, a connection, the environment, a raw-URL shape. */
const DB_TOUCH = /\bTWIN\.config\b|\bcreate(?:Pool|Connection)\(|\bgetConnection\(|\bprocess\.env\b|\buri\s*:|\bnew URL\(/;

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
  if (/\buri\s*:(?!\s*['"`]https?:\/\/)/.test(c)) problems.push('connects with `uri:` (the raw URL)');
  if (/\bnew URL\(/.test(c)) problems.push('parses a URL itself (`new URL(`)');
  if (/\|\|\s*3306\b/.test(c)) problems.push('defaults a port to 3306');
  if (!new RegExp(`\\b${v}\\.config\\b`).test(c)) problems.push(`never builds a connection from ${v}.config`);
  const lines = c.split('\n');
  const top = [];
  lines.forEach((l, i) => {
    if (!/^(describe|test|it|beforeAll|afterAll|beforeEach|afterEach)(\.\w+)?\(/.test(l)) return;
    if (!/^(describe|test|it)\(/.test(l) || lines[i - 1] !== DB_FREE) { top.push(l); return; }
    let j = i;
    if (!/\}\);\s*$/.test(l)) { j = i + 1; while (j < lines.length && !/^\}\);\s*$/.test(lines[j])) j++; }
    if (DB_TOUCH.test(lines.slice(i, j + 1).join('\n'))) problems.push(`a db-free block names the database or the URL: ${l.trim().slice(0, 60)}`);
  });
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
      'accountMailScrub.mysql.test.js', 'aiInbox.mysql.test.js', 'aiUserA2a.tasks.mysql.test.js', 'aiUserA2b.mysql.test.js', 'aiUserB1.mysql.test.js', 'aiUserB2.mysql.test.js', 'aiUserB2Comments.mysql.test.js', 'alertAutoSend.mysql.test.js', 'alertSinkOwner.mysql.test.js', 'apptBrandFollowsCase.mysql.test.js', 'auditLogCredHeaderScrub.mysql.test.js', 'auditShape.mysql.test.js', 'authResetHardening.mysql.test.js',
      'billingB1aSchema.mysql.test.js', 'billingClioImport.mysql.test.js', 'billingLedger.mysql.test.js', 'billingReader.mysql.test.js',
      'bookingRedirectColumn.mysql.test.js', 'bookingSlotsPerDayColumn.mysql.test.js', 'bookingSrcTag.mysql.test.js', 'brands.mysql.test.js',
      'brandsBr12.mysql.test.js', 'brandsBr13.mysql.test.js', 'brandsBr14a.mysql.test.js',
      'brandsBr14b.mysql.test.js', 'brandsBr15.mysql.test.js', 'brandsBr16.mysql.test.js', 'brandsBr2.mysql.test.js', 'brandsBr5a.mysql.test.js', 'brandsBr5b.mysql.test.js',
      'brandsBr6a.mysql.test.js', 'brandsBr6b.mysql.test.js', 'brandsBr6d.mysql.test.js',
      'brandsBr6dEngine.mysql.test.js', 'brandsBr7a.mysql.test.js', 'brandsBr7b.mysql.test.js',
      'brandsBr9a.mysql.test.js', 'brandsBr9c.mysql.test.js', 'campaignC1.mysql.test.js', 'campaignC2.mysql.test.js',
      'campaignC4.mysql.test.js', 'campaignC7.mysql.test.js', 'caseCaption.mysql.test.js',
      'caseyCardNames.mysql.test.js', 'caseyCards.mysql.test.js', 'caseyChats.mysql.test.js',
      'caseyNotes.mysql.test.js', 'caseyReview.mysql.test.js', 'caseyS6c.mysql.test.js',
      'caseySqlRead.account.mysql.test.js', 'caseySqlRead.mysql.test.js',
      'channelEveryone.mysql.test.js', 'channelEveryoneComment.mysql.test.js', 'checklistsItemsOrder.mysql.test.js',
      'clientUploadBatchFilesComment.mysql.test.js', 'clientUploadBatchService.mysql.test.js', 'closedDays.mysql.test.js', 'codeBox.mysql.test.js', 'codeBoxSnippetOpeners.mysql.test.js', 'codeBoxSnippets.mysql.test.js', 'codeRunConfirm.mysql.test.js', 'commTags.mysql.test.js', 'commTagsPhone.mysql.test.js', 'commsArchive.lockNames.mysql.test.js',
      'commsArchive.registry.mysql.test.js', 'commsArchive.s1b.mysql.test.js', 'commsArchive.s1c.mysql.test.js',
      'commsArchive.s4.mysql.test.js', 'commsArchive.s6.mysql.test.js', 'commsArchive.sweep.mysql.test.js',
      'commsArchiveCommon.rowOps.mysql.test.js', 'commsEval.mysql.test.js', 'commsNoTranscribe.mysql.test.js',
      'commsSummarize.audit.mysql.test.js', 'commsSummarize.mysql.test.js', 'commsTranscribe.migration.mysql.test.js',
      'commsTranscribe.mysql.test.js', 'consentCore.mysql.test.js', 'consentGapDeadlock.mysql.test.js',
      'consentReads.mysql.test.js', 'contactNameLookup.mysql.test.js', 'contactSingleNameMigrate.mysql.test.js', 'courtDocDigest.mysql.test.js', 'courtDocFiling.mysql.test.js',
      'courtExtract.dedupe.mysql.test.js', 'credentialsSystemOnly.mysql.test.js', 'dbLock.mysql.test.js', 'devToolsP1c2.mysql.test.js', 'devToolsP1c2b.mysql.test.js', 'emailAttachments.mysql.test.js',
      'emailDesigns.mysql.test.js', 'emailIngestSurrogate.mysql.test.js', 'emailSendGate.mysql.test.js', 'entitlements.mysql.test.js', 'firmDataClientText.mysql.test.js',
      'firmTimeSql.mysql.test.js',
      'followupActions.mysql.test.js', 'followupDigest.mysql.test.js', 'followupDigestButtons.mysql.test.js',
      'followupFlag.mysql.test.js', 'followupList.mysql.test.js', 'followupSweep.mysql.test.js',
      'followupTriage.mysql.test.js', 'followupsF0.mysql.test.js', 'followupsF1bSentBy.mysql.test.js',
      'followupsF3dButtonContext.mysql.test.js', 'formsDraftPrecondition.mysql.test.js',
      'formsSubmitDraft.mysql.test.js', 'frontDoorAccountProvision.mysql.test.js', 'hookExecutionsHeaderScrub.mysql.test.js', 'hookSpoolReplay.mysql.test.js',
      'hookTransformFailure.mysql.test.js', 'hostRoutes.mysql.test.js', 'hostsS3aMigrate.mysql.test.js', 'hostsTableCommentWriter.mysql.test.js',
      'ingestRuleChangeLog.mysql.test.js', 'intakeNameReview.mysql.test.js', 'issueReportRespond.mysql.test.js', 'issueReportsHeld.mysql.test.js',
      'keyDelegation.mysql.test.js', 'keyEditRenew.mysql.test.js', 'keyExpiry.mysql.test.js',
      'keyRenewalRequests.mysql.test.js', 'keyScopes.mysql.test.js', 'keySelfRevoke.mysql.test.js',
      'keyTasks.mysql.test.js', 'keyWhoami.mysql.test.js', 'launcherC3.mysql.test.js',
      'launcherL5.migration.mysql.test.js', 'launcherL5.pickers.mysql.test.js', 'leadSummary.mysql.test.js', 'leadsL1b.mysql.test.js', 'leadsL1c.mysql.test.js', 'leadsL2a.mysql.test.js', 'leadsL2b.mysql.test.js', 'leadsL2c.mysql.test.js', 'leadsL3a.mysql.test.js', 'leadsL3b.mysql.test.js', 'leadsL3c.mysql.test.js', 'leadsL3d.mysql.test.js', 'leadsL3d2.mysql.test.js',
      'leadsService.mysql.test.js', 'listSorting.mysql.test.js', 'logCommDate.mysql.test.js', 'loginLinkPasswordScrub.mysql.test.js',
      'mailEventIngest.mysql.test.js', 'mailProviderView.mysql.test.js', 'mailProviderWatch.mysql.test.js', 'mailSharedRead.mysql.test.js', 'mailboxAdd.mysql.test.js', 'mailboxContentKey.mysql.test.js', 'mailboxCreate.mysql.test.js', 'mailboxLogin.mysql.test.js', 'mailboxPassword.mysql.test.js', 'mailboxRepairShellRows.mysql.test.js', 'mailboxRetire.mysql.test.js',
      'mailboxS2.mysql.test.js', 'mailboxS2L.mysql.test.js', 'mailboxS2P.mysql.test.js', 'mailboxS3.mysql.test.js',
      'mailboxS3R.mysql.test.js', 'mailboxSendExtras.mysql.test.js', 'mcpActTools.mysql.test.js', 'mcpAudit.mysql.test.js', 'mcpDevLevel.mysql.test.js', 'mcpDevWarn.mysql.test.js', 'mcpDraftView.mysql.test.js', 'mcpDrafts.mysql.test.js', 'mcpGrantGate.mysql.test.js', 'mcpOauthAuthorize.mysql.test.js', 'mcpOauthP1a1Migrate.mysql.test.js', 'mcpOauthP1a4.mysql.test.js', 'mcpOauthTokens.mysql.test.js', 'mcpSnippetTools.mysql.test.js', 'migaduFk1.mysql.test.js', 'optout.mysql.test.js',
      'pageLandingSubmit.mysql.test.js', 'pagesHostPathDrop.mysql.test.js', 'paymentFailed.mysql.test.js', 'petitionIntake.mysql.test.js', 'phoneConsent.mysql.test.js',
      'phoneDelivery.mysql.test.js', 'phoneSPH.mysql.test.js', 'phoneSharedRead.mysql.test.js', 'requestIdempotency.mysql.test.js', 'roGrants.mysql.test.js',
      'schemaDrift.mysql.test.js', 'secretsAtRest.mysql.test.js', 'sendGate.mysql.test.js', 'senderOwnership.mysql.test.js', 'senderUsage.mysql.test.js', 'sensitiveTier.mysql.test.js', 'sequences.enrollHardening.mysql.test.js',
      'sequences.expectedBase.mysql.test.js', 'sharedValues.mysql.test.js', 'staffName.mysql.test.js', 'storageReplay.mysql.test.js',
      'storageSeamD1fStorageFunctions.mysql.test.js', 'storageSeamD5c2bPathBinding.mysql.test.js', 'storageSeamD5c2cKeyUpload.mysql.test.js', 'storageSeamD5c2dClientUpload.mysql.test.js', 'storageSeamD5c2e1Registry.mysql.test.js', 'storageSeamD5c2e2Refile.mysql.test.js', 'storageSeamD5c2e3CourtFiling.mysql.test.js', 'storageSeamD5c2e4Functions.mysql.test.js', 'systemAlertsSendToOperator.mysql.test.js', 'systemAlertsSentToOperatorComments.mysql.test.js', 'taskEmailMode.mysql.test.js', 'taskOrigin.mysql.test.js', 'tasksEmailLink.mysql.test.js', 'tenantAlertMail.mysql.test.js', 'tenantDocBucket.mysql.test.js', 'tenantIsolation.mysql.test.js', 'tenantMigrate.mysql.test.js', 'tenantNoticeReadiness.mysql.test.js', 'tenantOperatorLogin.mysql.test.js', 'tenantOverview.mysql.test.js', 'tenantPools.mysql.test.js', 'tenantProvisioning.mysql.test.js', 'tenantRenumber.mysql.test.js', 'tenantStarter.mysql.test.js', 'tenantStorageBuckets.mysql.test.js', 'tenantTemplateFidelity.mysql.test.js', 'uiConfig.mysql.test.js',
      'uiConfigS32.mysql.test.js', 'uiConfigS4a.mysql.test.js', 'uiConfigS5a.mysql.test.js',
      'uiConfigS6c.mysql.test.js', 'uiCustomS5e.mysql.test.js', 'uiCustomS5e3.mysql.test.js',
      'unsubService.mysql.test.js', 'userKind.mysql.test.js', 'userRecoveryPending.mysql.test.js', 'userSecrets.mysql.test.js', 'usersCredentialColumnsDrop.mysql.test.js', 'usersPasswordColumnDrop.mysql.test.js', 'usersPasswordVersionAdd.mysql.test.js', 'usersRecoveryEmailAdd.mysql.test.js', 'videoService.mysql.test.js', 'ycMasterCreate.mysql.test.js', 'yisramailC1Migrate.mysql.test.js',
      'yisramailC2Migrate.mysql.test.js', 'yisramailC3Migrate.mysql.test.js', 'yisramailT1Migrate.mysql.test.js',
      'yisramailT2Migrate.mysql.test.js',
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

  const PURE = `${DB_FREE}\ndescribe('pure', () => {\n  test('t', () => { expect(f('https://x')).toBe(1); });\n});`;
  test('the good shape passes', () => expect(shapeProblems(GOOD)).toEqual([]));
  test('a db-free describe or test under its marker passes, as does an https fixture `uri:`', () => {
    expect(shapeProblems(`${GOOD}\n${PURE}`)).toEqual([]);
    expect(shapeProblems(`${PURE}\n${GOOD}`)).toEqual([]);
    expect(shapeProblems(`${GOOD}\n${DB_FREE}\ntest('one line', () => { expect(1).toBe(1); });`)).toEqual([]);
    expect(shapeProblems(GOOD.replace("console.warn('refused');", "const fx = { uri: 'https://platform.example/x', b: { uri: `https://m.example/${1}` } };"))).toEqual([]);
  });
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
    ['a mysql URL as a `uri:` literal', GOOD.replace('{ ...TWIN.config,', "{ uri: 'mysql://root@127.0.0.1:3379/x_test', ...TWIN.config,")],
    ['a db-free marker with a blank line under it', `${GOOD}\n${DB_FREE}\n\ndescribe('y', () => {});`],
    ['a db-free marker over a hook', `${GOOD}\n${DB_FREE}\nafterAll(async () => { await pool.end(); });`],
    ['a db-free marker over describe.each', `${GOOD}\n${DB_FREE}\ndescribe.each([1])('y %s', () => {});`],
    ['a db-free block on the vetted config', `${GOOD}\n${DB_FREE}\ndescribe('y', () => {\n  test('t', async () => { c = await mysql.createConnection({ ...TWIN.config }); });\n});`],
    ['a db-free block with a connection of its own', `${GOOD}\n${DB_FREE}\ndescribe('y', () => {\n  beforeAll(() => { p = mysql.createPool({ host: '127.0.0.1' }); });\n});`],
    ['a db-free block taking a pooled connection', `${GOOD}\n${DB_FREE}\ntest('t', async () => { await p.getConnection(); });`],
    ['a db-free block reading the environment', `${GOOD}\n${DB_FREE}\ndescribe('y', () => {\n  const u = process.env.OTHER_URL;\n});`],
    ['a db-free block parsing a URL', `${GOOD}\n${DB_FREE}\ndescribe('y', () => {\n  const u = new URL(x);\n});`],
    ['a db-free block that never closes (it runs into the suite)', GOOD.replace('const d = TWIN.ok', `${DB_FREE}\ndescribe('y', () => {\nconst d = TWIN.ok`)],
  ])('%s is refused', (_name, src) => {
    expect(shapeProblems(src)).not.toEqual([]);
  });
});
