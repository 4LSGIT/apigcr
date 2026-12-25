// tests/courtDocDigestService.test.js
//
// services/courtDocDigestService.js — the daily court-documents review email.
// The sweep, the mailer, the settings and the database are fakes: the db
// answers only the service's own two statements (SQL.live, SQL.user) and
// throws on anything else. Nothing reaches a database, storage or a mail
// service. The live-mode query itself is proven on a real engine by
// tests/courtDocDigest.mysql.test.js. All names and case numbers are made up.
//
//   npx jest tests/courtDocDigestService.test.js

'use strict';

const svc = require('../services/courtDocDigestService');

const NOW = new Date('2026-12-24T15:00:00.000Z');
const MIN = 60 * 1000;
const H = 60 * MIN;
const ago = (ms) => new Date(NOW.getTime() - ms);
const DOCKET = '/Law/Cases/Roe - 99-40786/Docket - Roe - 99-40786';

const T0 = 5000000;                                   // the fake clock's reading
const DEADLINE = T0 + svc.REPORT_BUDGET_MS;           // what every report-mode sweep is handed
const REVIEWER = { user: 7, user_name: 'Pat Reviewer', email: 'pat@firm.example.test' };

/** A fake world: settings, a db for the two statements, a sweep, a mailer. */
function world({ settings = {}, rows = [], user = REVIEWER, sweepResult, pages } = {}) {
  const set = { court_docs_reviewer: '7', court_docs_inbox_path: '/To Sort', court_docs_filing_enabled: '0', ...settings };
  const db = {
    query: jest.fn(async (sql, params) => {
      if (sql === svc.SQL.live) return [rows];
      if (sql === svc.SQL.user) return [user && Number(params[0]) === Number(user.user) ? [user] : []];
      throw new Error(`the fake db has no answer for: ${sql}`);
    }),
  };
  // `pages`: one answer per call, in order (the last repeats); else the one `sweepResult`
  let call = 0;
  const sweep = jest.fn(async () => {
    if (pages) return pages[Math.min(call++, pages.length - 1)];
    return sweepResult || { ok: true, dryRun: true, considered: 0, results: [], counts: { file: 0, duplicate: 0, review: 0 } };
  });
  const sendEmail = jest.fn(async () => ({ ok: true }));
  const deps = {
    clock: () => T0,
    sweep, emailService: { sendEmail },
    settings: { getSetting: async (_db, k) => (k in set ? set[k] : null) },
    fromAddress: () => 'auto@firm.example.test',
  };
  const liveQueries = () => db.query.mock.calls.filter(([sql]) => sql === svc.SQL.live);
  return { db, deps, sweep, sendEmail, liveQueries };
}

const sweepOf = (results, more = {}) => ({
  ok: true, dryRun: true, forcedDryRun: true, considered: results.length, results,
  counts: { file: 0, duplicate: 0, review: 0 }, ...more,
});
const rev = (name, reason, more = {}) => ({ name, action: 'review', reason, applied: false, ...more });
const filed = (name, doc, title) => ({
  name, action: 'file', docketKey: `99-40786#${doc}`, caseId: 'C1', title,
  filedName: `99-40786 - ${String(doc).padStart(3, '0')} - ${title}.pdf`,
  toPath: `${DOCKET}/99-40786 - ${String(doc).padStart(3, '0')} - ${title}.pdf`, applied: false,
});
const row = (id, status, more = {}) => ({
  id, original_name: `file-${id}.pdf`, status, reason: null, detail: null, docket_key: null,
  filed_name: null, to_path: null, filed_at: null, ...more,
});

/** One of everything, deliberately out of section order. */
const EVERYTHING = [
  filed('show_temp.pdf', 54, 'Notice of Hearing'),
  rev('nostamp.pdf', 'no_stamp'),
  rev('storage.pdf', 'storage_error', { docketKey: '99-40786#60', detail: 'too_many_requests' }),
  rev('empty.pdf', 'empty_file'),
  { name: 'copy.pdf', action: 'duplicate', reason: 'already_filed', docketKey: '99-40786#54', toPath: '/To Sort/Already filed/copy.pdf', applied: false },
  rev('nofolder.pdf', 'no_case_folder', { docketKey: '99-40787#3' }),
  rev('taken.pdf', 'key_taken', { docketKey: '99-40786#55' }),
  rev('nocase.pdf', 'no_case', { docketKey: '99-55555#1' }),
  rev('waiting.pdf', 'no_notice', { docketKey: '99-40786#56' }),
];

