/**
 * Automation credential security S4 (2026-12-25) — who sees what in
 * GET /api/credentials, and what the rule / trigger editors' meta lists.
 *
 * The REAL router behind the real jwtOrApiKey; the database is a double that
 * returns only the columns a statement selects and applies its WHERE the way
 * MySQL would (`system_only = 0`), so a statement that stopped filtering or
 * selected more is seen in the response. The real-engine half is in
 * tests/credentialsSystemOnly.mysql.test.js. No secret here is real.
 */
'use strict';

process.env.JWT_SECRET = 'credential-list-visibility-test-secret';

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const ROWS = [
  { id: 1, name: 'Internal', type: 'internal', system_only: 0 },
  { id: 9, name: 'Phones', type: 'oauth2', system_only: 0 },
  { id: 16, name: 'Mail admin', type: 'bearer', system_only: 1 },
].map((r) => ({ config: '{"token":"made-up"}', allowed_urls: '["https://api.example.test/*"]', created_at: null, updated_at: null,
  oauth_status: null, last_refreshed_at: null, refresh_failure_count: 0, access_token_expires_at: null, refresh_token_expires_at: null,
  access_token: 'made-up-access', refresh_token: 'made-up-refresh', verbose: 0, ...r }));

function makeDb() {
  const calls = [];
  return { calls, query: async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    calls.push(s);
    if (/jwt_api_audit_log|admin_audit_log/.test(s)) return [{ insertId: 1 }];
    const m = /^SELECT (.+?) FROM credentials( WHERE system_only = 0)? ORDER BY name ASC$/.exec(s);
    if (!m) throw new Error('unscripted: ' + s);
    const cols = m[1].split(',').map((c) => c.trim());
    const rows = ROWS.filter((r) => !m[2] || r.system_only === 0).map((r) => {
      const out = {};
      for (const c of cols) { if (!(c in r)) throw new Error('unknown column ' + c); out[c] = r[c]; }
      return out;
    });
    return [rows, params];
  } };
}

function get(urlPath, roles) {
  const db = makeDb();
  const app = express();
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.credentials'));
  const token = jwt.sign({ sub: 7, username: 'someone', user_type: 1, user_auth: 'authorized', roles, aud: 'staff' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      http.get({ host: '127.0.0.1', port: server.address().port, path: urlPath, headers: { authorization: 'Bearer ' + token } }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}'), db }); });
      }).on('error', (e) => { server.close(); reject(e); });
    });
  });
}

const NAMES_ONLY = [{ id: 1, name: 'Internal', type: 'internal' }, { id: 9, name: 'Phones', type: 'oauth2' }];

