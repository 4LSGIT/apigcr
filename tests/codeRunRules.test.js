// tests/codeRunRules.test.js
//
// lib/codeRunRules.js — what a sealed code run may never call, and the one
// spelling a path is judged in. Pure tables: every never-allowed family, every
// spelling trick, and the routes that must stay open (the superuser database
// console above all — its gate is the password prompt, not this list).

'use strict';

const rules = require('../lib/codeRunRules');

describe('never-allowed routes', () => {
  test.each([
    ['POST', '/login', 'sign-in'],
    ['GET', '/auth/validate', 'sign-in'],
    ['POST', '/auth/forgot-password', 'sign-in'],
    ['POST', '/auth/reset-password', 'sign-in'],
    ['GET', '/auth/oauth/callback', 'sign-in'],
    ['GET', '/auth', 'sign-in'],
    ['POST', '/api/auth/change-password', 'own-account'],
    ['POST', '/api/auth/update-profile', 'own-account'],
    ['GET', '/api/auth/recovery-email', 'own-account'],
    ['POST', '/api/auth/recovery-email/confirm', 'own-account'],
    ['POST', '/admin/elevate', 'step-up'],
    ['GET', '/api/impersonation/users', 'view-as'],
    ['POST', '/api/impersonation/users/4/start', 'view-as'],
    ['POST', '/api/impersonation/mode', 'view-as'],
    ['GET', '/oauth/authorize', 'ai-connector'],
    ['POST', '/oauth/token', 'ai-connector'],
    ['POST', '/api/mcp-oauth/consent', 'ai-connector'],
    ['GET', '/api/mcp-oauth/connections', 'ai-connector'],
    ['GET', '/.well-known/oauth-authorization-server', 'ai-connector'],
    ['POST', '/api/code-box/runs', 'code-runs'],
    ['POST', '/api/code-box/runs/7/finish', 'code-runs'],
    // filed snippets (S2b): a run cannot read, discard or start one
    ['GET', '/api/code-box/snippets/5', 'code-runs'],
    ['POST', '/api/code-box/snippets/5/withdraw', 'code-runs'],
    ['GET', '/API/Code-Box/Snippets/5/', 'code-runs'],
    ['GET', '/api/code-box/snippets', 'code-runs'],
    ['GET', '/code-box/frame', 'code-runs'],
    ['GET', '/api/mcp-drafts/5', 'message-drafts'],
    ['POST', '/api/mcp-drafts/5/who', 'message-drafts'],
    ['POST', '/api/mcp-drafts/5/sending', 'message-drafts'],
    ['POST', '/api/mcp-drafts/5/discard', 'message-drafts'],
    ['POST', '/api/mcp-drafts/5/sent', 'message-drafts'],
    ['GET', '/api/ai-inbox', 'ai-inbox'],
    ['GET', '/api/ai-inbox/new', 'ai-inbox'],
    ['POST', '/api/ai-inbox/noticed', 'ai-inbox'],
    ['POST', '/api/ai-inbox/flag', 'ai-inbox'],
    ['POST', '/API/AI-Inbox/Flag/', 'ai-inbox'],
    ['POST', '/api/readonly-keys', 'keys'],
    ['GET', '/api/readonly-keys', 'keys'],
    ['POST', '/api/readonly-keys/3/renew', 'keys'],
    ['POST', '/api/readonly-keys/renewal-requests/3/approve', 'keys'],
    ['POST', '/api/readonly-keys/children', 'keys'],
    ['POST', '/api/api-keys', 'keys'],
    ['POST', '/api/api-keys/rotate-internal', 'keys'],
    ['GET', '/api/api-keys', 'keys'],
    ['POST', '/api/admin/users', 'logins'],
    ['POST', '/api/admin/users/3/set-password', 'logins'],
    ['PATCH', '/api/admin/users/3', 'logins'],
    ['GET', '/api/credentials/5/reveal', 'secrets'],
    ['GET', '/api/email-credentials/5/reveal', 'secrets'],
    ['POST', '/api/credentials/5/authorize', 'secrets'],
    ['POST', '/api/credentials/5/refresh', 'secrets'],
    ['POST', '/api/mailboxes/2/provider-login', 'secrets'],
    ['POST', '/api/mailboxes/2/provider-password', 'secrets'],
    ['POST', '/api/mailboxes/2/provider-stop-receiving', 'mail-host'],
    ['POST', '/api/mailboxes/2/provider-receive', 'mail-host'],
    ['POST', '/api/mail-provider/domains/example.test/mailboxes/info/add', 'secrets'],
    ['POST', '/api/mail-provider/mailboxes', 'secrets'],
    ['GET', '/clio-code', 'secrets'],
    ['POST', '/api/cta', 'links'],
    ['POST', '/workflows/test-step', 'outside-call'],
    ['POST', '/admin/api-tester/send-request', 'outside-call'],
    ['POST', '/admin/api-tester/saved/3/run', 'outside-call'],
    ['GET', '/admin/api-tester/history', 'outside-call'],
    ['POST', '/internal/mms/send', 'outside-call'],
    ['POST', '/internal/email/send', 'outside-call'],
    ['POST', '/internal/email-test/send', 'outside-call'],
    ['POST', '/api/campaigns/test-send', 'outside-call'],
    ['POST', '/api/pdf/parse', 'outside-call'],
    ['POST', '/api/esign/inline-images', 'outside-call'],
    ['POST', '/api/dropbox/save-url', 'outside-call'],
    ['POST', '/api/ai/file', 'outside-call'],
    ['POST', '/api/court/free-look', 'outside-call'],
    ['POST', '/api/casey/turn', 'outside-call'],
    ['POST', '/api/casey/tools/api_get', 'outside-call'],
    ['GET', '/api/casey', 'outside-call'],
  ])('%s %s is refused (%s)', (method, path, rule) => {
    expect(rules.judge(method, path)).toEqual({ ok: false, rule, message: rules.FIXED });
  });

  test('the refusal is one fixed sentence that names no route', () => {
    expect(rules.FIXED).toBe('A sealed code run may not call this route.');
  });
});