describe('who it goes to, and whether there is anything to do', () => {
  test.each([
    ['unset', { court_docs_reviewer: null }, REVIEWER],
    ['blank', { court_docs_reviewer: '  ' }, REVIEWER],
    ['not a number', { court_docs_reviewer: 'pat' }, REVIEWER],
    ['zero', { court_docs_reviewer: '0' }, { ...REVIEWER, user: 0 }],
    ['not an active staff user', {}, null],
    ['a user with no address', {}, { ...REVIEWER, email: '' }],
    ['a user whose address is not one', {}, { ...REVIEWER, email: 'pat' }],
  ])('no reviewer (%s): nothing is sent and no sweep runs', async (_n, settings, user) => {
    const w = world({ settings, user, sweepResult: sweepOf(EVERYTHING) });
    expect(await svc.build(w.db, { now: NOW }, w.deps)).toEqual({ ok: false, reason: 'no_reviewer' });
    expect(await svc.send(w.db, { now: NOW }, w.deps)).toEqual({ ok: false, reason: 'no_reviewer' });
    expect(w.sweep).not.toHaveBeenCalled();
    expect(w.sendEmail).not.toHaveBeenCalled();
    expect(w.liveQueries()).toHaveLength(0);
  });

  test('the reviewer is looked up by id with the active-staff statement', async () => {
    const w = world({ sweepResult: sweepOf(EVERYTHING) });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.recipientUserId).toBe(7);
    expect(w.db.query.mock.calls).toEqual([[svc.SQL.user, [7]]]);
    expect(svc.SQL.user).toMatch(/user_auth LIKE 'authorized%'/);
  });

  test.each([['report', '0'], ['live', '1']])('no to-sort folder (%s mode): no_inbox_path, nothing sent', async (_m, enabled) => {
    const w = world({ settings: { court_docs_inbox_path: '  ', court_docs_filing_enabled: enabled }, rows: [row(1, 'review', { reason: 'no_stamp' })], sweepResult: sweepOf(EVERYTHING) });
    expect(await svc.send(w.db, { now: NOW }, w.deps)).toEqual({ ok: false, reason: 'no_inbox_path' });
    expect(w.sweep).not.toHaveBeenCalled();
    expect(w.liveQueries()).toHaveLength(0);
    expect(w.sendEmail).not.toHaveBeenCalled();
  });

  test('the sweep\'s own refusals pass through: no_inbox_path, and a sweep that is busy', async () => {
    const a = world({ sweepResult: { ok: false, reason: 'no_inbox_path' } });
    expect(await svc.send(a.db, { now: NOW }, a.deps)).toEqual({ ok: false, reason: 'no_inbox_path' });
    const b = world({ sweepResult: { ok: true, skipped: 'busy' } });
    expect(await svc.send(b.db, { now: NOW }, b.deps)).toEqual({ ok: false, reason: 'sweep_busy' });
    expect(a.sendEmail).not.toHaveBeenCalled();
    expect(b.sendEmail).not.toHaveBeenCalled();
  });
});

