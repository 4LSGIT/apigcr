/**
 * send_email's attachment_documents (lib/documentAttachments.js): a document a
 * filing step of the same run produced is attached by its number, the link
 * made as the email goes. The module is real; the database is a double that
 * answers the two statements it sends, and Dropbox's link call is the one mock.
 * The statements themselves, and a held email, run on MySQL in
 * tests/sendGate.mysql.test.js.
 */
'use strict';
jest.mock('../services/dropboxService', () => ({ getTemporaryLink: jest.fn() }));
const dropbox = require('../services/dropboxService');
const da = require('../lib/documentAttachments');

const NEW = 'https://x.dl.dropboxusercontent.com/cd/0/get/NEW/file';
const ROUTE = { url: 'https://app.4lsg.com/api/forms/submissions/1008/pdf/file', method: 'POST' };
const FILE = { path: '/Cases/a.pdf', file_name: 'a.pdf', temp_link: 'https://old.example/x', document_id: 5, credential_id: '8' };
const step = (o = {}) => ({ type: 'webhook', resolved_config: ROUTE, output_data: FILE, ...o });
const DOCS = { 5: { source: 'dropbox', external_id: 'id:abc', name: 'stored name.pdf', status: 'active' }, 6: { source: 'dropbox', external_id: 'id:other', name: 'other client.pdf' } };
const dbOf = (steps, docs = DOCS) => ({
  asked: [],
  async query(sql, p) {
    this.asked.push([sql, p]);
    if (/FROM documents/.test(sql)) return [docs[p[0]] ? [docs[p[0]]] : []];
    return [steps];
  },
});
const code = (p) => p.then(() => 'no error', (e) => `${e.code}: ${e.message}`);

beforeEach(() => { dropbox.getTemporaryLink.mockReset().mockResolvedValue({ link: NEW }); });

