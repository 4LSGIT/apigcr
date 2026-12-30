// tests/tenantProvisioning.rules.test.js
//
/**
 * Tenancy T8e, without a database: the request rules of
 * services/platform/provisionTenant.js against the registry loader's own
 * (lib/tenant.js apply() — a row provisioning accepts must be a row a load
 * accepts, and the reverse), the command line's argument reading, the report
 * grant script's options, and the ledger's DDL against its filed record.
 * The engine side is tests/tenantProvisioning.mysql.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');

describe('validateRequest and lib/tenant.js apply() judge a row alike', () => {
  const ZONE = 'platform.example.test';
  const GOOD = { slug: 'acme', dbName: 'yc_acme', host: 'acme.platform.example.test', role: 'app' };
  const SAMPLES = [
    ['a good row', {}],
    ['slug: one character', { slug: 'a' }],
    ['slug: 63 characters', { slug: 'a'.repeat(63) }],
    ['slug: 64 characters', { slug: 'a'.repeat(64) }],
    ['slug: upper case', { slug: 'Acme' }],
    ['slug: an underscore', { slug: 'ac_me' }],
    ['slug: starts with a hyphen', { slug: '-acme' }],
    ['slug: a dot', { slug: 'ac.me' }],
    ['slug: empty', { slug: '' }],
    ['slug: reserved www', { slug: 'www' }],
    ['slug: reserved admin', { slug: 'admin' }],
    ['slug: reserved autoconfig', { slug: 'autoconfig' }],
    // T8d-5: `<slug>-portal.<zone>` is a tenant's client portal, so no slug ends `-portal`
    ['slug: ends -portal', { slug: 'acme-portal' }],
    ['slug: ends -portal twice', { slug: 'a-portal-portal' }],
    ['slug: -portal in the middle', { slug: 'acme-portal-east' }],
    ['slug: ends portal with no hyphen', { slug: 'acmeportal' }],
    ['slug: ends -portals', { slug: 'acme-portals' }],
    ['db: 32 characters', { dbName: 'a'.repeat(32) }],
    ['db: 33 characters', { dbName: 'a'.repeat(33) }],
    ['db: upper case', { dbName: 'Yc_acme' }],
    ['db: a hyphen', { dbName: 'yc-acme' }],
    ['db: a colon', { dbName: 'yc:acme' }],
    ['db: empty', { dbName: '' }],
    ['host: a port', { host: 'acme.example.test:8443' }],
    ['host: upper case', { host: 'Acme.example.test' }],
    ['host: one label', { host: 'localhost' }],
    ['host: an IP address', { host: '10.0.0.7' }],
    ['host: a trailing dot', { host: 'acme.example.test.' }],
    ['host: a scheme', { host: 'https://acme.example.test' }],
    ['host: a custom domain', { host: 'office.example.test' }],
    ['role: unknown', { role: 'weird' }],
    ['role: portal', { role: 'portal' }],
  ];

  test.each(SAMPLES)('%s', (_name, change) => {
    const row = { ...GOOD, ...change };
    // the loader, on a fresh registry: tenant 1 and this row as tenant 2
    jest.resetModules();
    const saved = process.env.database;
    delete process.env.database;
    let accepted;
    try {
      const port = require('../lib/tenant').claimRegistry();
      const r = port.apply({
        tenants: [{ id: 1, slug: '4lsg', db_name: 'yc_one', status: 'active', credential_ref: null }, { id: 2, slug: row.slug, db_name: row.dbName, status: 'provisioning', credential_ref: null }],
        hosts: [{ hostname: row.host, tenant_id: 2, role: row.role, kind: 'custom', status: 'pending' }],
      });
      accepted = r.quarantined.length === 0;
    } catch (err) {
      if (err.code !== 'TENANT_REGISTRY_REFUSED') throw err;
      accepted = false;
    } finally {
      if (saved === undefined) delete process.env.database; else process.env.database = saved;
    }
    const { validateRequest } = require('../services/platform/provisionTenant');
    // an app host is always present, so the "needs an app host" rule (provisioning's own) never decides
    const hosts = [{ hostname: row.host, role: row.role }];
    if (row.role !== 'app') hosts.push({ hostname: 'app.acme.example.test', role: 'app' });
    const v = validateRequest({ slug: row.slug, dbName: row.dbName, hosts, timezone: 'America/Chicago' }, { platformZone: ZONE });
    expect(v.problems.length === 0).toBe(accepted);
    expect(v.request === null).toBe(!accepted);
  });

  // T8d-5: each tenant's client portal is `<slug>-portal.<platform zone>`.
  test('a slug ending -portal is refused by name; a reserved word keeps its own message; near-misses pass', () => {
    jest.resetModules();
    const { validateRequest } = require('../services/platform/provisionTenant');
    const ask = (slug) => validateRequest({ slug, dbName: 'yc_acme', hosts: [{ hostname: 'acme.platform.example.test', role: 'app' }], timezone: 'America/Chicago' }, { platformZone: ZONE });
    const v = ask('acme-portal');
    expect(v.request).toBeNull();
    expect(v.problems).toEqual(['the slug "acme-portal" ends in "-portal": on the platform\'s zone that name is a tenant\'s client portal (<slug>-portal), never a tenant\'s own name — choose a slug that does not end so']);
    expect(ask('x-portal-portal').problems).toHaveLength(1);
    expect(ask('portal').problems).toEqual(['the slug "portal" is reserved (lib/tenant.js RESERVED_SLUGS)']);
    for (const ok of ['acme-portals', 'acmeportal', 'portal-acme', 'acme-portal-east', 'demo', '4lsg']) expect([ok, ask(ok).problems]).toEqual([ok, []]);
  });

  test('it reads the loader\'s own rule objects, not copies', () => {
    jest.resetModules();
    const tenant = require('../lib/tenant');
    expect(Object.keys(tenant.rules).sort()).toEqual(['BUCKET_KINDS', 'BUCKET_NAME_MAX', 'BUCKET_NAME_RE', 'DB_NAME_MAX', 'DB_NAME_RE', 'HOST_KINDS', 'HOST_RE', 'HOST_ROLES', 'HOST_STATUSES', 'IMPLICIT_ID', 'LIVE_STATUSES', 'PLATFORM_ID', 'PLATFORM_SLUG', 'RESERVED_SLUGS', 'RESERVED_SLUG_SUFFIX', 'SLUG_RE', 'STATUSES', 'isBucketName', 'isReservedSlug']);
    expect(Object.isFrozen(tenant.rules)).toBe(true);
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'platform', 'provisionTenant.js'), 'utf8');
    // no rule is spelt again in the service: no slug / schema / host pattern of its own
    expect(src).not.toMatch(/\[a-z0-9\]\[a-z0-9-\]/);
    expect(src).not.toMatch(/RESERVED_SLUGS\s*=/);
    expect(src.match(/rules\.(SLUG_RE|DB_NAME_RE|DB_NAME_MAX|HOST_RE|HOST_ROLES|RESERVED_SLUGS|IMPLICIT_ID)/g).length).toBeGreaterThan(8);
  });

  test('a zone provisioning accepts is a zone lib/firmTime.js accepts — or the tenant would be seeded a zone the app refuses', () => {
    const { validateRequest } = require('../services/platform/provisionTenant');
    const { isValidZone } = require('../lib/firmTime');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const req = (timezone) => ({ slug: 'acme', dbName: 'yc_acme', hosts: [{ hostname: 'acme.platform.example.test', role: 'app' }], timezone });
    const names = ['America/Chicago', 'Europe/London', 'Asia/Tokyo', 'UTC', 'Etc/UTC', 'EST5EDT', 'US/Eastern', 'america/chicago', 'Etc/GMT+5', 'GMT',
      'Mars/Olympus_Mons', 'America/Nowhere', 'Chicago', '', ' UTC', 'UTC ', '+05:00', '-05:00', 'UTC+5', 'America/Chicago/', '/UTC', 'America//Chicago', 'local', 'system', null, 5];
    const accepted = names.filter((z) => validateRequest(req(z), { platformZone: ZONE }).problems.length === 0);
    for (const z of accepted) expect({ z, app: isValidZone(z) }).toEqual({ z, app: true });
    expect(accepted).toEqual(expect.arrayContaining(['America/Chicago', 'Europe/London', 'Asia/Tokyo', 'UTC']));
    for (const z of ['Mars/Olympus_Mons', 'America/Nowhere', '', ' UTC', '+05:00', 'system', null, 5]) expect(accepted).not.toContain(z);
    jest.restoreAllMocks();
  });

  test('provisioning\'s own rules: an app host, a real time zone, the zone that says platform / custom, an id above 1', () => {
    const { validateRequest } = require('../services/platform/provisionTenant');
    const ok = { slug: 'acme', dbName: 'yc_acme', hosts: [{ hostname: 'acme.platform.example.test', role: 'app' }, { hostname: 'office.example.test', role: 'public' }], timezone: 'America/Chicago' };
    const v = validateRequest(ok, { platformZone: ZONE });
    expect(v.problems).toEqual([]);
    expect(v.request).toEqual({ slug: 'acme', dbName: 'yc_acme', timezone: 'America/Chicago', id: null, alertRecipients: '', docBucket: null, appUrl: 'https://acme.platform.example.test',
      hosts: [{ hostname: 'acme.platform.example.test', role: 'app', kind: 'platform' }, { hostname: 'office.example.test', role: 'public', kind: 'custom' }] });
    const bad = (change, opts = { platformZone: ZONE }) => validateRequest({ ...ok, ...change }, opts).problems.join(' | ');
    expect(bad({ hosts: [{ hostname: 'office.example.test', role: 'public' }] })).toMatch(/at least one host of role app/);
    expect(bad({ hosts: [ok.hosts[0], ok.hosts[0]] })).toMatch(/named twice/);
    expect(bad({ timezone: undefined })).toMatch(/time zone is not an IANA zone name/);
    expect(bad({ timezone: 'Mars/Olympus' })).toMatch(/time zone/);
    expect(bad({ timezone: "UTC'); DROP" })).toMatch(/time zone/);
    expect(bad({}, {})).toMatch(/PLATFORM_APP_ZONE/);
    expect(bad({ id: 1 })).toMatch(/above 1/);
    expect(bad({ id: 2.5 })).toMatch(/above 1/);
    expect(bad({ dbName: 'mysql' })).toMatch(/schema of the server itself/);
    expect(bad({ alertRecipients: 'not an address' })).toMatch(/alert recipients/);
    expect(validateRequest({ ...ok, id: 7, alertRecipients: 'it@example.test, ops@example.test' }, { platformZone: ZONE }).request).toMatchObject({ id: 7, alertRecipients: 'it@example.test, ops@example.test' });
    expect(validateRequest(null, { platformZone: ZONE }).request).toBeNull();
  });
});

describe('scripts/tenants.js reads its arguments', () => {
  const cli = require('../scripts/tenants');
  const dead = { query() { throw new Error('a refused command line must not reach the database'); } };

  test('verbs, repeated options, flags', () => {
    expect(cli.parseArgs(['provision', '--slug', 'acme', '--host', 'a.example.test:public', '--host', 'b.example.test:portal', '--apply'])).toEqual({
      verb: 'provision', positional: [], flags: { '--slug': ['acme'], '--host': ['a.example.test:public', 'b.example.test:portal'], '--apply': [true] } });
    expect(cli.parseArgs(['status', 'acme'])).toEqual({ verb: 'status', positional: ['acme'], flags: {} });
    expect(cli.VERBS).toEqual(['list', 'status', 'provision', 'store-credentials', 'activate', 'suspend', 'operator-login', 'set-doc-bucket', 'set-uploads-bucket', 'set-archive-bucket', 'migrate', 'migrations', 'drift']);
  });

  test.each([
    [['destroy', 'acme'], /^\nNO-GO — the verb must be one of: list, status, provision, store-credentials, activate, suspend, operator-login, set-doc-bucket, set-uploads-bucket, set-archive-bucket, migrate, migrations, drift\. Nothing was changed\.$/],
    [[], /^\nNO-GO — the verb must be one of/],
    [['store-credentials', 'acme', '--password', 'SENTINEL-pw'], /^\nNO-GO — unknown option --password — a password is never an argument\. Nothing was changed\.$/],
    [['operator-login', 'acme', '--password', 'SENTINEL-pw'], /^\nNO-GO — unknown option --password — a password is never an argument\. Nothing was changed\.$/],
    [['provision', '--slug'], /^\nNO-GO — --slug needs a value\. Nothing was changed\.$/],
    [['provision', '--slug', '--apply'], /^\nNO-GO — --slug needs a value/],
  ])('%j: one NO-GO line, and the database is never reached', async (argv, want) => {
    const lines = [];
    const r = await cli.main(argv, { conn: dead, log: (l) => lines.push(String(l)), env: {} });
    expect(r).toEqual({ ok: false });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(want);
    expect(lines.join('\n')).not.toContain('SENTINEL-pw');
  });

  test('an option that is not plain text is never echoed', async () => {
    const lines = [];
    await cli.main(['list', '--pass=`x`;'], { conn: dead, log: (l) => lines.push(String(l)), env: {} });
    expect(lines).toEqual(['\nNO-GO — unknown option (not shown) — a password is never an argument. Nothing was changed.']);
  });
});

describe('scripts/reportGrantUserProvision.js takes a schema; tenant 1\'s invocation is what it was', () => {
  const { cliOptions } = require('../scripts/reportGrantUserProvision');
  const ENV = { host: 'db.example.test', user: 'app_login', password: 'app-pw', database: 'yc_one', REPORT_DB_USER: 'yc_report', REPORT_DB_PASSWORD: 'report-pw' };

  test('no --database, no admin_port: every value is the expression the script used before', () => {
    // the right-hand sides are the lines this function replaced, verbatim
    const argv = ['--apply'];
    const was = {
      apply: argv.includes('--apply'),
      rotate: argv.includes('--rotate'),
      userName: ENV.REPORT_DB_USER,
      userHost: ENV.REPORT_DB_HOST || '%',
      password: ENV.REPORT_DB_PASSWORD || null,
      adminHost: ENV.admin_host || ENV.host,
      adminUser: ENV.admin_user || ENV.user,
      adminPass: ENV.admin_password || ENV.password,
      db: ENV.database,
    };
    // added beside them: tenant 1's schema and report account, for run()'s own-database rule
    const implicit = { db: ENV.database, user: ENV.user_report };
    expect(cliOptions(argv, ENV)).toEqual({ ...was, adminPort: undefined, implicit });
    expect(cliOptions(argv, ENV)).toEqual({ apply: true, rotate: false, userName: 'yc_report', userHost: '%', password: 'report-pw', adminHost: 'db.example.test', adminPort: undefined, adminUser: 'app_login', adminPass: 'app-pw', db: 'yc_one', implicit: { db: 'yc_one', user: undefined } });
    expect(cliOptions(['--database', 'yc_acme'], { ...ENV, user_report: 'yc_report' }).implicit).toEqual({ db: 'yc_one', user: 'yc_report' });
    expect(cliOptions(['--apply', '--rotate'], { ...ENV, admin_user: 'root', admin_password: 'root-pw', REPORT_DB_HOST: 'localhost' }))
      .toMatchObject({ rotate: true, adminUser: 'root', adminPass: 'root-pw', userHost: 'localhost', db: 'yc_one', adminPort: undefined });
  });

  test('--database names another tenant\'s schema; admin_port the server\'s port', () => {
    expect(cliOptions(['--database', 'yc_acme'], { ...ENV, admin_port: '3379' })).toMatchObject({ db: 'yc_acme', adminPort: 3379, apply: false });
    expect(cliOptions(['--database'], ENV).db).toBe('');           // a missing value is not env `database`: the CLI refuses it
  });

  test('the connection takes a port only when one was given, and a bad --database is refused before connecting', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'reportGrantUserProvision.js'), 'utf8');
    expect(src).toContain('host: adminHost, ...(adminPort ? { port: adminPort } : {}), user: adminUser, password: adminPass,');
    expect(src.indexOf("--database must be a schema name")).toBeGreaterThan(0);
    expect(src.indexOf("--database must be a schema name")).toBeLessThan(src.indexOf('.createConnection({'));
  });
});

describe('scripts/reportGrantUserProvision.js: an existing account that holds grants on another schema is another tenant\'s', () => {
  const { grantsOnOtherSchemas } = require('../scripts/reportGrantUserProvision');
  test('only USAGE, or grants on the schema being granted: nothing', () => {
    expect(grantsOnOtherSchemas(['GRANT USAGE ON *.* TO `r`@`%`'], 'yc_firm')).toEqual([]);
    expect(grantsOnOtherSchemas(['GRANT USAGE ON *.* TO `r`@`%`', 'GRANT SELECT (`a`, `b`) ON `yc_firm`.`cases` TO `r`@`%`', 'GRANT SELECT ON `yc\\_firm`.* TO `r`@`%`'], 'yc_firm')).toEqual([]);
  });
  test('a grant on any other schema, a global one, or a line that cannot be read: named', () => {
    expect(grantsOnOtherSchemas(['GRANT USAGE ON *.* TO `r`@`%`', 'GRANT SELECT (`a`) ON `lsg`.`cases` TO `r`@`%`', 'GRANT SELECT (`a`) ON `lsg`.`tasks` TO `r`@`%`'], 'yc_firm')).toEqual(['lsg']);
    expect(grantsOnOtherSchemas(['GRANT SELECT (`a`) ON `yc_firm`.`cases` TO `r`@`%`', 'GRANT SELECT ON `yc\\_firm2`.* TO `r`@`%`'], 'yc_firm')).toEqual(['yc_firm2']);
    expect(grantsOnOtherSchemas(['GRANT SELECT ON *.* TO `r`@`%`'], 'yc_firm')).toEqual(['*']);
    expect(grantsOnOtherSchemas(['GRANT `some_role`@`%` TO `r`@`%`'], 'yc_firm')).toEqual(['(unreadable grant line)']);
    // a schema whose name only LOOKS like this one under the wildcard reading is another schema
    expect(grantsOnOtherSchemas(['GRANT SELECT ON `ycXfirm`.* TO `r`@`%`'], 'yc_firm')).toEqual(['ycXfirm']);
  });
});

describe('scripts/tenants.js loads the cipher, or says it is not in this build — never hides a broken one', () => {
  const { loadCipher } = require('../scripts/tenants');
  const missing = (text) => Object.assign(new Error(text), { code: 'MODULE_NOT_FOUND' });
  test('the module itself is absent: null', () => {
    expect(loadCipher(() => { throw missing("Cannot find module '../lib/masterCredentials'\nRequire stack:\n- /x/scripts/tenants.js"); })).toBeNull();
    const real = { encrypt() {} };
    expect(loadCipher(() => real)).toBe(real);
  });
  test('a module missing from INSIDE it, or any other failure, is thrown', () => {
    expect(() => loadCipher(() => { throw missing("Cannot find module 'some-dependency'\nRequire stack:\n- /x/lib/masterCredentials.js\n- /x/scripts/tenants.js"); })).toThrow(/some-dependency/);
    expect(() => loadCipher(() => { throw missing("Cannot find module './masterCredentialsHelper'\nRequire stack:\n- /x/lib/masterCredentials.js"); })).toThrow(/masterCredentialsHelper/);
    expect(() => loadCipher(() => { throw new SyntaxError('Unexpected token'); })).toThrow(SyntaxError);
  });
  test('the real require of a path that is not there gives the message this reads', () => {
    let err;
    try { require('../lib/masterCredentials_not_there'); } catch (e) { err = e; }
    expect(err.code).toBe('MODULE_NOT_FOUND');
    expect(String(err.message).split('\n')[0]).toBe("Cannot find module '../lib/masterCredentials_not_there' from 'tests/tenantProvisioning.rules.test.js'");
  });
});

describe('the ledger\'s DDL', () => {
  const ledger = require('../scripts/ycMasterProvisioningLedger');
  test('the filed record is the statement the script runs', () => {
    const filed = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-24_yc_master_provisioning_ledger.sql'), 'utf8');
    expect(filed.endsWith(`${ledger.ddl('`yc_master`')};\n`)).toBe(true);
    expect(filed.split('CREATE TABLE')).toHaveLength(2);
  });
  test('every column carries a COMMENT; the collation is written out; the enumerations are case-sensitive CHECKs', () => {
    const sql = ledger.ddl('`m`');
    for (const c of ledger.COLUMNS) expect(sql).toMatch(new RegExp(`\\n  \`${c}\` [^\\n]* COMMENT '`));
    expect(sql).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci');
    expect(sql).toContain("CHECK (regexp_like(`status`, '^(running|done|failed)$', 'c'))");
    expect(sql).toContain("CHECK (regexp_like(`step`, '^[a-z][a-z_]{0,31}$', 'c'))");
    const prov = require('../services/platform/provisionTenant');
    for (const name of [...prov.STEP_NAMES, 'credentials', 'activate']) expect(name).toMatch(/^[a-z][a-z_]{0,31}$/);
    expect(prov.STEPS.map((s) => s.name)).toEqual(['validate', 'registry', 'database', 'schema', 'seed', 'verify']);
  });

  // PC2.5 changed what the template builds (tenant 1's custom-field columns are left out), so its hash moved. A tenant
  // whose schema step is DONE keeps the old hash in its ledger row for good: no check may hold that against it.
  describe('a tenant built from an older template (its ledger row holds another hash)', () => {
    const DUMP = require('fs').readFileSync(require('path').join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const template = require('../services/platform/schemaTemplate').buildTemplate(DUMP);
    const OLD = 'a'.repeat(64);
    const prov = require('../services/platform/provisionTenant');
    const schema = prov.STEPS.find((s) => s.name === 'schema');
    const ctxWith = (led, counts, lived) => ({
      m: '`yc_master`', tenantId: 2, lived, template, request: { dbName: 'yc_old' },
      send: async (sql) => {
        if (/information_schema\.schemata/.test(sql)) return [{ n: 1 }];
        if (/tenant_provisioning_steps/.test(sql)) return [{ step: 'schema', status: led.status, detail: JSON.stringify(led.detail) }];
        if (/information_schema\.tables/.test(sql)) return [{ tables: counts.tables, views: counts.views }];
        if (/information_schema\.triggers/.test(sql)) return [{ n: counts.triggers }];
        throw new Error('not scripted: ' + sql);
      },
    });
    const done = { status: 'done', detail: { applied: 650, of: 650, hash: OLD, ...template.counts } };

    test('the hash did move, and the counts of objects did not', () => {
      expect(template.hash).not.toBe(OLD);
      expect(template.customColumns).toBeGreaterThan(0);
      // counted from the dump's own text (less the `test` table and its triggers, which no tenant gets), so a new table moves no number here
      expect(template.counts).toEqual({
        tables: (DUMP.match(/^CREATE TABLE `/gm) || []).length - 1,
        triggers: [...DUMP.matchAll(/^CREATE TRIGGER `[^`]+` \w+ \w+ ON `([^`]+)`/gm)].filter((m) => m[1] !== 'test').length,
        views: (DUMP.match(/^CREATE (?:SQL SECURITY \w+ )?VIEW /gm) || []).length,
      });
    });

    test.each([[false], [true]])('schema step done under the old hash, lived=%s: done — the hash is not read, the counts are the row\'s own', async (lived) => {
      expect(await schema.check(ctxWith(done, template.counts, lived))).toEqual({ state: 'done' });
      // and a statement count that is not today's is nothing either
      expect(await schema.check(ctxWith({ ...done, detail: { ...done.detail, applied: 1, of: 1 } }, template.counts, lived))).toEqual({ state: 'done' });
    });

    test('only a schema step that STOPPED HALF WAY is held to the hash: it cannot be resumed with other statements', async () => {
      const half = await schema.check(ctxWith({ status: 'running', detail: { applied: 10, of: 650, hash: OLD } }, template.counts, false));
      expect(half.state).toBe('problem');
      expect(half.text).toContain('ref/database.sql changed after 10 of 650 statements had run');
      const same = ctxWith({ status: 'running', detail: { applied: 10, of: 650, hash: template.hash } }, template.counts, false);
      expect(await schema.check(same)).toEqual({ state: 'todo' });
      expect(same.schemaApplied).toBe(10);
    });
  });
});

describe('a tenant\'s read-only account: the list is lib/roGrants.js\'s, asked for a database this connection has not selected', () => {
  const prov = require('../services/platform/provisionTenant');
  const roGrants = require('../lib/roGrants');
  const ROOT = path.join(__dirname, '..');
  const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(`${dir}/${e.name}`)) : e.name.endsWith('.js') ? [`${dir}/${e.name}`] : []));
  const SRC = fs.readFileSync(path.join(ROOT, 'services/platform/provisionTenant.js'), 'utf8');

  /** A server with one schema `firm_db`, nothing selected: answers lib/roGrants.js seenBy()'s four reads. */
  const server = (tables, { columns = [], views = [], sent = [], partialRevokes = [{ v: 0 }] } = {}) => ({
    sent,
    query: async (a) => {
      const sql = typeof a === 'string' ? a : a.sql;
      const values = typeof a === 'string' ? [] : a.values || [];
      sent.push([sql, values]);
      if (sql === 'SELECT @@partial_revokes AS v') { if (partialRevokes instanceof Error) throw partialRevokes; return [partialRevokes]; }
      if (sql === 'SELECT DATABASE() AS db, CURRENT_USER() AS user') return [[{ db: null, user: 'root@%' }]];
      if (sql === 'SELECT CURRENT_USER() AS user') return [[{ user: 'root@%' }]];
      if (/FROM information_schema\.TABLES /.test(sql)) return [values[0] === 'firm_db' ? tables.map((name) => ({ name })) : []];
      if (/FROM information_schema\.COLUMNS /.test(sql)) return [values[0] === 'firm_db' ? columns : []];
      if (/FROM information_schema\.VIEWS /.test(sql)) return [values[0] === 'firm_db' ? views : []];
      if (/FROM information_schema\.(tables|columns)/.test(sql)) return [[]];          // the report manifest's reads: no table of it is there
      throw new Error(`not expected: ${sql}`);
    },
  });

  test('the question lib/roGrants.js asks of a connection — where am I — is the one this code answers for it', async () => {
    const asked = [];
    await roGrants.whoIs({ query: async (sql) => { asked.push(sql); return [[{ db: 'x', user: 'u@%' }]]; } });
    expect(asked).toEqual(['SELECT DATABASE() AS db, CURRENT_USER() AS user']);
    expect(SRC.match(/sql === '([^']+)'/g)).toEqual(["sql === 'SELECT DATABASE() AS db, CURRENT_USER() AS user'"]);
  });

  test('the printed grants are classify()\'s and grantStatements()\' own, for the named schema; the app account may pass its rights on', async () => {
    const c = server(['app_settings', 'cases', 'cases_copy', 'user_secrets', 'users'], { columns: [{ name: 'cases_copy', col: 'token_hash' }] });
    const a = await prov.accountStatements(c, { tenantId: 7, dbName: 'firm_db' });
    expect(a.statements.filter((x) => /yc_t7_(app|ro)'@'%';$|WITH GRANT OPTION;$/.test(x) && /^GRANT/.test(x))).toEqual([
      "GRANT ALL PRIVILEGES ON `firm\\_db`.* TO 'yc_t7_app'@'%' WITH GRANT OPTION;",
      ...roGrants.grantStatements(['app_settings', 'cases', 'users'], 'firm_db', "'yc_t7_ro'@'%'").map((x) => `${x};`),
    ]);
    expect(a.statements).toContain("GRANT SELECT ON `firm_db`.`cases` TO 'yc_t7_ro'@'%';");
    expect(a.notes[1]).toBe('the ro account is granted 3 table(s) and view(s) one by one; not granted (lib/roGrants.js): cases_copy (column token_hash), user_secrets. A table added to firm_db later is granted by the service itself, as the app account');
    expect(a.notes[2]).toBe(`firm_db has no table ${roGrants.WITHHELD.filter((t) => t !== 'user_secrets').join(', ')} — the schema step is not done: print again once it is`);
    // every read named the schema asked for, and nothing but SELECTs went out
    expect(c.sent.filter(([sql]) => !/^\s*SELECT\b/.test(sql))).toEqual([]);
    expect(c.sent.filter(([sql]) => /information_schema\.(TABLES|COLUMNS|VIEWS) /.test(sql)).map(([, v]) => v[0])).toEqual(['firm_db', 'firm_db', 'firm_db']);
    // no list of its own: the names come from lib/roGrants.js
    expect(prov.roDeniedTables).toBeUndefined();
    expect(prov.RO_POOL_READS).toBeUndefined();
    for (const t of require('../lib/sqlGuard').SECRET_TABLES) if (t !== 'user_secrets' && t !== 'app_settings') expect([t, SRC.includes(t)]).toEqual([t, false]);
  });

  test('a schema with no table: said, and no grant printed for the ro account', async () => {
    const a = await prov.accountStatements(server([]), { tenantId: 7, dbName: 'firm_db' });
    expect(a.notes[1]).toBe('the ro account has NO grant yet: firm_db has no tables — print again once the schema step is done');
    expect(a.statements.filter((x) => /_ro'@/.test(x))).toEqual(["CREATE USER 'yc_t7_ro'@'%' IDENTIFIED BY '<a new password for the ro account>';"]);
  });

  test('the database-level grant is written as THE SERVER reads a schema name: asked first, exact under either answer, and said', async () => {
    const TABLES = ['app_settings', 'cases', 'user_secrets', 'users'];
    const dbLevel = (a) => a.statements.filter((x) => /\.\* TO /.test(x));
    const at0 = server(TABLES);
    const a0 = await prov.accountStatements(at0, { tenantId: 7, dbName: 'firm_db' });
    expect(dbLevel(a0)).toEqual(["GRANT ALL PRIVILEGES ON `firm\\_db`.* TO 'yc_t7_app'@'%' WITH GRANT OPTION;"]);
    expect(a0.notes[0]).toBe('this server has partial_revokes = 0: in a database-level GRANT _ and % in the schema name are wildcards, so each is printed with a backslash before it (without it the grant would also cover any schema whose name fits). Run the statements on THIS server');
    expect(at0.sent[0][0]).toBe('SELECT @@partial_revokes AS v');             // before anything is built
    for (const one of [[{ v: 1 }], [{ v: '1' }]]) {
      const a1 = await prov.accountStatements(server(TABLES, { partialRevokes: one }), { tenantId: 7, dbName: 'firm_db' });
      expect(dbLevel(a1)).toEqual(["GRANT ALL PRIVILEGES ON `firm_db`.* TO 'yc_t7_app'@'%' WITH GRANT OPTION;"]);
      expect(a1.notes[0]).toBe('this server has partial_revokes = 1: a database-level GRANT names its schema as written, so the name is printed as it is (with a backslash before _ it would name no schema). Run the statements on THIS server');
      // nothing else differs: the table grants name the schema as it is under either
      expect(a1.statements.filter((x) => !/\.\* TO /.test(x))).toEqual(a0.statements.filter((x) => !/\.\* TO /.test(x)));
      expect(a1.notes.slice(1)).toEqual(a0.notes.slice(1));
    }
    expect((await prov.accountStatements(server(TABLES, { partialRevokes: [{ v: '0' }] }), { tenantId: 7, dbName: 'firm_db' })).statements).toEqual(a0.statements);
  });

  test('a server that does not say → nothing is printed: no statement, no note, a refusal with a code', async () => {
    const lost = Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
    for (const answer of [[], [{}], [{ v: null }], [{ v: 2 }], [{ v: 'ON' }], [{ v: true }], [{ v: '' }], [{ v: -1 }], [{ v: 0.5 }], lost]) {
      const c = server(['users'], { partialRevokes: answer });
      const r = await prov.accountStatements(c, { tenantId: 7, dbName: 'firm_db' }).then((x) => x, (e) => e);
      expect([JSON.stringify(answer), r instanceof Error, r.code, r.statements]).toEqual([JSON.stringify(answer), true, 'PARTIAL_REVOKES_UNREAD', undefined]);
      expect(r.message).toMatch(answer === lost ? /SELECT @@partial_revokes failed: PROTOCOL_CONNECTION_LOST\) — no GRANT is printed on a guess$/ : /did not answer 0 or 1\) — no GRANT is printed on a guess$/);
      expect(c.sent.map(([sql]) => sql)).toEqual(['SELECT @@partial_revokes AS v']);     // and nothing was read after it
    }
  });

  test('the two texts, the pattern test and the registry account: one rule (scripts/ycMasterCreate.js), no form without the server\'s answer', async () => {
    const master = require('../scripts/ycMasterCreate');
    expect([master.grantDb('a_b', false), master.grantDb('a_b', true)]).toEqual(['`a\\_b`', '`a_b`']);
    expect([master.grantDb('a%b`c', false), master.grantDb('a%b`c', true)]).toEqual(['`a\\%b``c`', '`a%b``c`']);
    expect(master.grantDb('plain', false)).toBe('`plain`');
    for (const none of [undefined, null, 0, 1, 'ON']) {
      expect(() => master.grantDb('a_b', none)).toThrow('ask the server first');
      expect(() => master.patternGrants([], none)).toThrow('ask the server first');
      expect(() => master.accountStatements({ masterDb: 'yc_master', userName: 'yc_registry', userHost: '%', literal: none })).toThrow('ask the server first');
    }
    expect(master.accountStatements({ masterDb: 'yc_master', userName: 'yc_registry', userHost: '%', literal: false })[1]).toBe("GRANT SELECT ON `yc\\_master`.* TO 'yc_registry'@'%';");
    expect(master.accountStatements({ masterDb: 'yc_master', userName: 'yc_registry', userHost: '%', literal: true })[1]).toBe("GRANT SELECT ON `yc_master`.* TO 'yc_registry'@'%';");
    // SHOW GRANTS lines: a database-level one whose name is a pattern where names are patterns
    const LINES = [
      'GRANT USAGE ON *.* TO `u`@`%`',
      'GRANT SELECT ON *.* TO `u`@`%`',
      'GRANT ALL PRIVILEGES ON `a\\_b`.* TO `u`@`%` WITH GRANT OPTION',
      'GRANT SELECT ON `a_b`.`t_1` TO `u`@`%`',
      'GRANT SELECT (`c_1`) ON `a_b`.`t_1` TO `u`@`%`',
      'GRANT SELECT ON `plain`.* TO `u`@`%`',
    ];
    expect(master.patternGrants(LINES, false)).toEqual([]);
    expect(master.patternGrants([...LINES, 'GRANT SELECT ON `a_b`.* TO `u`@`%`', 'GRANT ALL PRIVILEGES ON `a\\_b%`.* TO `u`@`%` WITH GRANT OPTION', 'GRANT SELECT ON `a\\\\_b`.* TO `u`@`%`'], false)).toEqual(['a_b', 'a\\_b%', 'a\\\\_b']);
    expect(master.patternGrants([...LINES, 'GRANT SELECT ON `a_b`.* TO `u`@`%`'], true)).toEqual([]);
    // the registry script asks before it prints, and prints nothing on no answer
    const said = [];
    const never = { query: async (sql) => { if (/partial_revokes/.test(sql)) return [[{ v: 'ON' }]]; throw new Error(`not expected: ${sql}`); } };
    expect(await master.run(never, { masterDb: 'yc_master', sourceDb: 'firm_db', log: (l) => said.push(String(l)) })).toEqual({ ok: false, applied: 0, pending: 0 });
    expect(said.filter((l) => /GRANT |CREATE USER/.test(l) && !/no GRANT is printed/.test(l))).toEqual([]);
    expect(said.join('\n')).toMatch(/✗ this server did not say how it reads a schema name in a GRANT \(SELECT @@partial_revokes did not answer 0 or 1\)/);
    expect(said[said.length - 1]).toMatch(/^\nNO-GO — 1 problem\(s\) above; nothing was changed/);
  });

  test('if lib/roGrants.js ever looks at another database than the one asked for, nothing is printed', async () => {
    // one registry for the two modules: provisioning requires lib/roGrants.js lazily, at the call
    jest.resetModules();
    const fresh = require('../services/platform/provisionTenant');
    const spy = jest.spyOn(require('../lib/roGrants'), 'seenBy').mockResolvedValue({ db: 'other_db', user: 'root@%', tables: ['users'], secretColumns: {}, settingsLike: {}, views: {} });
    try {
      const r = await fresh.accountStatements(server(['users']), { tenantId: 7, dbName: 'firm_db' }).then((x) => x, (e) => e);
      expect([r instanceof Error, r.code, r.message, r.statements]).toEqual([true, 'RO_GRANTS_OTHER_DATABASE', 'lib/roGrants.js looked at other_db, not firm_db', undefined]);
    } finally { spy.mockRestore(); }
    // and when it asks where it is in other words, the server's own answer (no database) reaches it and it refuses
    const c = server(['users']);
    const asIs = { sent: c.sent, query: async (a) => { const sql = typeof a === 'string' ? a : a.sql; return sql === 'SELECT DATABASE() AS db, CURRENT_USER() AS user' ? [[{ db: null, user: 'root@%' }]] : c.query(a); } };
    await expect(roGrants.seenBy(asIs)).rejects.toThrow('roGrants: the connection has no database selected');
  });

  test('the login proof reads the account\'s own grants as the server reads them: no answer → refused, a pattern → refused, the connection closed each time', async () => {
    jest.resetModules();
    const opened = [];
    let answer = [{ v: 0 }];
    let grants = [];
    jest.doMock('mysql2/promise', () => ({
      createConnection: async (o) => {
        const c = { o, sent: [], destroyed: false, destroy() { c.destroyed = true; },
          query: async ({ sql, timeout }) => {
            c.sent.push([sql, timeout]);
            if (sql === 'SELECT 1') return [[{ 1: 1 }]];
            if (sql === 'SELECT @@partial_revokes AS v') return [answer];
            if (sql === 'SHOW GRANTS') return [grants.map((g) => ({ 'Grants for u@%': g }))];
            throw new Error(`not expected: ${sql}`);
          } };
        opened.push(c);
        return c;
      },
    }));
    try {
      const login = require('../scripts/tenants').connectLogin({ host: 'db.example.test', port: 3399 });
      const who = { user: 'yc_t7_app', password: 'x', database: 'firm_db' };
      const EXACT0 = ['GRANT USAGE ON *.* TO `yc_t7_app`@`%`', 'GRANT ALL PRIVILEGES ON `firm\\_db`.* TO `yc_t7_app`@`%` WITH GRANT OPTION'];
      const BARE = ['GRANT USAGE ON *.* TO `yc_t7_app`@`%`', 'GRANT ALL PRIVILEGES ON `firm_db`.* TO `yc_t7_app`@`%` WITH GRANT OPTION'];
      grants = EXACT0;
      await expect(login(who)).resolves.toBeUndefined();
      expect(opened[0].o).toMatchObject({ host: 'db.example.test', port: 3399, user: 'yc_t7_app', database: 'firm_db' });
      expect(opened[0].sent).toEqual([['SELECT 1', 10000], ['SELECT @@partial_revokes AS v', 10000], ['SHOW GRANTS', 10000]]);
      grants = BARE;
      await expect(login(who)).rejects.toMatchObject({ code: 'GRANT_IS_A_PATTERN', scope: 'firm_db' });
      answer = [{ v: 1 }];
      await expect(login(who)).resolves.toBeUndefined();               // the same line names that schema alone there
      for (const none of [[], [{ v: 'ON' }], [{ v: null }]]) {
        answer = none;
        grants = EXACT0;
        await expect(login(who)).rejects.toMatchObject({ code: 'PARTIAL_REVOKES_UNREAD' });
      }
      expect(opened).toHaveLength(6);
      expect(opened.map((c) => c.destroyed)).toEqual([true, true, true, true, true, true]);
    } finally { jest.dontMock('mysql2/promise'); jest.resetModules(); }
  });

  test('not seen is not absent: cannotSee() says so only of an account that sees neither the schema nor the server\'s own', async () => {
    const master = require('../scripts/ycMasterCreate');
    const ledger = require('../scripts/ycMasterProvisioningLedger');
    const asked = [];
    const conn = (seen) => ({ query: async (a, v) => {
      const sql = typeof a === 'string' ? a : a.sql;
      const values = (typeof a === 'string' ? v : a.values) || [];
      asked.push([sql, values]);
      if (/FROM information_schema\.schemata WHERE schema_name IN/.test(sql)) return [seen.filter((s) => values.includes(s)).map((s) => ({ s }))];
      if (/FROM information_schema\.(columns|tables)/.test(sql)) return [[]];
      throw new Error(`not expected: ${sql}`);
    } });
    const SAID = 'this account cannot see yc_master: it holds no right on it and none on the whole server, so it cannot tell whether yc_master exists — run as an account that can (root through the Auth Proxy: admin_user / admin_password in the environment)';
    expect(await master.cannotSee(conn([]), 'yc_master')).toBe(SAID);
    expect(asked).toEqual([['SELECT schema_name AS s FROM information_schema.schemata WHERE schema_name IN (?, ?)', ['yc_master', 'mysql']]]);
    expect(await master.cannotSee(conn(['firm_db']), 'yc_master')).toBe(SAID);
    expect(await master.cannotSee(conn(['mysql']), 'yc_master')).toBeNull();          // sees the server: absent means absent
    expect(await master.cannotSee(conn(['yc_master']), 'yc_master')).toBeNull();      // sees the schema itself
    // the ledger script: "does not exist" only from an account that could have seen it
    expect((await ledger.inspect(conn(['firm_db']), { masterDb: 'yc_master' })).problems).toEqual([SAID]);
    expect((await ledger.inspect(conn(['mysql']), { masterDb: 'yc_master' })).problems).toEqual(['yc_master.tenants does not exist — create the registry first: node scripts/ycMasterCreate.js']);
    // provisioning, the same
    expect(await prov.registryUnseen(conn(['firm_db']), {})).toBe(SAID);
    expect(await prov.registryUnseen(conn(['mysql', 'firm_db']), {})).toBeNull();
    await expect(prov.registryUnseen(conn([]), { masterDb: 'Bad Name' })).rejects.toMatchObject({ code: 'BAD_MASTER' });
  });

  test('who reads on that pool, exactly: the read-only routes — the upkeep before a query, the guarded statement, the settings list', () => {
    const callers = ['server.js', ...['routes', 'services', 'lib'].flatMap(walk)].filter((f) => f !== 'lib/tenantDb.js' && /\bgetRoDb\(/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    expect(callers).toEqual(['routes/api.readonly.js']);
    const src = fs.readFileSync(path.join(ROOT, 'routes/api.readonly.js'), 'utf8');
    expect(src.split('\n').filter((l) => /\bgetRoDb\(/.test(l)).map((l) => l.trim())).toEqual([
      'db: req.db, roDb: () => tenantDb.getRoDb(req.tenant),',
      'const poolsOf = (req) => ({ db: tenantDb.getDb(req.tenant), roDb: () => tenantDb.getRoDb(req.tenant) });',
      'db: req.db, roDb: () => tenantDb.getRoDb(req.tenant),',
    ]);
    // what is done ON the pool — the upkeep, the rights taken fresh, the one settings statement — is services/devTools/ (tests/devToolsGrantCallers.test.js pins it there)
    expect(roGrants.TEXT_CHECK_ONLY).toEqual(['app_settings']);
    for (const t of roGrants.WITHHELD) expect([t, new RegExp(`\\b(?:FROM|JOIN)\\s+\`?${t}\\b`, 'i').test(src)]).toEqual([t, false]);
    // the boot upkeep is per tenant too
    expect(fs.readFileSync(path.join(ROOT, 'startup/init.js'), 'utf8').match(/require\('\.\.\/lib\/roGrants'\)\.reconcile\(getDb\((\w)\), getRoDb\(\1\)\)/g)).toHaveLength(2);
  });
});

describe('the seeded users: the Automations row is no person', () => {
  const prov = require('../services/platform/provisionTenant');

  test('row 0 is seeded user_type 0 (the automations pseudo-user, as tenant 1\'s is) and the operator 1 (a person)', () => {
    expect(prov.SEED_USERS.map((u) => [u.user, u.username, u.user_type, u.roles, u.user_auth])).toEqual([
      [0, 'automations', 0, 'automation', 'authorized'],
      [1, prov.OPERATOR_USERNAME, 1, 'su', 'disabled'],
    ]);
  });

  // status() over a stub that answers by SQL text: the tenant's own users rows are what is varied
  const statusWith = async (users, { table = 1, seedNotes = true, fail = null } = {}) => {
    const sent = [];
    const conn = {
      query: async ({ sql, values }) => {
        sent.push(sql);
        if (/FROM `m`\.`tenants` WHERE slug = \?/.test(sql)) return [[{ id: 7, slug: 'old', db_name: 'firm_db', status: 'active' }]];
        if (/FROM information_schema\.columns /.test(sql)) return [[{ n: 0 }]];
        if (/FROM information_schema\.tables WHERE table_schema = \? AND table_name = 'users'/.test(sql)) { if (fail === 'tables') throw Object.assign(new Error('refused'), { code: 'ER_TEST_REFUSED' }); expect(values).toEqual(['firm_db']); return [[{ n: table }]]; }
        if (/FROM `firm_db`\.`users` WHERE `user` IN \(\?\)/.test(sql)) { if (fail === 'users') throw Object.assign(new Error("Unknown column 'user_type' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' }); expect(values).toEqual([[0, 1]]); return [users]; }
        return [[]];
      },
    };
    const st = await prov.status(conn, { slug: 'old', masterDb: 'm', ...(seedNotes === null ? {} : { seedNotes }) });
    return { st, sent };
  };
  const NOTE = 'users row 0 (automations) has user_type 1; the seed gives 0 — left as it is: this code never changes a row';

  test('a tenant seeded with the old value: status says so in one line, and sends SELECTs only', async () => {
    const { st, sent } = await statusWith([{ u: 0, username: 'automations', user_type: 1 }, { u: 1, username: 'operator', user_type: 1 }]);
    expect(st.notes).toEqual([NOTE]);
    expect(sent.filter((s) => !/^\s*SELECT\b/.test(s))).toEqual([]);
    // through the command line: the line is there, the verdict is what it was
    const cli = require('../scripts/tenants');
    const lines = [];
    const conn = { query: async (a) => {
      const sql = a.sql;
      if (/information_schema\.schemata/.test(sql)) return [[{ s: 'm' }, { n: 1 }]];
      if (/FROM `m`\.`tenants` WHERE slug = \?/.test(sql)) return [[{ id: 7, slug: 'old', db_name: 'firm_db', status: 'active' }]];
      if (/FROM information_schema\.tables WHERE table_schema = \? AND table_name = 'users'/.test(sql)) return [[{ n: 1 }]];
      if (/FROM `firm_db`\.`users`/.test(sql)) return [[{ u: 0, username: 'automations', user_type: 1 }, { u: 1, username: 'operator', user_type: 1 }]];
      if (/COUNT\(\*\) AS n/.test(sql)) return [[{ n: 1 }]];
      return [[]];
    } };
    const r = await cli.main(['status', 'old', '--master', 'm'], { conn, log: (l) => lines.push(String(l)), env: {} });
    expect(r).toEqual({ ok: true });
    expect(lines.filter((l) => /note:/.test(l))).toEqual([`  note: ${NOTE}`]);
    expect(lines[lines.length - 1]).toMatch(/^\nGO — tenant 7 \(old\) is active\. Next: /);
  });

  test('the seed\'s own values, a row under another username, no row, no users table: no line', async () => {
    expect((await statusWith([{ u: 0, username: 'automations', user_type: 0 }, { u: 1, username: 'operator', user_type: 1 }])).st.notes).toEqual([]);
    expect((await statusWith([{ u: 0, username: 'someone', user_type: 1 }])).st.notes).toEqual([]);
    expect((await statusWith([])).st.notes).toEqual([]);
    const none = await statusWith([{ u: 0, username: 'automations', user_type: 1 }], { table: 0 });
    expect(none.st.notes).toEqual([]);
    expect(none.sent.filter((s) => /`users`/.test(s))).toEqual([]);          // a schema with no users table is not read
    // and only the status VERB asks: status() as every other verb reads it sends nothing about the tenant's own schema
    for (const seedNotes of [null, false]) {
      const quiet = await statusWith([{ u: 0, username: 'automations', user_type: 1 }], { seedNotes });
      expect(quiet.st.notes).toEqual([]);
      expect(quiet.sent.filter((s) => /firm_db|information_schema\.tables/.test(s))).toEqual([]);
    }
    const cli = require('../scripts/tenants');
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tenants.js'), 'utf8');
    expect((src.match(/provisioning\.status\(conn, \{ slug, masterDb, seedNotes: verb === 'status' \}\)/g) || []).length).toBe(1);
    expect(cli.VERBS).toContain('status');
  });

  test('a read of the tenant\'s own schema that fails is no note and no failure: status answers as it would have', async () => {
    const OLD = [{ u: 0, username: 'automations', user_type: 1 }];
    const good = await statusWith(OLD);
    for (const fail of ['users', 'tables']) {
      const o = await statusWith(OLD, { fail });
      expect([fail, o.st.notes]).toEqual([fail, []]);
      expect({ ...o.st, notes: null }).toEqual({ ...good.st, notes: null });
    }
    // through the command line: GO, no note
    const cli = require('../scripts/tenants');
    const lines = [];
    let asked = 0;
    const conn = { query: async (a) => {
      const sql = a.sql;
      if (/information_schema\.schemata/.test(sql)) return [[{ s: 'm' }, { n: 1 }]];
      if (/FROM `m`\.`tenants` WHERE slug = \?/.test(sql)) return [[{ id: 7, slug: 'old', db_name: 'firm_db', status: 'active' }]];
      if (/FROM information_schema\.tables WHERE table_schema = \? AND table_name = 'users'/.test(sql)) return [[{ n: 1 }]];
      if (/FROM `firm_db`\.`users`/.test(sql)) { asked += 1; throw Object.assign(new Error('View references invalid table(s)'), { code: 'ER_VIEW_INVALID' }); }
      if (/COUNT\(\*\) AS n/.test(sql)) return [[{ n: 1 }]];
      return [[]];
    } };
    const r = await cli.main(['status', 'old', '--master', 'm'], { conn, log: (l) => lines.push(String(l)), env: {} });
    expect(asked).toBe(1);
    expect(r).toEqual({ ok: true });
    expect(lines.filter((l) => /note:|ER_|invalid/i.test(l))).toEqual([]);
    expect(lines[lines.length - 1]).toMatch(/^\nGO — tenant 7 \(old\) is active\. Next: /);
  });

  test('any seeded row of another type than the seed\'s is said, each in its own line — said, never a fault', async () => {
    const { st } = await statusWith([{ u: 0, username: 'automations', user_type: '2' }, { u: 1, username: 'operator', user_type: 0 }]);
    expect(st.notes).toEqual([
      'users row 0 (automations) has user_type 2; the seed gives 0 — left as it is: this code never changes a row',
      'users row 1 (operator) has user_type 0; the seed gives 1 — left as it is: this code never changes a row',
    ]);
  });
});

describe('provision --doc-bucket compares the name with this shell\'s three env bucket names, as every bucket verb does', () => {
  const cli = require('../scripts/tenants');
  const dead = { query() { throw new Error('a refused request must not reach the database'); } };
  const WIRED = { DOC_BUCKET: 'lsg-yc-docs-one', GCS_BUCKET: 'uploads.one.example.test', COMMS_ARCHIVE_BUCKET: 'archive-one' };
  const noEnv = (names) => `  ! WARNING: this shell has no ${names.join(', ')}, so the name cannot be compared with tenant 1's ${names.length === 1 ? 'bucket of that kind' : 'buckets of those kinds'} here — confirm by hand: it must be none of them`;
  // a request refused before anything is read (no time zone, no platform zone): what is printed ahead of the refusal is what is looked at
  const ARGS = ['provision', '--slug', 'acme', '--db', 'yc_acme', '--app-host', 'acme.platform.example.test'];
  const call = async (extra, env) => {
    const lines = [];
    const r = await cli.main([...ARGS, ...extra], { conn: dead, log: (l) => lines.push(String(l)), env });
    expect(r).toEqual({ ok: false });
    return lines;
  };
  const run = async (extra, env) => {
    const lines = await call(extra, env);
    expect(lines[lines.length - 1]).toMatch(/^\nNO-GO — \d problem\(s\) in the request \(above\); nothing was changed\. Fix it, then: node scripts\/tenants\.js provision /);
    return lines;
  };

  test.each([[[]], [['--apply']]])('a name given and an env name missing here (unset or blank): one line naming each, right under the header — %j', async (mode) => {
    const header = `provision — ${mode.length ? 'APPLY' : 'CHECK (read-only)'}; registry schema yc_master`;
    for (const env of [{}, { DOC_BUCKET: '', GCS_BUCKET: '  ' }]) {
      const lines = await run(['--doc-bucket', 'lsg-yc-docs-acme', ...mode], env);
      expect(lines.slice(0, 2)).toEqual([header, noEnv(['DOC_BUCKET', 'GCS_BUCKET', 'COMMS_ARCHIVE_BUCKET'])]);
      expect(lines.filter((l) => /WARNING/.test(l))).toHaveLength(1);
    }
    for (const key of Object.keys(WIRED)) {
      const lines = await run(['--doc-bucket', 'lsg-yc-docs-acme', ...mode], { ...WIRED, [key]: ' ' });
      expect(lines.slice(0, 2)).toEqual([header, noEnv([key])]);
    }
  });

  test('all three here, or no name given: no such line', async () => {
    for (const mode of [[], ['--apply']]) {
      expect((await run(['--doc-bucket', 'lsg-yc-docs-acme', ...mode], WIRED)).filter((l) => /WARNING/.test(l))).toEqual([]);
      expect((await run(mode, {})).filter((l) => /WARNING/.test(l))).toEqual([]);
    }
  });

  test('a name this shell\'s environment holds for the wired tenant, for ANY kind, is refused before anything is read — as typed, trimmed, or lower-cased', async () => {
    for (const mode of [[], ['--apply']]) {
      for (const [key, value, name] of [
        ['DOC_BUCKET', 'lsg-yc-docs-one', 'lsg-yc-docs-one'],
        ['GCS_BUCKET', 'lsg-yc-docs-acme', 'lsg-yc-docs-acme'],
        ['COMMS_ARCHIVE_BUCKET', '  lsg-yc-docs-acme ', 'lsg-yc-docs-acme'],
        ['DOC_BUCKET', 'LSG-yc-Docs-Acme', 'lsg-yc-docs-acme'],
      ]) {
        const lines = await call(['--doc-bucket', name, ...mode], { ...WIRED, [key]: value });
        expect(lines).toEqual([
          `provision — ${mode.length ? 'APPLY' : 'CHECK (read-only)'}; registry schema yc_master`,
          `\nNO-GO — that name is the bucket this environment holds for tenant 1 (${key}) — one bucket has one holder and one kind. Nothing was changed. Next: node scripts/tenants.js list`,
        ]);
      }
      // refused is refused: no reminder about the env names this shell lacks rides along with it
      expect(await call(['--doc-bucket', 'lsg-yc-docs-acme', ...mode], { GCS_BUCKET: 'lsg-yc-docs-acme' })).toEqual([
        `provision — ${mode.length ? 'APPLY' : 'CHECK (read-only)'}; registry schema yc_master`,
        '\nNO-GO — that name is the bucket this environment holds for tenant 1 (GCS_BUCKET) — one bucket has one holder and one kind. Nothing was changed. Next: node scripts/tenants.js list',
      ]);
    }
  });

  test('one wording, one function: every verb that gives a row a bucket name calls it, and the env names are read nowhere else', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'tenants.js'), 'utf8');
    expect(src.split('so the name cannot be compared with').length - 1).toBe(1);
    expect((src.match(/\bwiredBucketProblem\(env, /g) || []).length).toBe(4);    // the function, provision, set-doc-bucket, the two storage verbs' one branch
    expect((src.match(/\bwiredBucketNames\(env, /g) || []).length).toBe(2);      // the function and its one caller
    expect(src).not.toMatch(/env\.(DOC_BUCKET|GCS_BUCKET|COMMS_ARCHIVE_BUCKET)/);  // read by name from WIRED_BUCKET_ENV only
  });
});

// ── operator-login: a connection the operator APPROVED for an AI user (tenancy T8d-4) ──
// The CHECK of operatorLogin over a stub that answers by SQL text. The real engine is tests/tenantOperatorLogin.mysql.test.js.
describe('operator-login stops on a live AI-user connection the operator approved, and on a schema that cannot say', () => {
  const prov = require('../services/platform/provisionTenant');
  const PASSWORD = 'a-Long-Enough-Passphrase-0001';
  const check = async ({ column = 1, grants = [], own = 0 } = {}) => {
    const sent = [];
    const lines = [];
    const conn = {
      query: async ({ sql, values }) => {
        sent.push(sql);
        if (/FROM `m`\.`tenants` WHERE slug = \?/.test(sql)) return [[{ id: 7, slug: 'acme', db_name: 'firm_db', status: 'active' }]];
        if (/^SELECT username, roles, user_auth, password_version, email, recovery_email FROM `firm_db`\.`users` WHERE `user` = \?$/.test(sql)) return [[{ username: 'operator', roles: 'su', user_auth: 'disabled', password_version: 0, email: null, recovery_email: null }]];
        if (/FROM `firm_db`\.`user_secrets` WHERE `user` = \?/.test(sql)) return [[{ has_hash: 0 }]];
        if (/^SELECT COUNT\(\*\) AS n FROM `firm_db`\.`mcp_grants` WHERE user_id = \? AND revoked_at IS NULL$/.test(sql)) return [[{ n: own }]];
        if (sql === 'SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?') {
          expect(values).toEqual(['firm_db', 'mcp_grants', 'approved_by']);
          return [column === null ? [] : [{ n: column }]];
        }
        if (sql === 'SELECT * FROM `firm_db`.`mcp_grants` WHERE revoked_at IS NULL') return [grants];
        throw new Error(`the stub does not know: ${sql}`);
      },
    };
    const r = await prov.operatorLogin(conn, { slug: 'acme', password: PASSWORD, masterDb: 'm', log: (l) => lines.push(l) });
    return { r, sent, lines };
  };
  const APPROVED = (n) => `  ✗ the operator approved ${n} live connection(s) that act as an AI user — end them in the app first: the operator signed in ends them (or changes the password there, which ends them); without the operator's sign-in, a superuser of the tenant who disables the operator on the Users page ends them too`;
  const RACED = '  ✗ it cannot be told whether the operator approved a connection that acts as an AI user: a mcp_grants row read from firm_db carries no approved_by — the column was there a moment before; run this again';
  const UNKNOWN = '  ✗ it cannot be told whether the operator approved a connection that acts as an AI user: mcp_grants in firm_db has no approved_by column — run scripts/aiUserB1Migrate.js on this tenant first';

  test('nobody approved anything: GO, and no statement names the column', async () => {
    for (const grants of [[], [{ id: 1, user_id: 5, approved_by: null }, { id: 2, user_id: 9, approved_by: 6 }, { id: 3, user_id: 9, approved_by: 0 }]]) {
      const { r, sent } = await check({ grants });
      expect(r).toMatchObject({ ok: true, changed: false, problem: null, pending: 2 });
      expect(sent.filter((s) => /approved_by/.test(s))).toEqual([]);
      expect(sent.filter((s) => !/^SELECT\b/.test(s))).toEqual([]);
    }
  });

  test('a live connection the operator approved: stopped, counted, said — whoever it acts as, and as a number or as text', async () => {
    const one = await check({ grants: [{ id: 1, user_id: 9, approved_by: prov.OPERATOR_USER }, { id: 2, user_id: 9, approved_by: 6 }] });
    expect(one.r).toMatchObject({ ok: false, changed: false, problem: '1 thing(s) in the way' });
    expect(one.lines).toEqual([APPROVED(1)]);
    const two = await check({ grants: [{ id: 1, user_id: 9, approved_by: 1 }, { id: 2, user_id: 0, approved_by: '1' }] });
    expect(two.lines).toEqual([APPROVED(2)]);
    // beside the operator's own live connection, both are said
    const both = await check({ own: 1, grants: [{ id: 1, user_id: 9, approved_by: 1 }] });
    expect(both.r.problem).toBe('2 thing(s) in the way');
    expect(both.lines[1]).toBe(APPROVED(1));
  });

  test('a schema without the column, or an answer that is not "one": not known — stopped with the reason, and the grants are not read', async () => {
    for (const column of [0, 2, null]) {
      const { r, sent, lines } = await check({ column, grants: [{ id: 1, user_id: 9, approved_by: 1 }] });
      expect([column, r.ok, r.problem]).toEqual([column, false, '1 thing(s) in the way']);
      expect(lines).toEqual([UNKNOWN]);
      expect(sent.filter((s) => /SELECT \* FROM/.test(s))).toEqual([]);
    }
  });

  test('a row that came back without the property (the column went between the probe and the read): not known — stopped, never "approved by nobody"', async () => {
    for (const grants of [[{ id: 1, user_id: 9 }], [{ id: 1, user_id: 9, approved_by: 6 }, { id: 2, user_id: 9 }], [{ id: 1, user_id: 9, approved_by: 1 }, { id: 2, user_id: 9 }], [null]]) {
      const { r, lines } = await check({ grants });
      expect([r.ok, r.problem]).toEqual([false, '1 thing(s) in the way']);
      expect(lines).toEqual([RACED]);
    }
    // an inherited property is not the row's own
    const { lines } = await check({ grants: [Object.create({ approved_by: null })] });
    expect(lines).toEqual([RACED]);
  });

  test('the rule is the app\'s own: approverOf of services/mcpOauthTokens.js, asked of rows read whole (source)', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'services/platform/provisionTenant.js'), 'utf8');
    const fn = src.slice(src.indexOf('async function operatorState(ctx, db) {'), src.indexOf(' * Let the platform operator sign in to a tenant'));
    expect(fn).toContain("const { approverOf } = require('../mcpOauthTokens');");
    expect(fn).toContain('const open = await ctx.send(`SELECT * FROM ${q(db)}.\\`mcp_grants\\` WHERE revoked_at IS NULL`);');
    expect(fn).toContain('const approved = open.filter((g) => approverOf(g) === OPERATOR_USER).length;');
    expect(fn.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')).not.toMatch(/approved_by/);
    // the third way out the message names is real: the Disable button's route ends what the user approved, before anything else
    const users = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes/admin.users.js'), 'utf8');
    const disable = users.slice(users.indexOf("router.post('/api/admin/users/:id/disable'"), users.indexOf("router.post('/api/admin/users/:id/enable'"));
    expect(disable).toContain("await endConnections(req, id, 'user_disabled');");
    expect(require('fs').readFileSync(require('path').join(__dirname, '..', 'services/mcpOauthTokens.js'), 'utf8')).toContain("const rows = reason === 'user_disabled' ? [...own, ...await approvedForAi(conn, userId, own)]");   // by name only through APPROVER_COLUMN, a bound value
  });
});