describe('report mode (filing is off)', () => {
  test.each([['0'], [null], [''], ['true'], [' 1'], ['2']])('court_docs_filing_enabled = %p is report mode: a dry-run sweep, never court_doc_files', async (enabled) => {
    const w = world({ settings: { court_docs_filing_enabled: enabled }, sweepResult: sweepOf(EVERYTHING), rows: [row(1, 'filed', { filed_at: ago(H) })] });
    const out = await svc.build(w.db, { now: NOW, limit: 40 }, w.deps);
    expect(out.mode).toBe('report');
    expect(w.sweep.mock.calls).toEqual([[w.db, { dryRun: true, limit: 40, now: NOW, deadlineMs: DEADLINE }]]);
    expect(w.liveQueries()).toHaveLength(0);
  });

  test('the sweep limit defaults to 100', async () => {
    const w = world();
    await svc.build(w.db, { now: NOW }, w.deps);
    expect(w.sweep.mock.calls[0][1]).toEqual({ dryRun: true, limit: 100, now: NOW, deadlineMs: DEADLINE });
  });

  test('every section, in order, with what applies to each row', async () => {
    const w = world({ sweepResult: sweepOf(EVERYTHING) });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.ok).toBe(true);
    expect(out.subject).toBe('Court documents — 7 to review, 1 would be filed (report only)');
    expect(out.counts).toEqual({ review: 7, escalate: 2, other: 3, empty: 1, named: 0, noStamp: 1, filed: 1, duplicate: 1 });
    expect(out.empty).toBe(false);
    expect(out.text).toBe([
      'Nothing has been moved. This is what the filing sweep would do.',
      '',
      'NEEDS A PERSON — NO CASE OR NO CASE FOLDER',
      'A case or a case folder is never created automatically. Once it exists, the sweep files these by itself.',
      '- nofolder.pdf — 99-40787#3',
      '    The case has no folder on record.',
      '- nocase.pdf — 99-55555#1',
      '    No case in YisraCase has this case number.',
      '',
      'NEEDS A PERSON — OTHER',
      '',
      'key_taken: A different file is already filed for this docket entry. Compare the two and keep the right one.',
      '- taken.pdf — 99-40786#55',
      '',
      'no_notice: No notice of electronic filing has been matched to it yet, so it has no title. This is retried automatically.',
      '- waiting.pdf — 99-40786#56',
      '',
      'storage_error: The file storage did not answer, or refused. This is retried automatically.',
      '- storage.pdf — 99-40786#60',
      '    too_many_requests',
      '',
      'EMPTY DOWNLOADS',
      'These files hold nothing. Download these again.',
      '- empty.pdf — no docket number read',
      '',
      'NO COURT STAMP',
      '1 file has no court filing stamp, so the sweep cannot tell what it is.',
      '- nostamp.pdf',
      '',
      'WOULD BE FILED',
      '- show_temp.pdf — 99-40786#54',
      '    would be named 99-40786 - 054 - Notice of Hearing.pdf — in Roe - 99-40786 / Docket - Roe - 99-40786',
      '- copy.pdf — 99-40786#54',
      '    already filed — would be moved to Already filed',
    ].join('\n'));

    // the HTML carries the same sections in the same order, first line first
    const at = (s) => { const i = out.html.indexOf(s); expect([s, i >= 0]).toEqual([s, true]); return i; };
    const order = [
      'Nothing has been moved. This is what the filing sweep would do.',
      'Needs a person — no case or no case folder', 'nofolder.pdf', 'nocase.pdf',
      'Needs a person — other', 'key_taken:', 'taken.pdf', 'no_notice:', 'waiting.pdf', 'storage_error:', 'storage.pdf', 'too_many_requests',
      'Empty downloads', 'empty.pdf', 'No court stamp', 'nostamp.pdf',
      'Would be filed', 'show_temp.pdf', 'Roe - 99-40786 / Docket - Roe - 99-40786', 'copy.pdf', 'would be moved to Already filed',
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(out.html).not.toContain('/Law/Cases');                       // the folder and its parent, not the whole path
  });

  test('an empty section is left out; every reason of "other" has its explanation, in the listed order', async () => {
    const reasons = ['moving', 'move_unconfirmed', 'storage_error', 'parse_failed', 'no_notice', 'too_large', 'mixed', 'docket_folder_ambiguous', 'name_taken', 'key_taken'];
    const w = world({ sweepResult: sweepOf([rev('odd.pdf', 'some_new_reason'), ...reasons.map((r) => rev(`${r}.pdf`, r))]) });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.counts).toMatchObject({ review: 11, other: 11, escalate: 0, empty: 0, noStamp: 0, filed: 0 });
    for (const t of ['no case or no case folder', 'EMPTY DOWNLOADS', 'NO COURT STAMP', 'WOULD BE FILED', 'Empty downloads', 'Would be filed']) {
      expect(out.text).not.toContain(t);
      expect(out.html).not.toContain(t);
    }
    const groups = out.text.split('\n').filter((l) => /^[a-z_]+: /.test(l)).map((l) => l.split(':')[0]);
    expect(groups).toEqual([...reasons].reverse().concat('some_new_reason'));
    expect(out.text).toContain('no_notice: No notice of electronic filing has been matched to it yet, so it has no title. This is retried automatically.');
    expect(out.text).toContain('some_new_reason: The sweep recorded a reason this email has no explanation for.');
    expect(new Set(out.text.split('\n').filter((l) => /^[a-z_]+: /.test(l)).map((l) => l.replace(/^[a-z_]+: /, ''))).size).toBe(11);
  });

  test('a section lists SECTION_CAP rows, then says how many more', async () => {
    const C = svc.SECTION_CAP;
    expect(C).toBe(300);
    const many = Array.from({ length: C + 1 }, (_, i) => rev(`n${i}.pdf`, 'no_stamp'));
    const exact = Array.from({ length: C }, (_, i) => rev(`e${i}.pdf`, 'empty_file'));
    const files = Array.from({ length: C - 1 }, (_, i) => filed(`f${i}.pdf`, i + 1, 'Order'));
    const dups = Array.from({ length: 3 }, (_, i) => ({ name: `d${i}.pdf`, action: 'duplicate', docketKey: '99-40786#1' }));
    const w = world({ sweepResult: sweepOf([...many, ...exact, ...files, ...dups]) });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    const lines = out.text.split('\n');
    const section = (title) => { const a = lines.indexOf(title); const b = lines.indexOf('', a); return lines.slice(a, b === -1 ? lines.length : b); };

    const noStamp = section('NO COURT STAMP');
    expect(noStamp.filter((l) => l.startsWith('- '))).toHaveLength(C);
    expect(noStamp[noStamp.length - 1]).toBe('…and 1 more');
    expect(noStamp).toContain(`- n${C - 1}.pdf`);
    expect(out.text).not.toContain(`n${C}.pdf`);
    expect(out.html).not.toContain(`n${C}.pdf`);
    expect(noStamp).toContain(`${C + 1} files have no court filing stamp, so the sweep cannot tell what they are.`);   // the count is the real one

    const empty = section('EMPTY DOWNLOADS');                           // exactly the cap: all listed, no "more"
    expect(empty.filter((l) => l.startsWith('- '))).toHaveLength(C);
    expect(empty.join('\n')).not.toContain('more');

    const would = section('WOULD BE FILED');                            // C-1 files + 3 copies share the cap
    expect(would.filter((l) => l.startsWith('- '))).toHaveLength(C);
    expect(would).toContain('- d0.pdf — 99-40786#1');
    expect(would.join('\n')).not.toContain('d1.pdf');
    expect(would[would.length - 1]).toBe('…and 2 more');
    expect(out.html).toContain('…and 2 more');
    expect(out.counts).toMatchObject({ noStamp: C + 1, empty: C, filed: C - 1, duplicate: 3, review: 2 * C + 1 });
  });

  const NOTE = 'There are more files in the folder than this email covers.';
  const idd = (name, reason, more = {}) => rev(name, reason, { externalId: `id:${name}`, ...more });

  test('a sweep that read everything says nothing more; a folder listing cut short is said', async () => {
    const full = world({ sweepResult: sweepOf([rev('a.pdf', 'no_stamp'), rev('b.pdf', 'no_stamp')]) });
    const out = await svc.build(full.db, { now: NOW, limit: 2 }, full.deps);   // exactly the limit, and nothing left
    expect(out.text).not.toContain(NOTE);
    expect(full.sweep).toHaveBeenCalledTimes(1);
    const cut = world({ sweepResult: sweepOf([rev('a.pdf', 'no_stamp')], { truncated: true }) });
    expect((await svc.build(cut.db, { now: NOW }, cut.deps)).html).toContain(NOTE);
  });

  test('a backlog is paged: each further sweep is told to skip what was already reported, and every page is in the email', async () => {
    const w = world({ pages: [
      sweepOf([idd('a.pdf', 'no_stamp'), idd('b.pdf', 'empty_file')], { more: true }),
      sweepOf([idd('c.pdf', 'no_stamp')], { more: true }),
      sweepOf([{ ...filed('d.pdf', 54, 'Notice of Hearing'), externalId: 'id:d.pdf' }]),
    ] });
    const out = await svc.build(w.db, { now: NOW, limit: 2 }, w.deps);
    expect(w.sweep.mock.calls.map((c) => c[1])).toEqual([
      { dryRun: true, limit: 2, now: NOW, deadlineMs: DEADLINE },
      { dryRun: true, limit: 2, now: NOW, deadlineMs: DEADLINE, skip: ['id:a.pdf', 'id:b.pdf'] },
      { dryRun: true, limit: 2, now: NOW, deadlineMs: DEADLINE, skip: ['id:a.pdf', 'id:b.pdf', 'id:c.pdf'] },
    ]);
    expect(out.counts).toMatchObject({ review: 3, noStamp: 2, empty: 1, filed: 1 });
    expect(out.subject).toBe('Court documents — 3 to review, 1 would be filed (report only)');
    for (const name of ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf']) expect(out.text).toContain(name);
    expect(out.text).not.toContain(NOTE);
  });

  test('at most 5 pages: with files still left after that, the counts are of what was read and the email says it was cut short', async () => {
    let n = 0;
    const w = world();
    w.sweep.mockImplementation(async () => sweepOf([idd(`f${n++}.pdf`, 'no_stamp')], { more: true }));
    const out = await svc.build(w.db, { now: NOW, limit: 1 }, w.deps);
    expect(svc.REPORT_PAGES).toBe(5);
    expect(svc.REPORT_BUDGET_MS).toBe(8 * 60 * 1000);   // under the 15 min stuck-job recovery and the 900 s request limit
    expect(w.sweep).toHaveBeenCalledTimes(5);
    expect(w.sweep.mock.calls[4][1].skip).toEqual(['id:f0.pdf', 'id:f1.pdf', 'id:f2.pdf', 'id:f3.pdf']);
    expect(out.counts).toMatchObject({ review: 5, noStamp: 5 });
    expect(out.subject).toBe('Court documents — 5 to review, 0 would be filed (report only)');
    expect(out.text.split('\n')[1]).toBe(NOTE);
    expect(out.html).toContain(NOTE);
  });

  test('no further page starts once the run has taken its time budget: what was read is sent, marked cut short', async () => {
    let n = 0;
    let t = 0;
    const w = world();
    w.sweep.mockImplementation(async () => { t += svc.REPORT_BUDGET_MS / 2; return sweepOf([idd(`f${n++}.pdf`, 'no_stamp')], { more: true }); });
    const out = await svc.build(w.db, { now: NOW, limit: 1 }, { ...w.deps, clock: () => t });
    expect(w.sweep).toHaveBeenCalledTimes(2);   // the second page ended at the budget
    expect(out.counts).toMatchObject({ review: 2, noStamp: 2 });
    expect(out.text.split('\n')[1]).toBe(NOTE);
  });

  test.each([
    ['is busy', { ok: true, skipped: 'busy' }],
    ['fails', { ok: false, reason: 'no_inbox_path' }],
    ['answers nothing', null],
  ])('a later page that %s: what was read is still sent, marked cut short', async (_n, second) => {
    const w = world({ pages: [sweepOf([idd('a.pdf', 'no_stamp')], { more: true }), second] });
    const out = await svc.build(w.db, { now: NOW, limit: 1 }, w.deps);
    expect(out.ok).toBe(true);
    expect(w.sweep).toHaveBeenCalledTimes(2);
    expect(out.counts).toMatchObject({ review: 1, noStamp: 1 });
    expect(out.text).toContain(NOTE);
  });

  test('every page is handed ONE deadline — the run\'s start plus the budget — and a page the sweep cut at it ends the email, marked cut short', async () => {
    let t = 7000;
    const w = world();
    // the first page runs past the budget inside the sweep, which stops itself and says more
    w.sweep.mockImplementation(async () => { t += svc.REPORT_BUDGET_MS + 1; return sweepOf([idd('a.pdf', 'no_stamp')], { more: true }); });
    const out = await svc.build(w.db, { now: NOW, limit: 100 }, { ...w.deps, clock: () => t });
    expect(w.sweep.mock.calls.map((c) => c[1].deadlineMs)).toEqual([7000 + svc.REPORT_BUDGET_MS]);
    expect(out.counts).toMatchObject({ review: 1, noStamp: 1 });
    expect(out.text.split('\n')[1]).toBe(NOTE);

    let u = 7000;
    const paged = world();
    paged.sweep.mockImplementation(async () => { u += 1000; return sweepOf([idd(`f${u}.pdf`, 'no_stamp')], { more: u < 9000 }); });
    await svc.build(paged.db, { now: NOW, limit: 1 }, { ...paged.deps, clock: () => u });
    expect(paged.sweep.mock.calls.map((c) => c[1].deadlineMs)).toEqual([7000 + svc.REPORT_BUDGET_MS, 7000 + svc.REPORT_BUDGET_MS]);
  });

  test('live mode runs no sweep, so no deadline is handed to anything', async () => {
    const w = world({ settings: { court_docs_filing_enabled: '1' }, rows: [row(1, 'review', { reason: 'no_stamp' })] });
    await svc.build(w.db, { now: NOW }, w.deps);
    expect(w.sweep).not.toHaveBeenCalled();
  });

  test('a page that says more but reports nothing to skip does not loop', async () => {
    const w = world({ pages: [sweepOf([rev('a.pdf', 'no_stamp')], { more: true })] });   // no externalId
    const out = await svc.build(w.db, { now: NOW, limit: 1 }, w.deps);
    expect(w.sweep).toHaveBeenCalledTimes(1);
    expect(out.text).toContain(NOTE);
  });

  test('the first page\'s truncated listing is still said when later pages finish', async () => {
    const w = world({ pages: [sweepOf([idd('a.pdf', 'no_stamp')], { more: true, truncated: true }), sweepOf([idd('b.pdf', 'no_stamp')])] });
    expect((await svc.build(w.db, { now: NOW, limit: 1 }, w.deps)).text).toContain(NOTE);
  });
});

