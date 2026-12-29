// tests/mailProvider.reach.test.js
//
/**
 * Who can reach the mail provider's admin API. A driver call changes a
 * mailbox's logins or its password, or makes a mailbox, so it stays behind the two
 * signed-in routes of routes/api.mailboxes.js and the superuser's two in
 * routes/api.mailProvider.js, with what arrives at the provider (setReceiving) beside the first; the driver's three lists show every
 * address on the account, so they stay behind that file's
 * superuser routes and inside the watch the error sweep runs
 * (services/mailProviderWatchService.js). No workflow function, CTA link or Casey tool may
 * load a driver, the login service, the view service or the watch.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, out);
    else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out;
}
const FILES = [...['lib', 'routes', 'services', 'startup'].flatMap((d) => walk(d)), 'server.js'];
const requirers = (re) => FILES.filter((f) => re.test(fs.readFileSync(path.join(ROOT, f), 'utf8'))).sort();

test('the driver files are required by the seam alone, the seam by four', () => {
  expect(requirers(/require\([^)]*migaduDriver['"]\)/)).toEqual(['services/mailProvider/index.js']);
  expect(requirers(/require\([^)]*providerCommon['"]\)/)).toEqual(['services/mailProvider/migaduDriver.js', 'services/mailProviderViewService.js', 'services/mailProviderWatchService.js']);
  expect(requirers(/require\([^)]*mailProvider(\/index(\.js)?)?['"]\)/)).toEqual(['services/mailProviderViewService.js', 'services/mailProviderWatchService.js', 'services/mailboxLoginService.js', 'services/mailboxService.js']);
});

test('mailboxService takes only the computed read from the seam, never a driver', () => {
  const src = fs.readFileSync(path.join(ROOT, 'services/mailboxService.js'), 'utf8');
  expect(src).toContain("const { loginState } = require('./mailProvider');");
  expect(src).not.toMatch(/driverForMailbox|ensureLogin|removeLogin|listLogins|setMailboxPassword|setMailboxReceiving/);
});

test('the view service calls the driver\'s three lists and its DNS checks, nothing else of it; one route file and the watch require it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'services/mailProviderViewService.js'), 'utf8');
  const code = src.slice(src.indexOf("'use strict'"));
  expect([...new Set([...code.matchAll(/\bdriver\.(\w+)/g)].map((m) => m[1]))].sort()).toEqual(['domainChecks', 'label', 'listAliases', 'listDomains', 'listMailboxes']);
  expect(code).not.toMatch(/ensureLogin|removeLogin|listLogins|setMailboxPassword|setMailboxReceiving|createMailbox|getMailbox|driver\[|\b(INSERT|UPDATE|DELETE|REPLACE)\b/);
  expect(requirers(/require\([^)]*mailProviderViewService['"]\)/)).toEqual(['routes/api.mailProvider.js', 'services/mailProviderWatchService.js']);
  expect(FILES.filter((f) => /\.listAliases\(/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual(['services/mailProviderViewService.js', 'services/mailboxLoginService.js']);
  // The login service asks before it adds or creates a mailbox.
  expect(FILES.filter((f) => /\.listMailboxes\(/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual(['services/mailProviderViewService.js', 'services/mailboxLoginService.js']);
  expect(FILES.filter((f) => /\.(listDomains|domainChecks)\(/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual(['services/mailProviderViewService.js', 'services/mailProviderWatchService.js', 'services/mailboxLoginService.js']);
});

test('the watch only reads the provider: three of the driver\'s reads and the view\'s line-up; the error sweep alone runs it', () => {
  const src = fs.readFileSync(path.join(ROOT, 'services/mailProviderWatchService.js'), 'utf8');
  const code = src.slice(src.indexOf("'use strict'"));
  expect([...new Set([...code.matchAll(/\bdriver\.(\w+)/g)].map((m) => m[1]))].sort()).toEqual(['domainChecks', 'getMailbox', 'label', 'listDomains']);
  expect(code).not.toMatch(/ensureLogin|removeLogin|listLogins|setMailboxPassword|setMailboxReceiving|createMailbox|driver\[|fetch\(/);
  expect(code).toContain("const { lineUp } = require('./mailProviderViewService');");
  expect(requirers(/require\([^)]*mailProviderWatchService['"]\)/)).toEqual(['lib/alerting.js']);
  expect(FILES.filter((f) => /\.getMailbox\(/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual(['services/mailProviderWatchService.js', 'services/mailboxLoginService.js']);
  // Its own row: nothing else names it, so no writer can undo it (settingsRegistry: the entry that registers it).
  expect(FILES.filter((f) => /mail_provider_watch_state/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual(['lib/settingsRegistry.js', 'services/mailProviderWatchService.js']);
});

test('the login service is required by its two routes files alone; each act has one route', () => {
  expect(requirers(/require\([^)]*mailboxLoginService['"]\)/).sort()).toEqual(['routes/api.mailProvider.js', 'routes/api.mailboxes.js']);
  const named = (re) => FILES.filter((f) => re.test(fs.readFileSync(path.join(ROOT, f), 'utf8'))).sort();
  expect(named(/addProviderMailbox/)).toEqual(['routes/api.mailProvider.js', 'services/mailboxLoginService.js']);
  expect(named(/createProviderMailbox/)).toEqual(['routes/api.mailProvider.js', 'services/mailboxLoginService.js']);
  expect(named(/adoptProviderLogin/)).toEqual(['routes/api.mailboxes.js', 'services/mailboxLoginService.js']);
});

test('a mailbox is made in one place, by the login service', () => {
  const named = (re) => FILES.filter((f) => re.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  expect(named(/(?<!mailboxService|svc)\.createMailbox\(/)).toEqual(['services/mailboxLoginService.js']);
  expect(fs.readFileSync(path.join(ROOT, 'services/mailboxLoginService.js'), 'utf8').split('driver.createMailbox(')).toHaveLength(2);
});

test('the password method is called by the login service alone: a change, and a create whose answer was lost; its act by one route', () => {
  const named = (re) => FILES.filter((f) => re.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  expect(named(/\.setMailboxPassword\(/)).toEqual(['services/mailboxLoginService.js']);
  expect(fs.readFileSync(path.join(ROOT, 'services/mailboxLoginService.js'), 'utf8').split('.setMailboxPassword(')).toHaveLength(3);
  expect(named(/changeProviderPassword/).sort()).toEqual(['routes/api.mailboxes.js', 'services/mailboxLoginService.js']);
});

test('what arrives at the provider is changed by the login service alone, in one place, behind one route file; the retire service asks the provider nothing', () => {
  const named = (re) => FILES.filter((f) => re.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  expect(named(/\.setMailboxReceiving\(/)).toEqual(['services/mailboxLoginService.js']);
  expect(fs.readFileSync(path.join(ROOT, 'services/mailboxLoginService.js'), 'utf8').split('.setMailboxReceiving(')).toHaveLength(2);
  expect(named(/\b(setReceiving|providerReceiving)\(/).sort()).toEqual(['routes/api.mailboxes.js', 'services/mailboxLoginService.js']);
  expect(fs.readFileSync(path.join(ROOT, 'services/mailboxRetireService.js'), 'utf8')).not.toMatch(/require\([^)]*(mailProvider|mailboxLoginService)/);
});

test('nothing an automation, CTA link or Casey runs names the provider', () => {
  const near = FILES.filter((f) => /^(lib\/internal_functions|services\/casey|services\/mcp)\//.test(f));
  expect(near.length).toBeGreaterThan(20);
  expect(near.filter((f) => /mailProvider|mail-provider|mailboxLoginService|adoptProviderLogin|addProviderMailbox|createProviderMailbox|changeProviderPassword|setMailboxPassword|setMailboxReceiving|setReceiving|providerReceiving|provider-password|provider-receive|provider-stop-receiving|api\.migadu/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual([]);
});
