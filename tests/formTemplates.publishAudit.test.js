/**
 * POST /api/form-templates/:id/publish — the admin_audit_log row carries the
 * publish's external_executes notice (the keys that will run in clients'
 * browsers on an externally visible template).
 *
 * Since the 2026-08-16 reversal publishTemplate returns `external_executes`;
 * the route's audit still read the retired `external_refusals`, so the notice
 * never reached the audit row (found 2026-12-02 by the feedback-survey
 * session). Live router, service + audit mocked at their module boundaries.
 *
 *   npx jest tests/formTemplates.publishAudit.test.js
 */
'use strict';

jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, res, next) => { req.auth = { userId: 6, username: 'fred' }; next(); }));
jest.mock('../lib/auth.superuser', () => ({ auditAdminAction: jest.fn(async () => {}) }));
jest.mock('../services/formTemplateService', () => ({ publishTemplate: jest.fn() }));

const express = require('express');
const svc = require('../services/formTemplateService');
const { auditAdminAction } = require('../lib/auth.superuser');

let server, base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = { marker: 'pool' }; next(); });
  app.use(require('../routes/api.formTemplates.js'));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll((done) => { if (server.closeAllConnections) server.closeAllConnections(); server.close(done); });
beforeEach(() => { auditAdminAction.mockClear(); svc.publishTemplate.mockReset(); });

const publish = () => fetch(base + '/api/form-templates/12/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

test('an externally visible publish with executing keys: the response AND the audit row carry external_executes', async () => {
  svc.publishTemplate.mockResolvedValue({ schema_version: 2, bumped: true, external_executes: ['css'] });
  const res = await publish();
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: 'success', schema_version: 2, bumped: true, external_executes: ['css'] });
  const [, row] = auditAdminAction.mock.calls.find(([, r]) => r.status === 'published');
  expect(row.details).toEqual({ template_id: 12, schema_version: 2, bumped: true, external_executes: ['css'] });
});

test('nothing executing: no external_executes key in the audit details', async () => {
  svc.publishTemplate.mockResolvedValue({ schema_version: 1, bumped: false });
  await publish();
  const [, row] = auditAdminAction.mock.calls.find(([, r]) => r.status === 'published');
  expect(row.details).toEqual({ template_id: 12, schema_version: 1, bumped: false });
});