describe('proposals and what the AI read saw', () => {
  const PROPOSED = '99-012345-CH - 261124 - Order Granting Summary Disposition.pdf';
  const named = (name, more = {}) => rev(name, 'named_unfiled', {
    title: 'Order Granting Summary Disposition', titleSource: 'ai', proposedName: PROPOSED,
    proposal: { kind: 'state', court: 'Example County Circuit Court', parties: 'Roe v Doe', caseNumber: '99-012345-CH', date: '2026-11-24', description: 'Order Granting Summary Disposition' },
    detail: 'Example County Circuit Court — Roe v Doe', ...more,
  });

  test('report mode: its own section — old name → proposed name, court and parties — between Empty downloads and No court stamp', async () => {
    const w = world({ sweepResult: sweepOf([
      rev('nostamp.pdf', 'no_stamp', { detail: 'looks like: 99-40786 - Order of Dismissal' }),
      rev('plain.pdf', 'no_stamp'),
      named('scan 12.pdf'),
      named('bare.pdf', { detail: undefined }),
      rev('empty.pdf', 'empty_file'),
      rev('claim.pdf', 'no_creditor', { docketKey: '99-40786#Cl26', detail: "the claim form's creditor line was not read" }),
    ]) });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.counts).toEqual({ review: 6, escalate: 0, other: 1, empty: 1, named: 2, noStamp: 2, filed: 0, duplicate: 0 });
    expect(out.subject).toBe('Court documents — 6 to review, 0 would be filed (report only)');
    expect(out.text).toBe([
      'Nothing has been moved. This is what the filing sweep would do.',
      '',
      'NEEDS A PERSON — OTHER',
      '',
      'no_creditor: A proof of claim whose creditor could not be read, so it has no name. This is retried automatically.',
      "- claim.pdf — 99-40786#Cl26\n    the claim form's creditor line was not read",
      '',
      'EMPTY DOWNLOADS',
      'These files hold nothing. Download these again.',
      '- empty.pdf — no docket number read',
      '',
      'NAMED, NOT FILED — NO DESTINATION YET',
      'These carry no court filing stamp. Each was read and given the name below; nothing was renamed or moved.',
      `- scan 12.pdf → ${PROPOSED}\n    Example County Circuit Court — Roe v Doe`,
      `- bare.pdf → ${PROPOSED}`,
      '',
      'NO COURT STAMP',
      '2 files have no court filing stamp, so the sweep cannot tell what they are.',
      '- nostamp.pdf\n    looks like: 99-40786 - Order of Dismissal',
      '- plain.pdf',
    ].join('\n'));
    expect(out.html).toContain(`<li style="margin:3px 0;">scan 12.pdf → ${PROPOSED}<br><span style="color:#6b7280;">Example County Circuit Court — Roe v Doe</span></li>`);
    expect(out.html).toContain('<li style="margin:3px 0;">nostamp.pdf<br><span style="color:#6b7280;">looks like: 99-40786 - Order of Dismissal</span></li>');
    expect(out.html).toContain('<li style="margin:3px 0;">plain.pdf</li>');
  });

  test('every value a document or the AI supplied is escaped', async () => {
    const bad = '<img src=x onerror=alert(1)>';
    const w = world({ sweepResult: sweepOf([
      named(`${bad}.pdf`, { proposedName: `23-1-CH - 261124 - ${bad}.pdf`, detail: `${bad} — "Roe" & 'Doe'` }),
      rev('n.pdf', 'no_stamp', { detail: `looks like: ${bad}` }),
    ]) });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.html).not.toContain('<img');
    expect(out.html.match(/&lt;img src=x onerror=alert\(1\)&gt;/g)).toHaveLength(4);
    expect(out.html).toContain('&quot;Roe&quot; &amp; &#39;Doe&#39;');
  });

  test('live mode: a named_unfiled row shows the name recorded in filed_name; a no_stamp row its detail', async () => {
    const w = world({ settings: { court_docs_filing_enabled: '1' }, rows: [
      row(1, 'review', { reason: 'named_unfiled', filed_name: PROPOSED, detail: 'Example County Circuit Court — Roe v Doe' }),
      row(2, 'review', { reason: 'no_stamp', detail: 'not a court document: Utility Bill' }),
      row(3, 'review', { reason: 'named_unfiled' }),
    ] });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.counts).toEqual({ review: 3, escalate: 0, other: 0, empty: 0, named: 2, noStamp: 1, filed: 0, duplicate: 0 });
    expect(out.text).toBe([
      '0 documents were filed in the last 24 hours.',
      '',
      'NAMED, NOT FILED — NO DESTINATION YET',
      'These carry no court filing stamp. Each was read and given the name below; nothing was renamed or moved.',
      `- file-1.pdf → ${PROPOSED}\n    Example County Circuit Court — Roe v Doe`,
      '- file-3.pdf → (no name)',
      '',
      'NO COURT STAMP',
      '1 file has no court filing stamp, so the sweep cannot tell what it is.',
      '- file-2.pdf\n    not a court document: Utility Bill',
    ].join('\n'));
    expect(w.sweep).not.toHaveBeenCalled();
  });

  test('the section is capped like the others, and a long detail is clipped', async () => {
    const w = world({ sweepResult: sweepOf([named('wordy.pdf', { detail: 'y'.repeat(400) }), ...Array.from({ length: svc.SECTION_CAP + 1 }, (_v, i) => named(`n${i}.pdf`)), rev('long.pdf', 'no_stamp', { detail: 'x'.repeat(400) })]) });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    const lines = out.text.split('\n');
    const from = lines.indexOf('NAMED, NOT FILED — NO DESTINATION YET');
    const to = lines.indexOf('NO COURT STAMP');
    expect(lines.slice(from, to).filter((l) => l.startsWith('- '))).toHaveLength(svc.SECTION_CAP);
    expect(lines.slice(from, to)).toContain('…and 2 more');
    expect(out.text).toContain(`    ${'x'.repeat(199)}…`);
    expect(out.text).not.toContain('x'.repeat(200));
    expect(out.text).toContain(`    ${'y'.repeat(199)}…`);
    expect(out.text).not.toContain('y'.repeat(200));
  });
});

