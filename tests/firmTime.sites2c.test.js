// tests/firmTime.sites2c.test.js
//
/**
 * Tenancy T8d-2c — the modules that kept env FIRM_TIMEZONE in a module-scope
 * constant now ask lib/firmTime.js firmTz() at the point of use.
 *
 * What is pinned, at fixed instants on both sides of the two 2026 clock
 * changes (2026-03-08 07:00Z, 2026-11-01 06:00Z) and of a firm-local midnight:
 *   - THE IMPLICIT TENANT, env unset: every output below is the literal it was
 *     BEFORE the change. `ONE` was written by this same file run on the base
 *     commit (a2e4e62, the captures still in place) — the part of this file
 *     above the "per tenant" describe passes there unchanged, which is the
 *     base-vs-branch comparison. `T8D2C_DUMP=<path>` writes what a run
 *     computed, which is how the literals were taken; the assertions run
 *     either way.
 *   - the implicit tenant with env FIRM_TIMEZONE=Asia/Jerusalem: `TWO`, also
 *     taken on the base commit (env set before the modules load).
 *   - A SECOND TENANT whose row says Asia/Jerusalem gets exactly `TWO` at
 *     every site, with env unset AND with env naming a third zone; nothing it
 *     is given names America/Detroit or an Eastern abbreviation; and the
 *     implicit tenant, asked again in the same process, still gets `ONE` —
 *     no module remembers a zone.
 *   - env changed AFTER the modules loaded is honoured (read per call).
 *   - the two exports of the constant are gone.
 *
 * Sites, one or more per kind of use: Luxon setZone + format
 * (lib/caseyCardPreview firmTime, routes/api.keyRenewalRequests buildEmail),
 * a date read IN the zone and "today" windows (followupActionService
 * snoozeUntil, followupListService daysOpen, followupTriageService
 * effectivePriority), filename dates (emailAttachmentFilingService
 * renderFolder, esignFilingService buildFilename — with a date and with the
 * clock), Intl toLocaleString (emailAttachmentNotice render), a default
 * parameter (calendarService nextOpenTime), night hours (sendGate releaseAt),
 * and text that names the zone (casey/loop contextBlock).
 *
 * Modules are loaded fresh per test (the tenant registry counts objects ever
 * made). No pool is opened: the second tenant's settings come from a fake
 * through firmConfig's own seam; the implicit tenant has none (calendarService
 * then keeps no closed days, its jest rule). Zones are public IANA names.
 * Mutation-checked by jest exit code (T8d-2c report).
 *
 * Run:  npx jest --maxWorkers=2 tests/firmTime.sites2c.test.js
 */
'use strict';

jest.setTimeout(20000);

const I = Object.freeze({
  marBefore: new Date('2026-03-08T06:59:59Z'),   // 01:59:59 EST
  marAfter:  new Date('2026-03-08T07:00:00Z'),   // 03:00:00 EDT
  novBefore: new Date('2026-11-01T05:59:59Z'),   // 01:59:59 EDT
  novAfter:  new Date('2026-11-01T06:00:00Z'),   // 01:00:00 EST
  marNight:  new Date('2026-03-08T04:30:00Z'),   // 23:30 the evening before, Eastern
  novNight:  new Date('2026-11-01T03:30:00Z'),   // 23:30 the evening before, Eastern
});
const each = (fn) => Object.fromEntries(Object.entries(I).map(([k, d]) => [k, fn(d)]));
const or = (fn) => { try { return fn(); } catch (err) { return `threw: ${err.message}`; } };

let envBackup;
beforeEach(() => {
  envBackup = process.env.FIRM_TIMEZONE;
  delete process.env.FIRM_TIMEZONE;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  if (envBackup === undefined) delete process.env.FIRM_TIMEZONE; else process.env.FIRM_TIMEZONE = envBackup;
  jest.restoreAllMocks();
});

