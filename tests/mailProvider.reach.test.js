// tests/mailProvider.reach.test.js
//
/**
 * Who can reach the mail provider's admin API. A driver call changes a
 * mailbox's logins or its password, so it stays behind the two signed-in
 * routes of routes/api.mailboxes.js: no workflow
 * function, CTA link or Casey tool may load a driver or the login service.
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

test('the driver files are required by the seam alone, the seam by two services', () => {
  expect(requirers(/require\([^)]*migaduDriver['"]\)/)).toEqual(['services/mailProvider/index.js']);
  expect(requirers(/require\([^)]*providerCommon['"]\)/)).toEqual(['services/mailProvider/migaduDriver.js']);
  expect(requirers(/require\([^)]*mailProvider(\/index(\.js)?)?['"]\)/)).toEqual(['services/mailboxLoginService.js', 'services/mailboxService.js']);
});

test('mailboxService takes only the computed read from the seam, never a driver', () => {
  const src = fs.readFileSync(path.join(ROOT, 'services/mailboxService.js'), 'utf8');
  expect(src).toContain("const { loginState } = require('./mailProvider');");
  expect(src).not.toMatch(/driverForMailbox|ensureLogin|removeLogin|listLogins|setMailboxPassword/);
});

test('the login service is required by its routes\' file alone', () => {
  expect(requirers(/require\([^)]*mailboxLoginService['"]\)/)).toEqual(['routes/api.mailboxes.js']);
});

test('the password method is called once, by the login service; its act by one route', () => {
  const named = (re) => FILES.filter((f) => re.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  expect(named(/\.setMailboxPassword\(/)).toEqual(['services/mailboxLoginService.js']);
  expect(fs.readFileSync(path.join(ROOT, 'services/mailboxLoginService.js'), 'utf8').split('.setMailboxPassword(')).toHaveLength(2);
  expect(named(/changeProviderPassword/).sort()).toEqual(['routes/api.mailboxes.js', 'services/mailboxLoginService.js']);
});

test('nothing an automation, CTA link or Casey runs names the provider', () => {
  const near = FILES.filter((f) => /^(lib\/internal_functions|services\/casey|services\/mcp)\//.test(f));
  expect(near.length).toBeGreaterThan(20);
  expect(near.filter((f) => /mailProvider|mailboxLoginService|adoptProviderLogin|changeProviderPassword|setMailboxPassword|provider-password|api\.migadu/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual([]);
});