describe('escaping', () => {
  test('esc() makes &, <, >, " and \' inert, and null is empty', () => {
    expect(svc.esc('<script>alert("a" & \'b\')</script>')).toBe('&lt;script&gt;alert(&quot;a&quot; &amp; &#39;b&#39;)&lt;/script&gt;');
    expect(svc.esc(null)).toBe('');
    expect(svc.esc(7)).toBe('7');
  });

  test('a hostile file name, docket key, detail, new name and folder reach the HTML only escaped', async () => {
    const evil = '<script>alert(1)</script> & "co".pdf';
    const w = world({
      sweepResult: sweepOf([
        rev(evil, 'no_case', { docketKey: '<b>k&1</b>' }),
        rev(evil, 'storage_error', { detail: '<img src=x onerror=alert(2)> & more' }),
        rev(evil, '<i>odd</i>'),
        rev(evil, 'empty_file'),
        rev(evil, 'no_stamp'),
        { name: evil, action: 'file', docketKey: '99-40786#1', filedName: '<u>new</u> & name.pdf', toPath: '/Law/<em>Case & Co/Docket <x>/n.pdf' },
        { name: evil, action: 'duplicate', docketKey: '<s>d</s>' },
      ]),
    });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.html).not.toMatch(/<script|<img|<b>|<i>|<u>|<em>|<s>|<x>/);
    expect(out.html).not.toMatch(/&(?!amp;|lt;|gt;|quot;|#39;)/);         // no bare ampersand anywhere
    expect(out.html.split('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;co&quot;.pdf')).toHaveLength(8);   // all 7 rows
    expect(out.html).toContain('&lt;b&gt;k&amp;1&lt;/b&gt;');
    expect(out.html).toContain('&lt;img src=x onerror=alert(2)&gt; &amp; more');
    expect(out.html).toContain('&lt;i&gt;odd&lt;/i&gt;: The sweep recorded');
    expect(out.html).toContain('&lt;u&gt;new&lt;/u&gt; &amp; name.pdf');
    expect(out.html).toContain('&lt;em&gt;Case &amp; Co / Docket &lt;x&gt;');
    expect(out.html).toContain('&lt;s&gt;d&lt;/s&gt;');
    // the only tags in the document are the template's own
    expect([...new Set((out.html.match(/<\/?([a-z0-9]+)/g) || []).map((t) => t.replace(/[</]/g, '')))].sort()).toEqual(['br', 'div', 'h2', 'h3', 'li', 'p', 'span', 'strong', 'ul']);
    expect(out.text).toContain(`- ${evil} — <b>k&1</b>`);                // the text part is plain text
  });
});

describe('live mode (filing is on)', () => {
  const live = (rows, more = {}) => world({ settings: { court_docs_filing_enabled: '1' }, rows, sweepResult: sweepOf(EVERYTHING), ...more });

  test('it reads court_doc_files for the 24 hours before now and never runs a sweep', async () => {
    const w = live([row(1, 'filed', { filed_at: ago(H), docket_key: '99-40786#54', filed_name: '99-40786 - 054 - Notice of Hearing.pdf', to_path: `${DOCKET}/99-40786 - 054 - Notice of Hearing.pdf` })]);
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.mode).toBe('live');
    expect(w.sweep).not.toHaveBeenCalled();
    expect(w.liveQueries()).toEqual([[svc.SQL.live, ['2026-12-23 15:00:00', '2026-12-24 15:00:00', '2026-12-23 15:00:00', '2026-12-24 15:00:00']]]);
    expect(out.subject).toBe('Court documents — 0 to review, 1 filed');
    expect(out.text).toBe([
      '1 document was filed in the last 24 hours.',
      '',
      'FILED',
      '- file-1.pdf — 99-40786#54',
      '    named 99-40786 - 054 - Notice of Hearing.pdf — in Roe - 99-40786 / Docket - Roe - 99-40786',
    ].join('\n'));
  });

  test('a case that is linked but whose folder location is unread says so, not "no folder on record"', async () => {
    const w = world({ sweepResult: sweepOf([
      { name: 'a.pdf', action: 'review', reason: 'no_case_folder', docketKey: '99-04172#128', detail: 'the case is linked to a folder whose location has not been read yet' },
      { name: 'b.pdf', action: 'review', reason: 'no_case_folder', docketKey: '99-04162#17' },
    ]) });
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.text).toContain('- a.pdf — 99-04172#128\n    the case is linked to a folder whose location has not been read yet.');
    expect(out.text).toContain('- b.pdf — 99-04162#17\n    The case has no folder on record.');
  });

  test('the window: 23 h 59 min ago is in, 24 h 1 min ago is out, exactly 24 h is out, now is in, later is out', async () => {
    const f = (id, at) => row(id, 'filed', { filed_at: at, docket_key: `99-40786#${id}` });
    const w = live([
      f(1, ago(23 * H + 59 * MIN)),
      f(2, ago(24 * H + MIN)),
      f(3, ago(24 * H)),
      f(4, ago(0)),
      f(5, new Date(NOW.getTime() + MIN)),
      f(6, null),
      f(7, '2026-12-24 14:00:00'),                                       // text is read as UTC
      row(8, 'duplicate', { last_seen_at: ago(2 * H) }),                    // a duplicate has no filed_at: last_seen_at is its moment
      row(9, 'duplicate', { last_seen_at: ago(25 * H) }),
      row(10, 'duplicate', { filed_at: ago(2 * H) }),                       // filed_at on a duplicate is not what is read
    ]);
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    const listed = out.text.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).split(' — ')[0]);
    expect(listed).toEqual(['file-1.pdf', 'file-4.pdf', 'file-7.pdf', 'file-8.pdf']);
    expect(out.counts).toMatchObject({ filed: 3, duplicate: 1, review: 0 });
    expect(out.text.split('\n')[0]).toBe('3 documents were filed in the last 24 hours.');
    expect(out.text).toContain('- file-8.pdf — no docket number read\n    already filed — moved to Already filed');
  });

  test('review rows of any age and moving rows are listed; a status it does not know is not', async () => {
    const old = ago(90 * 24 * H);
    const w = live([
      row(1, 'review', { reason: 'no_case', docket_key: '99-55555#1', filed_at: null }),
      row(2, 'review', { reason: 'no_stamp', filed_at: old }),
      row(3, 'moving', { reason: null, docket_key: '99-40786#9', to_path: `${DOCKET}/x.pdf` }),
      row(4, 'review', { reason: 'empty_file' }),
      row(5, 'error', { reason: 'whatever' }),
      row(6, 'review', { reason: 'parse_failed', detail: 'bad xref' }),
    ]);
    const out = await svc.build(w.db, { now: NOW }, w.deps);
    expect(out.subject).toBe('Court documents — 5 to review, 0 filed');
    expect(out.counts).toEqual({ review: 5, escalate: 1, other: 2, empty: 1, named: 0, noStamp: 1, filed: 0, duplicate: 0 });
    expect(out.text).toBe([
      '0 documents were filed in the last 24 hours.',
      '',
      'NEEDS A PERSON — NO CASE OR NO CASE FOLDER',
      'A case or a case folder is never created automatically. Once it exists, the sweep files these by itself.',
      '- file-1.pdf — 99-55555#1',
      '    No case in YisraCase has this case number.',
      '',
      'NEEDS A PERSON — OTHER',
      '',
      'parse_failed: The PDF could not be read. This is retried automatically.',
      '- file-6.pdf — no docket number read',
      '    bad xref',
      '',
      'moving: A move was started and has not been confirmed yet. The next sweep settles it.',
      '- file-3.pdf — 99-40786#9',
      '',
      'EMPTY DOWNLOADS',
      'These files hold nothing. Download these again.',
      '- file-4.pdf — no docket number read',
      '',
      'NO COURT STAMP',
      '1 file has no court filing stamp, so the sweep cannot tell what it is.',
      '- file-2.pdf',
    ].join('\n'));
    expect(out.text).not.toContain('file-5.pdf');
  });
});