function load() {
  jest.resetModules();
  return {
    tenant: require('../lib/tenant'),
    fc: require('../lib/firmConfig'),
    preview: require('../lib/caseyCardPreview'),
    renewal: require('../routes/api.keyRenewalRequests'),
    act: require('../services/followupActionService'),
    list: require('../services/followupListService'),
    triage: require('../services/followupTriageService'),
    filing: require('../services/emailAttachmentFilingService'),
    esign: require('../services/esignFilingService'),
    notice: require('../services/emailAttachmentNotice'),
    calendar: require('../services/calendarService'),
    gate: require('../services/sendGate'),
    loop: require('../services/casey/loop'),
  };
}

/** Every site's output at the fixed instants. The clock, where a site reads it, stands at `marNight`. */
async function compute(m) {
  jest.spyOn(Date, 'now').mockReturnValue(I.marNight.getTime());
  const key = { id: 4, label: 'k', key_prefix: 'pfx', scopes: 'sql.ro', expires_at: null, last_used_at: null };
  const request = { id: 9, requested_ttl_min: 60, reason: 'a reason of some length', request_ip: '10.0.0.9' };
  const out = {
    cardPreview: each((d) => m.preview.firmTime(d.toISOString())),
    renewalMail: each((d) => {
      const mail = m.renewal._test.buildEmail({ request, key: { ...key, expires_at: d, last_used_at: d }, caps: { default_minutes: 60, max_minutes: 240 }, now: 0 });
      return mail.text.split('\n').filter((l) => /^(Expires|Expired|Last used):/.test(l)).join(' | ');
    }),
    snoozeSameDay: each((d) => or(() => m.act.snoozeUntil(d.toISOString().slice(0, 10), d).toISOString())),
    snoozeNextDay: each((d) => or(() => m.act.snoozeUntil(new Date(d.getTime() + 86400000).toISOString().slice(0, 10), d).toISOString())),
    daysOpen: { mar: m.list.daysOpen(new Date('2026-03-07T06:00:00Z'), I.marNight), nov: m.list.daysOpen(new Date('2026-10-31T05:00:00Z'), I.novNight) },
    priority: { mar: m.triage.effectivePriority('low', ['2026-03-11'], I.marNight, 3), nov: m.triage.effectivePriority('low', ['2026-11-04'], I.novNight, 3) },
    folder: each((d) => m.filing.renderFolder('Emailed {yymmdd} - {yyyy-mm-dd}', { date: d, sender: 'x' })),
    folderByClock: m.filing.renderFolder('Emailed {yyyy-mm-dd}', { sender: 'x' }),
    signedName: each((d) => m.esign.buildFilename({ completedAt: d, documentName: 'Retainer', suffix: 'signed', ext: 'pdf' })),
    signedNameByClock: m.esign.buildFilename({ documentName: 'Retainer', suffix: 'signed', ext: 'pdf' }),
    notice: each((d) => {
      const html = JSON.stringify(m.notice.render({ result: { date: d, from: { name: 'A Sender' } } }));
      return (html.match(/[A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{4}[^<"\\]{0,4}\d{1,2}:\d\d[^<"\\]{0,3}[AP]M ET/) || ['(no time found)'])[0].replace(/\s/g, ' ');
    }),
    nextOpen: {},
    release: each((d) => m.gate.releaseAt(() => ({ state: 'open' }), d, () => false, 'reopen', { night: ['21:00', '08:00'], to: '5550100' }).toISOString()),
    context: each((d) => {
      const cb = m.loop.contextBlock({ auth: { type: 'jwt', userId: 6, username: 'IT', roles: [] }, headers: {}, tenant: undefined, now: d, context: null });
      return [cb.text.split('\n')[1], cb.meta.zone];
    }),
  };
  for (const [k, d] of Object.entries(I)) out.nextOpen[k] = (await m.calendar.nextOpenTime(d, { dayWindow: { start: 9, end: 17 } })).toISOString();
  return out;
}

function dump(name, got) {
  if (!process.env.T8D2C_DUMP) return;
  const fs = require('fs');
  let all = {};
  try { all = JSON.parse(fs.readFileSync(process.env.T8D2C_DUMP, 'utf8')); } catch (_) { /* first write */ }
  all[name] = got;
  fs.writeFileSync(process.env.T8D2C_DUMP, JSON.stringify(all, null, 2));
}

// Taken on the base commit — see the header. Do not edit to make a run pass.
const ONE = {
  cardPreview: {
    marBefore: "Sun Mar 8, 1:59 AM",
    marAfter: "Sun Mar 8, 3:00 AM",
    novBefore: "Sun Nov 1, 1:59 AM",
    novAfter: "Sun Nov 1, 1:00 AM",
    marNight: "Sat Mar 7, 11:30 PM",
    novNight: "Sat Oct 31, 11:30 PM",
  },
  renewalMail: {
    marBefore: "Expires:    Sun Mar 8, 2026 1:59 AM EST | Last used:  Sun Mar 8, 2026 1:59 AM EST",
    marAfter: "Expires:    Sun Mar 8, 2026 3:00 AM EDT | Last used:  Sun Mar 8, 2026 3:00 AM EDT",
    novBefore: "Expires:    Sun Nov 1, 2026 1:59 AM EDT | Last used:  Sun Nov 1, 2026 1:59 AM EDT",
    novAfter: "Expires:    Sun Nov 1, 2026 1:00 AM EST | Last used:  Sun Nov 1, 2026 1:00 AM EST",
    marNight: "Expires:    Sat Mar 7, 2026 11:30 PM EST | Last used:  Sat Mar 7, 2026 11:30 PM EST",
    novNight: "Expires:    Sat Oct 31, 2026 11:30 PM EDT | Last used:  Sat Oct 31, 2026 11:30 PM EDT",
  },
  snoozeSameDay: {
    marBefore: "threw: until must be after today",
    marAfter: "threw: until must be after today",
    novBefore: "threw: until must be after today",
    novAfter: "threw: until must be after today",
    marNight: "2026-03-08T05:00:00.000Z",
    novNight: "2026-11-01T04:00:00.000Z",
  },
  snoozeNextDay: {
    marBefore: "2026-03-09T04:00:00.000Z",
    marAfter: "2026-03-09T04:00:00.000Z",
    novBefore: "2026-11-02T05:00:00.000Z",
    novAfter: "2026-11-02T05:00:00.000Z",
    marNight: "2026-03-09T04:00:00.000Z",
    novNight: "2026-11-02T05:00:00.000Z",
  },
  daysOpen: {"mar": 0, "nov": 0},
  priority: {"mar": "low", "nov": "low"},
  folder: {
    marBefore: "Emailed 260308 - 2026-03-08",
    marAfter: "Emailed 260308 - 2026-03-08",
    novBefore: "Emailed 261101 - 2026-11-01",
    novAfter: "Emailed 261101 - 2026-11-01",
    marNight: "Emailed 260307 - 2026-03-07",
    novNight: "Emailed 261031 - 2026-10-31",
  },
  folderByClock: "Emailed 2026-03-07",
  signedName: {
    marBefore: "2026-03-08 Retainer (signed).pdf",
    marAfter: "2026-03-08 Retainer (signed).pdf",
    novBefore: "2026-11-01 Retainer (signed).pdf",
    novAfter: "2026-11-01 Retainer (signed).pdf",
    marNight: "2026-03-07 Retainer (signed).pdf",
    novNight: "2026-10-31 Retainer (signed).pdf",
  },
  signedNameByClock: "2026-03-07 Retainer (signed).pdf",
  notice: {
    marBefore: "Sun, Mar 8, 2026, 1:59 AM ET",
    marAfter: "Sun, Mar 8, 2026, 3:00 AM ET",
    novBefore: "Sun, Nov 1, 2026, 1:59 AM ET",
    novAfter: "Sun, Nov 1, 2026, 1:00 AM ET",
    marNight: "Sat, Mar 7, 2026, 11:30 PM ET",
    novNight: "Sat, Oct 31, 2026, 11:30 PM ET",
  },
  nextOpen: {
    marBefore: "2026-03-08T13:00:00.000Z",
    marAfter: "2026-03-08T13:00:00.000Z",
    novBefore: "2026-11-01T14:00:00.000Z",
    novAfter: "2026-11-01T14:00:00.000Z",
    marNight: "2026-03-08T13:00:00.000Z",
    novNight: "2026-11-01T14:00:00.000Z",
  },
  release: {
    marBefore: "2026-03-08T13:01:27.000Z",
    marAfter: "2026-03-08T13:01:27.000Z",
    novBefore: "2026-11-01T14:01:27.000Z",
    novAfter: "2026-11-01T14:01:27.000Z",
    marNight: "2026-03-08T13:01:27.000Z",
    novNight: "2026-11-01T14:01:27.000Z",
  },
  context: {
    marBefore: ["Now: Sunday 2026-03-08 01:59 EST (America/Detroit); UTC 2026-03-08T06:59:59Z", "America/Detroit"],
    marAfter: ["Now: Sunday 2026-03-08 03:00 EDT (America/Detroit); UTC 2026-03-08T07:00:00Z", "America/Detroit"],
    novBefore: ["Now: Sunday 2026-11-01 01:59 EDT (America/Detroit); UTC 2026-11-01T05:59:59Z", "America/Detroit"],
    novAfter: ["Now: Sunday 2026-11-01 01:00 EST (America/Detroit); UTC 2026-11-01T06:00:00Z", "America/Detroit"],
    marNight: ["Now: Saturday 2026-03-07 23:30 EST (America/Detroit); UTC 2026-03-08T04:30:00Z", "America/Detroit"],
    novNight: ["Now: Saturday 2026-10-31 23:30 EDT (America/Detroit); UTC 2026-11-01T03:30:00Z", "America/Detroit"],
  },
};
const TWO = {
  cardPreview: {
    marBefore: "Sun Mar 8, 8:59 AM",
    marAfter: "Sun Mar 8, 9:00 AM",
    novBefore: "Sun Nov 1, 7:59 AM",
    novAfter: "Sun Nov 1, 8:00 AM",
    marNight: "Sun Mar 8, 6:30 AM",
    novNight: "Sun Nov 1, 5:30 AM",
  },
  renewalMail: {
    marBefore: "Expires:    Sun Mar 8, 2026 8:59 AM GMT+2 | Last used:  Sun Mar 8, 2026 8:59 AM GMT+2",
    marAfter: "Expires:    Sun Mar 8, 2026 9:00 AM GMT+2 | Last used:  Sun Mar 8, 2026 9:00 AM GMT+2",
    novBefore: "Expires:    Sun Nov 1, 2026 7:59 AM GMT+2 | Last used:  Sun Nov 1, 2026 7:59 AM GMT+2",
    novAfter: "Expires:    Sun Nov 1, 2026 8:00 AM GMT+2 | Last used:  Sun Nov 1, 2026 8:00 AM GMT+2",
    marNight: "Expires:    Sun Mar 8, 2026 6:30 AM GMT+2 | Last used:  Sun Mar 8, 2026 6:30 AM GMT+2",
    novNight: "Expires:    Sun Nov 1, 2026 5:30 AM GMT+2 | Last used:  Sun Nov 1, 2026 5:30 AM GMT+2",
  },
  snoozeSameDay: {
    marBefore: "threw: until must be after today",
    marAfter: "threw: until must be after today",
    novBefore: "threw: until must be after today",
    novAfter: "threw: until must be after today",
    marNight: "threw: until must be after today",
    novNight: "threw: until must be after today",
  },
  snoozeNextDay: {
    marBefore: "2026-03-08T22:00:00.000Z",
    marAfter: "2026-03-08T22:00:00.000Z",
    novBefore: "2026-11-01T22:00:00.000Z",
    novAfter: "2026-11-01T22:00:00.000Z",
    marNight: "2026-03-08T22:00:00.000Z",
    novNight: "2026-11-01T22:00:00.000Z",
  },
  daysOpen: {"mar": 1, "nov": 1},
  priority: {"mar": "high", "nov": "high"},
  folder: {
    marBefore: "Emailed 260308 - 2026-03-08",
    marAfter: "Emailed 260308 - 2026-03-08",
    novBefore: "Emailed 261101 - 2026-11-01",
    novAfter: "Emailed 261101 - 2026-11-01",
    marNight: "Emailed 260308 - 2026-03-08",
    novNight: "Emailed 261101 - 2026-11-01",
  },
  folderByClock: "Emailed 2026-03-08",
  signedName: {
    marBefore: "2026-03-08 Retainer (signed).pdf",
    marAfter: "2026-03-08 Retainer (signed).pdf",
    novBefore: "2026-11-01 Retainer (signed).pdf",
    novAfter: "2026-11-01 Retainer (signed).pdf",
    marNight: "2026-03-08 Retainer (signed).pdf",
    novNight: "2026-11-01 Retainer (signed).pdf",
  },
  signedNameByClock: "2026-03-08 Retainer (signed).pdf",
  notice: {
    marBefore: "Sun, Mar 8, 2026, 8:59 AM ET",
    marAfter: "Sun, Mar 8, 2026, 9:00 AM ET",
    novBefore: "Sun, Nov 1, 2026, 7:59 AM ET",
    novAfter: "Sun, Nov 1, 2026, 8:00 AM ET",
    marNight: "Sun, Mar 8, 2026, 6:30 AM ET",
    novNight: "Sun, Nov 1, 2026, 5:30 AM ET",
  },
  nextOpen: {
    marBefore: "2026-03-08T07:00:00.000Z",
    marAfter: "2026-03-08T07:00:00.000Z",
    novBefore: "2026-11-01T07:00:00.000Z",
    novAfter: "2026-11-01T07:00:00.000Z",
    marNight: "2026-03-08T07:00:00.000Z",
    novNight: "2026-11-01T07:00:00.000Z",
  },
  release: {
    marBefore: "2026-03-08T07:01:26.000Z",
    marAfter: "2026-03-08T07:01:27.000Z",
    novBefore: "2026-11-01T07:01:27.000Z",
    novAfter: "2026-11-01T06:01:27.000Z",
    marNight: "2026-03-08T07:01:27.000Z",
    novNight: "2026-11-01T07:01:27.000Z",
  },
  context: {
    marBefore: ["Now: Sunday 2026-03-08 08:59 GMT+2 (Asia/Jerusalem); UTC 2026-03-08T06:59:59Z", "Asia/Jerusalem"],
    marAfter: ["Now: Sunday 2026-03-08 09:00 GMT+2 (Asia/Jerusalem); UTC 2026-03-08T07:00:00Z", "Asia/Jerusalem"],
    novBefore: ["Now: Sunday 2026-11-01 07:59 GMT+2 (Asia/Jerusalem); UTC 2026-11-01T05:59:59Z", "Asia/Jerusalem"],
    novAfter: ["Now: Sunday 2026-11-01 08:00 GMT+2 (Asia/Jerusalem); UTC 2026-11-01T06:00:00Z", "Asia/Jerusalem"],
    marNight: ["Now: Sunday 2026-03-08 06:30 GMT+2 (Asia/Jerusalem); UTC 2026-03-08T04:30:00Z", "Asia/Jerusalem"],
    novNight: ["Now: Sunday 2026-11-01 05:30 GMT+2 (Asia/Jerusalem); UTC 2026-11-01T03:30:00Z", "Asia/Jerusalem"],
  },
};

// ═══ RUNS ON THE BASE COMMIT TOO ══════════════════════════════════════════

describe('the implicit tenant: every output is what it was', () => {
  test('env unset → the outputs of the base commit, at every instant', async () => {
    const got = await compute(load());
    dump('ONE', got);
    expect(got).toEqual(ONE);
  });

  test('env FIRM_TIMEZONE=Asia/Jerusalem before the modules load → the base commit\'s outputs under that env', async () => {
    process.env.FIRM_TIMEZONE = 'Asia/Jerusalem';
    const got = await compute(load());
    dump('TWO', got);
    expect(got).toEqual(TWO);
  });

  test('the two sets differ at every site (the instants do tell the zones apart)', () => {
    for (const k of Object.keys(ONE)) expect([k, JSON.stringify(ONE[k])]).not.toEqual([k, JSON.stringify(TWO[k])]);
  });
});

// ═══ ONLY TRUE ONCE THE CAPTURES ARE GONE ═════════════════════════════════

describe('per tenant, read at the point of use', () => {
  // app_url: the renewal mail's link has no default for a second tenant (lib/tenantDefaults.js) — it must have its own
  const closedNone = [{ key: 'firm_timezone', value: 'Asia/Jerusalem' }, { key: 'firm_closed_days', value: '[]' }, { key: 'app_url', value: 'https://two.example.test' }];

  async function withSecond(m) {
    const two = m.tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    m.fc._test({ db: { query: async () => [closedNone] }, tenant: two });
    await m.fc.prime(two);
    return two;
  }

  test('a second tenant (row Asia/Jerusalem) gets its own zone at every site; the implicit tenant still gets its own', async () => {
    const m = load();
    const one = m.tenant.implicit();
    const two = await withSecond(m);
    const forTwo = await m.tenant.run(two, () => compute(m));
    expect(forTwo).toEqual(TWO);
    const text = JSON.stringify(forTwo);
    expect(text).not.toMatch(/America\/Detroit|\bE[SD]T\b|GMT-[45]/);
    expect(text).toContain('Asia/Jerusalem');
    // the same process, the same loaded modules, the other tenant
    expect(await m.tenant.run(one, () => compute(m))).toEqual(ONE);
    expect(await m.tenant.run(two, () => compute(m))).toEqual(TWO);
  });

  test('env names a third zone: the second tenant is not given it, the implicit tenant is', async () => {
    const m = load();
    const one = m.tenant.implicit();
    const two = await withSecond(m);
    process.env.FIRM_TIMEZONE = 'Asia/Tokyo';
    expect(await m.tenant.run(two, () => compute(m))).toEqual(TWO);
    const forOne = await m.tenant.run(one, () => compute(m));
    expect(forOne.context.marAfter[1]).toBe('Asia/Tokyo');
    for (const k of Object.keys(ONE)) expect([k, JSON.stringify(forOne[k])]).not.toEqual([k, JSON.stringify(ONE[k])]);
  });

  test('env set AFTER the modules loaded is honoured (one tenant, no ambient)', async () => {
    const m = load();
    expect(await compute(m)).toEqual(ONE);
    process.env.FIRM_TIMEZONE = 'Asia/Jerusalem';
    expect(await compute(m)).toEqual(TWO);
    delete process.env.FIRM_TIMEZONE;
    expect(await compute(m)).toEqual(ONE);
  });

  test('a second tenant whose settings hold no zone is refused at a site, never given another firm\'s', async () => {
    const m = load();
    const two = m.tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    m.fc._test({ db: { query: async () => [[]] }, tenant: two });
    await m.fc.prime(two);
    const codes = m.tenant.run(two, () => [
      () => m.act.snoozeUntil('2026-03-09', I.marNight),
      () => m.list.daysOpen(I.marBefore, I.marNight),
      () => m.filing.renderFolder('{yymmdd}', { date: I.marNight, sender: 'x' }),
      () => m.gate.releaseAt(() => ({ state: 'open' }), I.marNight, () => false, 'reopen', { night: null }),
      () => m.loop.contextBlock({ auth: { type: 'jwt', userId: 6, roles: [] }, headers: {}, tenant: two, now: I.marNight, context: null }),
    ].map((fn) => { try { fn(); return 'answered'; } catch (err) { return err.code; } }));
    expect(codes).toEqual(Array(5).fill('FIRM_TZ_UNSET'));
  });

  test('the constant is exported by neither module that exported it', () => {
    const m = load();
    expect('FIRM_TZ' in m.list).toBe(false);
    expect('FIRM_TZ' in m.loop).toBe(false);
  });
});
