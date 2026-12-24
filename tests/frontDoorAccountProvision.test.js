// tests/frontDoorAccountProvision.test.js
//
/**
 * scripts/frontDoorAccountProvision.js without a database: the grant list,
 * the reading of SHOW GRANTS lines, the revokes, and the names refused before
 * any statement. The account itself is proven on a real engine in
 * tests/frontDoorAccountProvision.mysql.test.js.
 */
'use strict';

const P = require('../scripts/frontDoorAccountProvision');

describe('frontDoorAccountProvision: the grant list and reading SHOW GRANTS (no database)', () => {
  const p = P.plan('firm_db', 'reg_db');
  const lines = [
    'GRANT USAGE ON *.* TO `yc_hosts`@`%`',
    'GRANT SELECT, INSERT, UPDATE ON `firm_db`.`hosts` TO `yc_hosts`@`%`',
    'GRANT SELECT ON `firm_db`.`app_settings` TO `yc_hosts`@`%`',
    'GRANT SELECT, UPDATE (`updated_by`) ON `firm_db`.`brands` TO `yc_hosts`@`%`',
    'GRANT SELECT ON `reg_db`.`tenants` TO `yc_hosts`@`%`',
    'GRANT SELECT, INSERT, UPDATE ON `reg_db`.`tenant_hosts` TO `yc_hosts`@`%`',
  ];

  test('the list is five tables, no DELETE, no schema-wide grant, nothing on tenant_credentials, no write to app_settings', () => {
    expect(p.map((g) => `${g.schema}.${g.table}:${g.privs.join('+')}`)).toEqual([
      'firm_db.hosts:SELECT+INSERT+UPDATE', 'firm_db.app_settings:SELECT', 'firm_db.brands:SELECT+UPDATE (updated_by)',
      'reg_db.tenants:SELECT', 'reg_db.tenant_hosts:SELECT+INSERT+UPDATE',
    ]);
    const text = P.grantStatements(p, "'a'@'%'").join('\n');
    expect(text).not.toMatch(/DELETE|ALL|\.\*|tenant_credentials|GRANT OPTION/);
    expect(text).toContain('GRANT SELECT, UPDATE (`updated_by`) ON `firm_db`.`brands` TO');
    expect(text.match(/UPDATE/g)).toHaveLength(3);          // hosts, tenant_hosts, and the one brands column
  });

  test('exactly the list reads as no difference, in any privilege order', () => {
    expect(P.grantDiff(lines, p)).toEqual([]);
    const shuffled = lines.map((l) => l.replace('SELECT, INSERT, UPDATE', 'UPDATE, SELECT, INSERT').replace('SELECT, UPDATE (`updated_by`)', 'UPDATE (`updated_by`), SELECT'));
    expect(P.grantDiff(shuffled, p)).toEqual([]);
  });

  test('a line more, a privilege more, a line less and an unreadable line are each named', () => {
    expect(P.grantDiff([...lines, 'GRANT SELECT ON `reg_db`.`tenant_credentials` TO `yc_hosts`@`%`'], p)).toEqual(['holds SELECT on reg_db.tenant_credentials, which is not in the list']);
    expect(P.grantDiff(lines.map((l) => l.replace('GRANT SELECT ON `firm_db`.`app_settings`', 'GRANT SELECT, DELETE ON `firm_db`.`app_settings`')), p)).toEqual(['holds DELETE, SELECT on firm_db.app_settings; the list says SELECT']);
    // a column grant is read by its columns: another column, one column more, or the whole table are each a difference
    for (const [have, said] of [['UPDATE (`active`)', 'SELECT, UPDATE (active)'], ['UPDATE (`active`, `updated_by`)', 'SELECT, UPDATE (active, updated_by)'], ['UPDATE', 'SELECT, UPDATE']]) {
      expect(P.grantDiff(lines.map((l) => l.replace('UPDATE (`updated_by`)', have)), p)).toEqual([`holds ${said} on firm_db.brands; the list says SELECT, UPDATE (updated_by)`]);
    }
    expect(P.grantDiff([...lines.slice(0, 5), 'GRANT SELECT, INSERT, UPDATE ON `reg_db`.`tenant hosts` TO `yc_hosts`@`%`'], p)).toEqual(['holds INSERT, SELECT, UPDATE on reg_db.tenant hosts, which is not in the list', 'lacks INSERT, SELECT, UPDATE on reg_db.tenant_hosts']);
    expect(P.grantDiff(lines.slice(0, 5), p)).toEqual(['lacks INSERT, SELECT, UPDATE on reg_db.tenant_hosts']);
    expect(P.grantDiff([...lines, 'GRANT `some_role`@`%` TO `yc_hosts`@`%`'], p)).toEqual([expect.stringMatching(/^a grant line this script cannot read/)]);
    expect(P.grantDiff(['GRANT SELECT ON *.* TO `yc_hosts`@`%`', ...lines.slice(1)], p)).toEqual(['holds SELECT on *.*, which is not in the list']);
    expect(P.grantDiff(lines.map((l) => (/tenants/.test(l) ? l + ' WITH GRANT OPTION' : l)), p)).toEqual(['holds GRANT OPTION, SELECT on reg_db.tenants; the list says SELECT']);
  });

  test('the revokes undo every line, the grant option included; a role or a partial revoke throws', () => {
    const acct = "'yc_hosts'@'%'";
    expect(P.revokesFor([
      'GRANT USAGE ON *.* TO `yc_hosts`@`%`',
      'GRANT SELECT, UPDATE (`updated_by`) ON `firm_db`.`brands` TO `yc_hosts`@`%`',
      'GRANT SELECT ON `reg_db`.`tenants` TO `yc_hosts`@`%` WITH GRANT OPTION',
    ], acct)).toEqual([
      "REVOKE SELECT, UPDATE (`updated_by`) ON `firm_db`.`brands` FROM 'yc_hosts'@'%'",
      "REVOKE SELECT ON `reg_db`.`tenants` FROM 'yc_hosts'@'%'",
      "REVOKE GRANT OPTION ON `reg_db`.`tenants` FROM 'yc_hosts'@'%'",
    ]);
    expect(P.revokesFor(['GRANT USAGE ON *.* TO `yc_hosts`@`%` WITH GRANT OPTION'], acct)).toEqual(["REVOKE GRANT OPTION ON *.* FROM 'yc_hosts'@'%'"]);
    expect(() => P.revokesFor(['GRANT `some_role`@`%` TO `yc_hosts`@`%`'], acct)).toThrow(/cannot undo/);
    expect(() => P.revokesFor(['REVOKE SELECT ON `mysql`.* FROM `yc_hosts`@`%`'], acct)).toThrow(/cannot undo/);
  });

  test('names that are not plain are refused before any statement', async () => {
    const conn = { query: () => { throw new Error('no statement may run'); } };
    const base = { db: 'firm_db', registry: 'reg_db', log: () => {} };
    await expect(P.run(conn, { ...base, userName: "x'y" })).rejects.toThrow(/HOSTS_DB_USER/);
    await expect(P.run(conn, { ...base, userHost: "a'b" })).rejects.toThrow(/HOSTS_DB_HOST/);
    await expect(P.run(conn, { ...base, registry: 'Reg`x' })).rejects.toThrow(/registry schema name/);
    await expect(P.run(conn, { ...base, db: 'a b' })).rejects.toThrow(/tenant database name/);
    await expect(P.run(conn, { ...base, registry: 'firm_db' })).rejects.toThrow(/same schema/);
  });
});