describe('send', () => {
  test('it mails the reviewer once, from the automation sender, as an automated staff message', async () => {
    const w = world({ sweepResult: sweepOf(EVERYTHING) });
    const built = await svc.build(w.db, { now: NOW }, w.deps);
    const out = await svc.send(w.db, { now: NOW }, w.deps);
    expect(out).toEqual({ ok: true, sent: true, to: 7, counts: built.counts, mode: 'report' });
    expect(w.sendEmail.mock.calls).toEqual([[w.db, {
      from: 'auto@firm.example.test', to: 'pat@firm.example.test',
      subject: built.subject, html: built.html, text: built.text, sent_by: 0, purpose: 'staff',
    }]]);
  });

  test.each([['report', '0'], ['live', '1']])('nothing to show (%s mode): nothing is sent, and that is a success', async (_m, enabled) => {
    const w = world({ settings: { court_docs_filing_enabled: enabled }, rows: [row(1, 'filed', { filed_at: ago(30 * H) })] });
    const built = await svc.build(w.db, { now: NOW }, w.deps);
    expect([built.ok, built.empty, built.counts.review, built.counts.filed]).toEqual([true, true, 0, 0]);
    expect(await svc.send(w.db, { now: NOW }, w.deps)).toEqual({ ok: true, sent: false, reason: 'nothing_to_report' });
    expect(w.sendEmail).not.toHaveBeenCalled();
  });

  test('one row is enough to send', async () => {
    const w = world({ sweepResult: sweepOf([rev('a.pdf', 'no_stamp')]) });
    expect((await svc.send(w.db, { now: NOW }, w.deps)).sent).toBe(true);
    expect(w.sendEmail).toHaveBeenCalledTimes(1);
  });

  test('with no sender handed in, it is the automation sender the firm configuration gives', async () => {
    const w = world({ sweepResult: sweepOf(EVERYTHING) });
    delete w.deps.fromAddress;
    const { cfg } = require('../lib/firmConfig');
    const { implicitOnly } = require('../lib/tenantDefaults');
    const want = cfg('email_automations') || implicitOnly('automations@4lsg.com', 'email_automations');
    await svc.send(w.db, { now: NOW }, w.deps);
    expect(want).toMatch(/@/);
    expect(w.sendEmail.mock.calls[0][1].from).toBe(want);
  });

  test('a mail failure throws', async () => {
    const w = world({ sweepResult: sweepOf(EVERYTHING) });
    w.sendEmail.mockRejectedValue(new Error('No credentials found for sender: auto@firm.example.test'));
    await expect(svc.send(w.db, { now: NOW }, w.deps)).rejects.toThrow('No credentials found for sender');
  });
});

describe('pure helpers', () => {
  test('destFolder: the folder and its parent', () => {
    expect(svc.destFolder('/A/B/Case/Docket/file.pdf')).toBe('Case / Docket');
    expect(svc.destFolder('/Docket/file.pdf')).toBe('Docket');
    expect(svc.destFolder('file.pdf')).toBe('');
    expect(svc.destFolder(null)).toBe('');
  });

  test('the live statement is parameterised and names both windows and both waiting statuses', () => {
    expect(svc.SQL.live).toMatch(/status = 'filed' AND filed_at >= \? AND filed_at <= \?/);
    expect(svc.SQL.live).toMatch(/status = 'duplicate' AND last_seen_at >= \? AND last_seen_at <= \?/);
    expect(svc.SQL.live).toMatch(/OR status IN \('review', 'moving'\)/);
    expect(svc.SQL.live.match(/\?/g)).toHaveLength(4);
  });
});