describe('parse', () => {
  test('every accepted shape gives the same list; absent gives none', () => {
    for (const absent of [undefined, null, '', '   ', []]) expect(da.parse(absent)).toEqual([]);
    const one = [{ id: '5', name: null }];
    for (const s of [5, '5', ' 5 ', [5], ['5'], [{ id: 5 }], [{ id: '5' }], { id: 5 }, '[5]', '[{"id":"5"}]', '{"id":5}']) expect(da.parse(s)).toEqual(one);
    expect(da.parse('5, 6')).toEqual([{ id: '5', name: null }, { id: '6', name: null }]);
    expect(da.parse([{ id: 5, name: ' Q.pdf ' }, { id: 6, name: '' }])).toEqual([{ id: '5', name: 'Q.pdf' }, { id: '6', name: null }]);
    expect(da.parse('18446744073709551615')).toEqual([{ id: '18446744073709551615', name: null }]);
  });

  test('an entry with no number is refused, and says the filing step stored no record', () => {
    for (const s of [[''], [null], [{ id: '' }], [{ id: null }], [{ name: 'q.pdf' }], [{ id: 'null' }], '[{"id":""}]', [5, '']]) {
      expect(() => da.parse(s)).toThrow(/has no document number — the step that filed it stored no document record/);
    }
    expect(() => da.parse([5, ''])).toThrow(/entry 2 /);
  });

  test('"optional" leaves out an entry with NO number — and only that: a bad number is still refused', () => {
    for (const yes of [true, 'true', 1, '1']) expect(da.parse([{ id: '', optional: yes }, { id: 5, optional: yes }])).toEqual([{ id: '5', name: null }]);
    expect(da.parse('[{"id":"","name":"q.pdf","optional":true}]')).toEqual([]);
    for (const no of [false, 'false', 0, 'yes', undefined, {}]) expect(() => da.parse([{ id: '', optional: no }])).toThrow(/has no document number/);
    expect(() => da.parse([{ id: 'abc', optional: true }])).toThrow(/not a document number/);
  });

  test('anything that is not a plain document number is refused: no array, no sign, no decimals, no SQL, no path', () => {
    for (const s of [['0'], ['05'], ['-5'], ['5.0'], [5.5], ['5 OR 1=1'], ['/Cases/a.pdf'], [[5]], [{ id: [5] }], [{ id: { n: 5 } }], [true], ['1e3'], [1e21], ['123456789012345678901'], '[5', '{bad']) {
      const err = (() => { try { da.parse(s); return null; } catch (e) { return e; } })();
      expect([JSON.stringify(s), err && err.code]).toEqual([JSON.stringify(s), 'attachment_document_refused']);
    }
    expect(() => da.parse(Array.from({ length: da.MAX_DOCUMENTS + 1 }, (_, i) => i + 1))).toThrow(/the most is 20/);
    expect(da.parse(Array.from({ length: da.MAX_DOCUMENTS }, (_, i) => i + 1))).toHaveLength(20);
  });

  test('a long entry is judged in linear time', () => {
    const t = Date.now();
    expect(() => da.parse(['9'.repeat(200000) + 'x'])).toThrow(/not a document number/);
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe('resolve', () => {
  test('a document this run filed: a link made now, to the file by its id, under the name given, else the filed name', async () => {
    const db = dbOf([step()]);
    expect(await da.resolve(db, 77, [{ id: '5', name: 'Questionnaire.pdf' }])).toEqual([{ url: NEW, name: 'Questionnaire.pdf' }]);
    expect(await da.resolve(db, 77, 5)).toEqual([{ url: NEW, name: 'a.pdf' }]);
    expect(dropbox.getTemporaryLink.mock.calls[0][1]).toEqual({ path: 'id:abc', credentialId: '8' });
    expect(db.asked[0][1]).toEqual([77]);                       // this execution's steps, no other's
    expect(db.asked[0][0]).toMatch(/h\.status = 'success'/);
    // No file name in the step's output: the stored document's name.
    expect(await da.resolve(dbOf([step({ output_data: { ...FILE, file_name: undefined } })]), 77, 5)).toEqual([{ url: NEW, name: 'stored name.pdf' }]);
  });

  test('the filing functions count too: output one level down, JSON as text, the id a string', async () => {
    for (const f of ['document_generate_from_template', 'render_submission_pdf']) {
      const s = step({ type: 'internal_function', resolved_config: JSON.stringify({ function_name: f }), output_data: JSON.stringify({ success: true, output: { ...FILE, document_id: '5' } }) });
      expect(await da.resolve(dbOf([s]), 1, '5')).toEqual([{ url: NEW, name: 'a.pdf' }]);
    }
  });

  test('a young filing step counts (no age limit) and so does one whose link was null', async () => {
    expect(await da.resolve(dbOf([step({ output_data: { ...FILE, temp_link: null } })]), 1, 5)).toEqual([{ url: NEW, name: 'a.pdf' }]);
  });

  test.each([
    ['custom code', { type: 'custom_code', resolved_config: { ...ROUTE, code: 'x', function_name: 'render_submission_pdf' } }],
    ['another function', { type: 'internal_function', resolved_config: { function_name: 'set_var' } }],
    ['another host', { resolved_config: { url: 'https://evil.example/api/forms/submissions/1/pdf/file' } }],
    ['another route of ours', { resolved_config: { url: 'https://app.4lsg.com/api/forms/latest' } }],
    ['a config that is not known', { resolved_config: null }],
  ])('a document named only by %s is refused, and no link is asked for', async (_n, o) => {
    expect(await code(da.resolve(dbOf([step(o)]), 1, 5))).toMatch(/^attachment_document_refused: .*document 5 was not filed by a step of this run/);
    expect(dropbox.getTemporaryLink).not.toHaveBeenCalled();
  });

  test('another document — one that exists, of another client — is refused whatever the variables say', async () => {
    const db = dbOf([step()]);
    expect(await code(da.resolve(db, 1, [5, 6]))).toMatch(/^attachment_document_refused: .*document 6 was not filed/);
    expect(await code(da.resolve(db, 1, 6))).toMatch(/^attachment_document_refused/);
    expect(db.asked.filter(([sql, p]) => /FROM documents/.test(sql) && String(p[0]) === '6')).toEqual([]);
  });

  test('outside a workflow run nothing is attached by number, and the database is not asked', async () => {
    const db = dbOf([step()]);
    for (const ex of [undefined, null, '', 'x', [77], { id: 77 }, '77 OR 1=1']) expect(await code(da.resolve(db, ex, 5))).toMatch(/^attachment_document_refused: .*only inside a workflow run/);
    expect(db.asked).toEqual([]);
  });

  test('nothing asked for: nothing returned, and no question to the database', async () => {
    const db = dbOf([step()]);
    for (const s of [undefined, null, '', []]) expect(await da.resolve(db, 1, s)).toEqual([]);
    expect(db.asked).toEqual([]);
  });

  test('the record is gone, the storage fails, or gives no link: a coded failure that names the file — also when the words say "timed out"', async () => {
    expect(await code(da.resolve(dbOf([step()], {}), 1, 5))).toMatch(/^attachment_document_unavailable: .*document 5 is no longer on record/);
    // Deleted in the app while the email waited: not sent, and the storage is not asked. One the sync calls missing is still tried.
    expect(await code(da.resolve(dbOf([step()], { 5: { ...DOCS[5], status: 'deleted' } }), 1, 5))).toMatch(/^attachment_document_unavailable: .*document 5 was deleted/);
    expect(dropbox.getTemporaryLink).not.toHaveBeenCalled();
    expect(await da.resolve(dbOf([step()], { 5: { ...DOCS[5], status: 'missing' } }), 1, 5)).toEqual([{ url: NEW, name: 'a.pdf' }]);
    dropbox.getTemporaryLink.mockRejectedValue(new Error('dropbox: request timed out after 30000ms'));
    expect(await code(da.resolve(dbOf([step()]), 1, 5))).toMatch(/^attachment_document_unavailable: .*"a\.pdf" \(document 5\) could not be fetched: .*timed out/);
    dropbox.getTemporaryLink.mockResolvedValue({ link: null });
    expect(await code(da.resolve(dbOf([step()]), 1, 5))).toMatch(/^attachment_document_unavailable/);
    // Both codes mean "no email left" to the held-call retry rule.
    const { isAmbiguousSendError } = require('../services/campaignService');
    for (const c of ['attachment_document_unavailable', 'attachment_document_refused']) {
      expect(isAmbiguousSendError(Object.assign(new Error('request timed out'), { code: c }))).toBe(false);
    }
    expect(isAmbiguousSendError(Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' }))).toBe(true);
  });

  test('one bad entry: nothing is returned for the good ones', async () => {
    expect(await code(da.resolve(dbOf([step()]), 1, [5, 9]))).toMatch(/document 9 was not filed/);
  });
});

describe('merge', () => {
  const D = [{ url: NEW, name: 'a.pdf' }];
  test('no documents: attachment_urls comes back untouched, whatever its shape', () => {
    for (const u of [undefined, 'https://a/x.pdf,https://b/y.pdf', { url: 'https://a/x' }, ['https://a/x']]) expect(da.merge(u, [], 'n1,n2')).toBe(u);
  });
  test('documents are added after the URLs, in every shape attachment_urls takes', () => {
    expect(da.merge(undefined, D)).toEqual(D);
    expect(da.merge('', D)).toEqual(D);
    expect(da.merge(['https://a/x.pdf', { url: 'https://b/y', name: 'Y.pdf' }], D)).toEqual(['https://a/x.pdf', { url: 'https://b/y', name: 'Y.pdf' }, ...D]);
    expect(da.merge({ url: 'https://b/y', name: 'Y.pdf' }, D)).toEqual([{ url: 'https://b/y', name: 'Y.pdf' }, ...D]);
    // The comma form keeps the names attachment_names gave it by position.
    expect(da.merge('https://a/x.pdf, https://b/y.pdf', D, 'First.pdf')).toEqual([{ url: 'https://a/x.pdf', name: 'First.pdf' }, 'https://b/y.pdf', ...D]);
    expect(da.merge('https://a/x.pdf,https://b/y.pdf', D, ['First.pdf', ' Second.pdf '])).toEqual([{ url: 'https://a/x.pdf', name: 'First.pdf' }, { url: 'https://b/y.pdf', name: 'Second.pdf' }, ...D]);
  });
});

describe('send_email wiring (the function is real; the gate, the opt-out check and the mailer are doubles)', () => {
  let comm, order, sent, dbx, held, optedOut;
  const BASE = { from: 'a@firm.example', to: 'b@home.example', subject: 's', text: 't', _execution_id: 1 };
  beforeEach(() => {
    jest.resetModules();
    order = []; sent = []; held = null; optedOut = null;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.doMock('../services/sendGate', () => ({ holdCall: async (_db, fn, params) => { order.push('gate'); return held && { ...held, stored: params }; } }));
    jest.doMock('../services/optoutService', () => ({ ...jest.requireActual('../services/optoutService'), assertNotOptedOut: async () => { order.push('optout'); if (optedOut) throw optedOut; } }));
    jest.doMock('../services/emailService', () => ({ ...jest.requireActual('../services/emailService'), sendEmail: async (_db, m) => { order.push('mail'); sent.push(m); return { messageId: 'm' }; } }));
    dbx = require('../services/dropboxService');
    dbx.getTemporaryLink.mockReset().mockImplementation(async () => { order.push('link'); return { link: NEW }; });
    comm = require('../lib/internal_functions/communication');
  });

  test('the link is made after the gate and the opt-out check, and reaches the mailer as an ordinary URL attachment after the URLs given', async () => {
    await comm.send_email({ ...BASE, attachment_urls: ['https://other.example/b.pdf'], attachment_documents: [{ id: '5', name: 'Q.pdf' }] }, dbOf([step()]));
    expect(order).toEqual(['gate', 'optout', 'link', 'mail']);
    expect(sent[0].attachment_urls).toEqual(['https://other.example/b.pdf', { url: NEW, name: 'Q.pdf' }]);
    sent.length = 0;
    await comm.send_email({ ...BASE, attachment_documents: 5 }, dbOf([step()]));
    expect(sent[0].attachment_urls).toEqual([{ url: NEW, name: 'a.pdf' }]);
  });

  test('held: the call is stored with the number as given — no link is made and nothing is mailed', async () => {
    held = { held: true };
    const r = await comm.send_email({ ...BASE, attachment_documents: [{ id: '5' }] }, dbOf([step()]));
    expect(r.output.stored.attachment_documents).toEqual([{ id: '5' }]);
    expect(order).toEqual(['gate']);
    expect(dbx.getTemporaryLink).not.toHaveBeenCalled();
  });

  test('somebody who opted out is passed over before any file is asked for', async () => {
    optedOut = Object.assign(new Error('opted out'), { refused: true });
    await expect(comm.send_email({ ...BASE, attachment_documents: 5 }, dbOf([step()]))).rejects.toBe(optedOut);
    expect(order).toEqual(['gate', 'optout']);
  });

  test('an entry that is not a document number fails before anything is stored or sent', async () => {
    for (const bad of [[{ id: '' }], ['5 OR 1=1'], [[5]]]) {
      await expect(comm.send_email({ ...BASE, attachment_documents: bad }, dbOf([step()]))).rejects.toMatchObject({ code: 'attachment_document_refused' });
    }
    expect(order).toEqual([]);
  });

  test('not a workflow run: refused before the gate is asked, so nothing is held to fail later', async () => {
    await expect(comm.send_email({ ...BASE, _execution_id: undefined, attachment_documents: 5 }, dbOf([step()]))).rejects.toThrow(/only inside a workflow run/);
    expect(order).toEqual([]);
  });

  test('a promotional send takes no documents by number (its consent check runs later, inside the marketing path): refused before anything', async () => {
    const db = dbOf([step()]);
    await expect(comm.send_email({ ...BASE, promotional: true, topic: 'newsletter', html: '<p>x</p>', attachment_documents: 5 }, db))
      .rejects.toMatchObject({ code: 'attachment_document_refused', message: expect.stringMatching(/not available on a promotional send/) });
    expect(order).toEqual([]); expect(db.asked).toEqual([]);
  });

  test('a document the run did not file, or a file that cannot be fetched: the email is not sent', async () => {
    await expect(comm.send_email({ ...BASE, attachment_documents: 6 }, dbOf([step()]))).rejects.toMatchObject({ code: 'attachment_document_refused' });
    dbx.getTemporaryLink.mockRejectedValue(new Error('path/not_found'));
    await expect(comm.send_email({ ...BASE, attachment_documents: 5 }, dbOf([step()]))).rejects.toMatchObject({ code: 'attachment_document_unavailable' });
    expect(sent).toEqual([]);
  });

  test('an optional entry with no number: the email goes, with no attachment and no question about files', async () => {
    const db = dbOf([step()]);
    await comm.send_email({ ...BASE, attachment_documents: [{ id: '', name: 'q.pdf', optional: true }] }, db);
    expect(order).toEqual(['gate', 'optout', 'mail']);
    expect('attachment_urls' in sent[0]).toBe(false);
    expect(db.asked).toEqual([]);
  });

  test('no attachment_documents: attachment_urls is passed exactly as before', async () => {
    await comm.send_email({ ...BASE, _execution_id: undefined, attachment_urls: 'https://a.example/x.pdf,https://b.example/y.pdf', attachment_names: 'X.pdf,Y.pdf' }, dbOf([]));
    expect(sent[0].attachment_urls).toBe('https://a.example/x.pdf,https://b.example/y.pdf');
    expect(sent[0].attachment_names).toBe('X.pdf,Y.pdf');
  });
});

describe('who may name the run: _execution_id is the workflow engine\'s to set', () => {
  let seen;
  const load = () => {
    jest.resetModules();
    seen = [];
    jest.doMock('../lib/internal_functions', () => ({ send_email: async (params) => { seen.push(params); return { success: true, output: {} }; } }));
  };
  const job = (params) => ({ data: { type: 'internal_function', function_name: 'send_email', params } });
  const P = { to: 'b@home.example', _execution_id: 4711, _variables: { a: 1 }, _send_purpose: 'reminder', attachment_documents: [9] };

  test('a job that did not come from the engine (a sequence step, a scheduled job, a step test) loses the key and nothing else', async () => {
    load();
    const { executeJob } = require('../lib/job_executor');
    await executeJob(job(P), {});
    await executeJob({ data: JSON.stringify(job(P).data) }, {});
    for (const got of seen) expect(got).toEqual({ to: 'b@home.example', _variables: { a: 1 }, _send_purpose: 'reminder', attachment_documents: [9] });
    expect(P._execution_id).toBe(4711);                      // the caller's object is not changed
    const plain = { to: 'x' };
    await executeJob(job(plain), {});
    expect(seen[2]).toBe(plain);                             // no key: passed through as it was
  });

  test('the engine\'s own call keeps it', async () => {
    load();
    const { executeJob } = require('../lib/job_executor');
    await executeJob(job(P), {}, { engineParams: true });
    expect(seen[0]._execution_id).toBe(4711);
  });

  test('the two callers that may pass engineParams are the workflow engine\'s step and the release of a stored call — nobody else', () => {
    const fs = require('fs'), path = require('path');
    const root = path.join(__dirname, '..');
    const hits = [];
    const walk = (dir) => {
      for (const f of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${f.name}`;
        if (f.isDirectory()) walk(rel);
        else if (f.name.endsWith('.js')) {
          const n = (fs.readFileSync(path.join(root, rel), 'utf8').match(/engineParams: true/g) || []).length;
          if (n) hits.push(`${rel} x${n}`);
        }
      }
    };
    for (const d of ['lib', 'services', 'routes', 'startup']) walk(d);
    expect(hits.sort()).toEqual(['lib/job_executor.js x1', 'lib/workflow_engine.js x1']);
    const engine = fs.readFileSync(path.join(root, 'lib/workflow_engine.js'), 'utf8');
    expect(engine).toMatch(/_execution_id: context\.env\?\.executionId,/);   // set by the engine itself, after the author's params
    const exec = fs.readFileSync(path.join(root, 'lib/job_executor.js'), 'utf8');
    expect(exec).toMatch(/if \(type === 'held_call'\) \{\n[^\n]*engineParams: true/);
  });

  test('a trigger or hook action (lib/actionDispatchers.js) removes it before the function runs', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'actionDispatchers.js'), 'utf8');
    expect((src.match(/await fn\(/g) || [])).toEqual(['await fn(']);
    expect(src).toMatch(/filter\(\(\[k\]\) => k !== '_execution_id'\)\) : params;\n\s+const result = await fn\(callParams, db\);/);
  });
});