describe('GET /api/credentials', () => {
  test.each([[[]], [['intake']], [['attorney', 'intake']]])('without automations.manage (roles %j): id, name and type of the ordinary credentials — nothing else', async (roles) => {
    const r = await get('/api/credentials', roles);
    expect(r.status).toBe(200);
    expect(r.body.credentials).toStrictEqual(NAMES_ONLY);
  });

  test.each([['?system=1'], ['?system=true'], ['?system[]=1'], ['?system=1&system=1']])('without it, %s changes nothing', async (qs) => {
    const r = await get('/api/credentials' + qs, []);
    expect(r.status).toBe(200);
    expect(r.body.credentials).toStrictEqual(NAMES_ONLY);
  });

  test.each([[['admin']], [['it']], [['su']]])('with it (roles %j): the fuller row, allowed URLs parsed, still no system-only credential and no secret', async (roles) => {
    const r = await get('/api/credentials', roles);
    expect(r.status).toBe(200);
    expect(r.body.credentials.map((c) => c.id)).toEqual([1, 9]);
    expect(r.body.credentials[0]).toMatchObject({ id: 1, name: 'Internal', type: 'internal', allowed_urls: ['https://api.example.test/*'], system_only: 0, verbose: 0 });
    for (const c of r.body.credentials) {
      for (const k of ['config', 'access_token', 'refresh_token', 'oauth_state', 'oauth_pkce_verifier']) expect(c).not.toHaveProperty(k);
    }
  });

  test('with it and exactly ?system=1: the system-only credentials too (Connections, the settings picker)', async () => {
    const r = await get('/api/credentials?system=1', ['admin']);
    expect(r.body.credentials.map((c) => [c.id, c.system_only])).toEqual([[1, 0], [9, 0], [16, 1]]);
    for (const qs of ['?system=true', '?system=0', '?system[]=1', '?system=1&system=1', '?System=1']) {
      const other = await get('/api/credentials' + qs, ['admin']);
      expect(other.body.credentials.map((c) => c.id)).toEqual([1, 9]);
    }
  });

  test('the pages that need every credential ask for it; the pickers do not', () => {
    const fs = require('fs');
    const pub = (f) => fs.readFileSync(require('path').join(__dirname, '..', 'public', f), 'utf8');
    // Connections: the credential table asks for every credential; its sender dropdown,
    // and Channels' phone-line one, take the plain list (a system-only credential works neither)
    const conn = pub('connections.html');
    expect(conn.match(/apiSend\('\/api\/credentials\?system=1'\)/g)).toHaveLength(1);
    expect(conn.match(/apiSend\('\/api\/credentials'\)/g)).toHaveLength(1);
    expect(conn).toContain("const r = await P.apiSend('/api/credentials');\n    state.email.credentialsCache = r.credentials || [];");
    expect(pub('mailboxAdmin.html').match(/api\('\/api\/credentials'/g)).toHaveLength(1);
    expect(pub('mailboxAdmin.html')).not.toMatch(/credentials\?system/);
    expect(pub('js/ycSettingRows.js')).toMatch(/path: '\/api\/credentials\?system=1'/);
    for (const f of ['apiTester.html', 'automation/workflows.html', 'automation/sequences.html', 'automation/scheduledJobs.html', 'automation/hooks.html']) {
      expect(pub(f)).toMatch(/\/api\/credentials['"]/);
      expect(pub(f)).not.toMatch(/credentials\?system/);
    }
  });
});

describe('every page that reads the credential list is known', () => {
  // A page that builds a picker from the list and is not in the picker test drops
  // an unlisted credential on save (the API Tester was found that way, in review).
  // A new reader fails here until it is placed in one of the two lists.
  const fs = require('fs');
  const path = require('path');
  const PUBLIC = path.join(__dirname, '..', 'public');
  const PICKERS = [   // each has a row in tests/credentialPickerKeepsUnlisted.test.js
    'apiTester.html', 'automation/emailIngest.html', 'automation/hooks.html', 'automation/phoneIngest.html',
    'automation/scheduledJobs.html', 'automation/sequences.html', 'automation/triggers.html', 'automation/workflows.html',
  ];
  const OTHER = [     // not a step picker: the credential table itself, the settings picker (keeps an unknown id: tests/ycSettingRows.test.js),
    // and a phone line's (a stored id it cannot list has to be replaced by hand — Save refuses: tests/channelsPhone.pane.test.js)
    'connections.html', 'js/ycSettingRows.js', 'mailboxAdmin.html',
  ];
  const MENTIONS = [  // the word in prose or a comment only — no list is read
    'caseconfig/system.html', 'toolManager.html',
  ];
  function walk(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (/\.(html|js)$/.test(e.name)) out.push(p);
    }
    return out;
  }
  test('the readers of /api/credentials and of the meta credential list are exactly these', () => {
    // Wide on purpose: the route however it is quoted or built, any `.credentials`
    // property (meta?.targets?.credentials, tg.credentials), a destructured
    // `credentials`, and the diagnostic list. What it cannot see: a second picker
    // added to a page already listed — that is the picker test's and review's job.
    const READS = /\/api\/credentials(?:[^/a-zA-Z-]|$)|\.credentials\b|\bcredentials\s*[},]|email-test\/credentials/m;
    const found = walk(PUBLIC).filter((p) => READS.test(fs.readFileSync(p, 'utf8'))).map((p) => path.relative(PUBLIC, p)).sort();
    expect(found).toEqual([...PICKERS, ...OTHER, ...MENTIONS].sort());
    for (const s of ["api(`/api/credentials${qs}`)", 'meta?.targets?.credentials', 'const { credentials } = meta.targets', 'tg.credentials', "'/internal/email-test/credentials/oauth'", 'apiSend("/api/credentials")']) {
      expect(READS.test(s)).toBe(true);
    }
    expect(READS.test("apiSend('/api/credentials/5')")).toBe(false);
  });
  test('each picker page is named in the picker test', () => {
    const pickerTest = fs.readFileSync(path.join(__dirname, 'credentialPickerKeepsUnlisted.test.js'), 'utf8');
    for (const f of PICKERS) expect(pickerTest).toContain(`'${path.basename(f)}`);
  });
});

describe('the email diagnostic routes (/internal/email-test) need automations.manage', () => {
  test('all three carry the stamped gate, naming the capability', () => {
    const stack = require('../routes/internal/emailTest').stack.filter((l) => l.route);
    expect(stack.map((l) => l.route.path).sort()).toEqual(['/internal/email-test/credentials', '/internal/email-test/credentials/oauth', '/internal/email-test/send']);
    for (const l of stack) {
      expect(l.route.stack).toHaveLength(2);
      expect(l.route.stack[0].handle.authMeta).toMatchObject({ kind: 'staff', can: 'automations.manage', allowApiKey: true });
    }
  });
  function emailTestCall(method, urlPath, roles, body) {
    const calls = [];
    const db = { calls, query: async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      calls.push(s);
      if (/jwt_api_audit_log|admin_audit_log/.test(s)) return [{ insertId: 1 }];
      if (/FROM email_credentials WHERE bulk_ok = 0/.test(s)) return [[{ id: 2, email: 'it@firm.test', provider: 'gmail', from_name: 'IT', credential_id: 9 }]];
      const m = /^SELECT (.+) FROM credentials WHERE type = 'oauth2'( AND system_only = 0)? ORDER BY id$/.exec(s);
      if (m) {
        return [[...ROWS, { ...ROWS[1], id: 17, name: 'Reserved OAuth', system_only: 1 }]
          .filter((r) => r.type === 'oauth2' && (!m[2] || r.system_only === 0))
          .map((r) => ({ id: r.id, name: r.name, oauth_status: 'connected', config: '{"client_id":"made-up","client_secret":"made-up"}', allowed_urls: r.allowed_urls }))];
      }
      throw new Error('unscripted: ' + s);
    } };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = db; next(); });
    app.use(require('../routes/internal/emailTest'));
    const token = jwt.sign({ sub: 7, username: 'someone', user_type: 1, user_auth: 'authorized', roles, aud: 'staff' }, process.env.JWT_SECRET, { expiresIn: '5m' });
    return new Promise((resolve, reject) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const payload = body ? JSON.stringify(body) : null;
        const req = http.request({ host: '127.0.0.1', port: server.address().port, path: urlPath, method,
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}) } }, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}'), calls }); });
        });
        req.on('error', (e) => { server.close(); reject(e); });
        req.end(payload || undefined);
      });
    });
  }
  const NOT_AUDIT = (calls) => calls.filter((s) => !/audit_log/.test(s));

  test.each([
    ['GET', '/internal/email-test/credentials', undefined],
    ['GET', '/internal/email-test/credentials/oauth', undefined],
    ['POST', '/internal/email-test/send', { from_email_override: 'a@firm.test', provider_override: 'gmail', credential_id_override: 9, to: 'x@y.test', subject: 's', text: 't' }],
  ])('%s %s without the capability: 403, and no statement but the audit row runs', async (method, urlPath, body) => {
    for (const roles of [[], ['intake'], ['attorney']]) {
      const r = await emailTestCall(method, urlPath, roles, body);
      expect(r.status).toBe(403);
      expect(NOT_AUDIT(r.calls)).toEqual([]);
    }
  });

  test('with the capability the lists answer, and the OAuth list leaves a system-only credential out', async () => {
    const senders = await emailTestCall('GET', '/internal/email-test/credentials', ['admin']);
    expect(senders.status).toBe(200);
    expect(senders.body.credentials.map((c) => c.id)).toEqual([2]);
    const oauth = await emailTestCall('GET', '/internal/email-test/credentials/oauth', ['admin']);
    expect(oauth.status).toBe(200);
    expect(oauth.body.credentials.map((c) => c.id)).toEqual([9]);
    expect(JSON.stringify(oauth.body)).not.toMatch(/client_secret/);
  });
});

describe('the rule and trigger editors\' credential list (meta)', () => {
  test.each([['emailIngestMetaService'], ['phoneIngestMetaService']])('%s.getMeta lists no system-only credential', async (name) => {
    const seen = [];
    const db = { query: async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      seen.push(s);
      const m = /^SELECT id, name, type FROM credentials( WHERE system_only = 0)? ORDER BY name ASC$/.exec(s);
      if (m) return [ROWS.filter((r) => !m[1] || r.system_only === 0).map(({ id, name, type }) => ({ id, name, type }))];
      return [[]];
    } };
    const meta = await require('../services/' + name).getMeta(db);
    expect(seen.filter((s) => /FROM credentials/.test(s))).toHaveLength(1);
    expect(meta.targets.credentials).toEqual(NAMES_ONLY);
  });
});
