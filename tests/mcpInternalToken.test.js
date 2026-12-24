/**
 * MCP OAuth P1b-5 — lib/mcpInternalToken.js: the staff token a connection's
 * own loopback read travels with (ref/MCP_OAUTH_DESIGN.md §4.2).
 *
 * It is the ONLY thing that signs the grant claim. What must hold: it is made
 * from a connection's identity and from nothing else, never carries `su`,
 * names the grant and its levels, lasts 120 seconds, is stamped with the
 * tenant, and cannot be made for anything that is not a live-looking
 * connection. That a staff gate then refuses what the rule refuses is
 * tests/mcpGrantRule.test.js; the whole path is tests/mcpGrantGate.test.js.
 *
 * Every name and id here is made up.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mcp-internal-token-test-secret';

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { mint, LIFE_SECONDS } = require('../lib/mcpInternalToken');
const rule = require('../lib/mcpGrantRule');
const tenantLib = require('../lib/tenant');

const TENANT = tenantLib.implicit();
const auth = (over = {}) => ({ type: 'jwt', userId: 7, username: 'staff.person', user_type: 1, user_auth: 'authorized', roles: ['staff', 'admin'], mcpGrant: { id: 42, clientId: 3, levels: ['read'] }, ...over });

describe('the internal token of a connection', () => {
  afterEach(() => { delete process.env.JWT_VERSION; });

  test('the person, the grant and its levels, 120 seconds, the tenant\'s stamp — and nothing else', () => {
    process.env.JWT_VERSION = '4';
    const claims = jwt.verify(mint(auth(), TENANT), process.env.JWT_SECRET, { audience: 'staff' });
    const stamped = require('../lib/tokenTenant').stamp({}, TENANT);
    expect(claims).toEqual({
      sub: 7, username: 'staff.person', user_type: 1, user_auth: 'authorized', aud: 'staff', roles: ['staff', 'admin'], ver: 4,
      mcp_grant: { id: 42, levels: ['read'] }, ...stamped, iat: claims.iat, exp: claims.exp,
    });
    expect([LIFE_SECONDS, claims.exp - claims.iat]).toEqual([120, 120]);
    expect(rule.grantFromPayload(claims)).toEqual({ id: 42, levels: ['read'] });   // what the staff gates read back
    expect(rule.isGrantPayload(claims)).toBe(true);
  });

  test('never the superuser role, whatever the identity it is handed says', () => {
    const claims = jwt.decode(mint(auth({ roles: ['it', 'su', 'staff', 'su'] }), TENANT));
    expect(claims.roles).toEqual(['it', 'staff']);
    expect(jwt.decode(mint(auth({ roles: 'su' }), TENANT)).roles).toEqual([]);
  });

  test.each([
    ['nothing', undefined],
    ['a staff login (no connection)', auth({ mcpGrant: undefined })],
    ['an identity that is not a staff one, grant or not', auth({ type: 'readonly_key' })],
    ['a grant with no id', auth({ mcpGrant: { levels: ['read'] } })],
    ['a grant id that is not a whole number', auth({ mcpGrant: { id: '42', levels: ['read'] } })],
    ['a grant id of 0', auth({ mcpGrant: { id: 0, levels: ['read'] } })],
    ['levels that are not a list', auth({ mcpGrant: { id: 42, levels: 'read' } })],
    ['a level nobody defined', auth({ mcpGrant: { id: 42, levels: ['read', 'root'] } })],
    ['no user', auth({ userId: undefined })],
    ['a user id that is text', auth({ userId: '7' })],
    ['user 0', auth({ userId: 0 })],
    ['a person who is not authorized', auth({ user_auth: 'disabled' })],
    ['a person with no authorization at all', auth({ user_auth: undefined })],
  ])('refuses %s', (_label, a) => {
    expect(() => mint(a, TENANT)).toThrow(TypeError);
  });

  test('refuses to sign for a tenant the registry does not know (lib/tokenTenant decides; never softened here)', () => {
    expect(() => mint(auth(), { id: 'zz-not-a-tenant' })).toThrow(TypeError);
    expect(() => mint(auth(), 'implicit')).toThrow(TypeError);
  });

  test('where it is used: one caller, and the token is handed to nothing but the loopback request (source)', () => {
    const root = path.join(__dirname, '..');
    const files = ['lib', 'routes', 'services', 'startup'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).filter((n) => String(n).endsWith('.js')).map((n) => `${d}/${n}`)).concat(['server.js']);
    const users = files.filter((f) => /require\([^)]*mcpInternalToken/.test(fs.readFileSync(path.join(root, f), 'utf8')));   // comments may name it; only a require can use it
    expect(users).toEqual(['services/mcp/grantTools.js']);
    const src = fs.readFileSync(path.join(root, 'services/mcp/grantTools.js'), 'utf8');
    expect((src.match(/\bmint\(/g) || []).length).toBe(1);
    expect(src).toMatch(/headers: \{ authorization: `Bearer \$\{mint\(ctx\.auth, ctx\.tenant\)\}`/);
    // the claim is signed nowhere else
    const signers = files.filter((f) => /mcp_grant\s*:\s*[{\w]/.test(fs.readFileSync(path.join(root, f), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '')));
    expect(signers).toEqual(['lib/mcpInternalToken.js']);
  });
});