describe('every spelling Express would dispatch to a listed route is refused', () => {
  test.each([
    ['another case', '/API/Auth/Change-Password', 'own-account'],
    ['another case, one letter', '/logiN', 'sign-in'],
    ['a trailing slash', '/login/', 'sign-in'],
    ['a trailing slash on a family', '/api/readonly-keys/', 'keys'],
    ['several trailing slashes are a doubled slash', '/login//', 'path'],
    ['an encoded letter', '/%61uth/validate', 'sign-in'],
    ['an encoded letter, upper hex', '/api/%41uth/change-password', 'own-account'],
    ['an encoded slash', '/api%2Fauth/change-password', 'path'],
    ['an encoded slash, lower hex', '/api/readonly-keys%2fchildren', 'path'],
    ['an encoded backslash', '/api%5Cauth', 'path'],
    ['an encoded dot', '/api/%2e%2e/auth/validate', 'path'],
    ['an encoded dot inside a segment (no reading needs it)', '/api/cases/a%2eb', 'path'],
    ['an encoded dot, upper hex, beside a real one', '/api/cases/.%2E', 'path'],
    ['a doubly encoded slash', '/api%252Fauth', 'path'],
    ['a NUL', '/login%00', 'path'],
    ['a dot segment', '/api/cases/../auth/change-password', 'path'],
    ['a single-dot segment', '/api/./auth/change-password', 'path'],
    ['a trailing dot segment', '/api/auth/..', 'path'],
    ['a doubled slash', '/api//auth/change-password', 'path'],
    ['a leading doubled slash', '//auth/validate', 'path'],
    ['a backslash', '/api\\auth\\change-password', 'path'],
    ['a tab', '/log\tin', 'path'],
    ['a newline', '/login\n', 'path'],
    ['a query string left on', '/login?x=1', 'path'],
    ['a fragment', '/login#x', 'path'],
    ['a broken percent', '/api/cases/%zz', 'path'],
    ['a lone percent', '/api/cases/50%', 'path'],
    ['not root-relative', 'login', 'path'],
    ['an absolute URL', 'https://app.example/login', 'path'],
    ['empty', '', 'path'],
  ])('%s', (_what, path, rule) => {
    expect(rules.judge('POST', path)).toMatchObject({ ok: false, rule });
  });

  test.each([[undefined], [null], [5], [['/login']], [{ toString: () => '/api/cases' }]])('a path that is not text (%p) is refused', (p) => {
    expect(rules.judge('GET', p)).toMatchObject({ ok: false, rule: 'path' });
  });

  test('a path longer than the cap is refused', () => {
    expect(rules.judge('GET', '/api/' + 'a'.repeat(rules.PATH_MAX))).toMatchObject({ ok: false, rule: 'path' });
    expect(rules.judge('GET', '/api/' + 'a'.repeat(rules.PATH_MAX - 5)).ok).toBe(true);
  });

  test.each([['HEAD'], ['OPTIONS'], ['TRACE'], ['CONNECT'], [''], [undefined], [['GET']], [5]])('method %p is refused', (m) => {
    expect(rules.judge(m, '/api/cases')).toMatchObject({ ok: false, rule: 'method' });
  });

  test('a method is read in any case', () => {
    expect(rules.judge('post', '/login')).toMatchObject({ ok: false, rule: 'sign-in' });
    expect(rules.judge('get', '/api/cases').ok).toBe(true);
  });
});

describe('what stays open', () => {
  test.each([
    ['POST', '/admin/db/query'],            // the superuser database console: the password prompt is its gate
    ['POST', '/admin/db/batch'],
    ['POST', '/workflows/12/start'],        // a stored workflow; only the step tester is refused
    ['GET', '/workflows/test-steps'],
    ['POST', '/api/mail/send'],             // sends are open: attachments there are stored documents
    ['POST', '/api/campaigns/preview'],
    ['POST', '/api/dropbox/save-url-status'],
    ['GET', '/api/mail-provider/domains/example.test/mailboxes'],   // listing a domain's mailboxes makes no login
    ['GET', '/api/caseys'],                                          // a neighbour by prefix only
    ['GET', '/api/court/free-looks'],
    ['GET', '/internal/email-test/credentials'],
    ['POST', '/scheduled-jobs'],
    ['POST', '/api/hooks'],
    ['GET', '/api/cases/12'],
    ['PATCH', '/api/contacts/5'],
    ['DELETE', '/api/tasks/9'],
    ['GET', '/api/users/me'],
    ['GET', '/api/users'],
    ['GET', '/api/credentials'],            // the list; a reveal is refused
    ['POST', '/api/credentials/5/revoke'],
    ['GET', '/api/cta'],                    // only the mint (POST /api/cta) is refused
    ['POST', '/api/cta/3/send'],
    ['PUT', '/api/app-settings/some_key'],
    ['GET', '/api/authors'],                // not the /api/auth family
    ['GET', '/authz'],                      // not the /auth family
    ['GET', '/api/admin/userstats'],        // not the /api/admin/users family
    ['GET', '/api/code-boxes'],
    ['POST', '/internal/sms/send'],
    ['GET', '/api/scratch/fred/a%20key'],   // an ordinary escape in a segment
  ])('%s %s', (method, path) => {
    expect(rules.judge(method, path).ok).toBe(true);
  });

  test('the path handed back is the one spelling: decoded, lower case, no trailing slash', () => {
    expect(rules.judge('GET', '/API/Cases/12/')).toEqual({ ok: true, path: '/api/cases/12', plain: true });
    // `plain`: was the path sent with no percent-escape (only then may the ordinary list be read for it)
    expect(rules.judge('GET', '/api/c%61ses/12')).toEqual({ ok: true, path: '/api/cases/12', plain: false });
    expect(rules.judge('POST', '/api/scratch/fred/a%20Key')).toEqual({ ok: true, path: '/api/scratch/fred/a key', plain: false });
    expect(rules.normalisePath('/api/scratch/fred/a%20Key')).toEqual({ ok: true, path: '/api/scratch/fred/a key' });
    expect(rules.normalisePath('/')).toEqual({ ok: true, path: '/' });
  });

  test('the list is exactly these rule names (a change is a deliberate review)', () => {
    expect(rules.RULES.map((r) => r.name)).toEqual([
      'sign-in', 'sign-in', 'own-account', 'step-up', 'view-as', 'ai-connector', 'ai-connector', 'ai-connector',
      'code-runs', 'code-runs', 'message-drafts', 'ai-inbox', 'keys', 'keys', 'logins', 'secrets', 'secrets', 'mail-host', 'secrets', 'secrets', 'secrets', 'links',
      'outside-call', 'outside-call', 'outside-call', 'outside-call', 'outside-call', 'outside-call', 'outside-call', 'outside-call',
      'outside-call', 'outside-call',
    ]);
    expect(rules.HEADER).toBe('x-yc-code-run');
    expect(rules.METHODS).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
  });
});
