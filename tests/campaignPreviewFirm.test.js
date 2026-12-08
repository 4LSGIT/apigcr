// tests/campaignPreviewFirm.test.js
//
/**
 * A campaign's preview resolves {{firm.X}} the way its send will.
 *
 * The gap this pins (found by the brands arc, 2026-12-07): since Brands BR2 the
 * resolver's live firm identity carries email / logo_url / site_url /
 * public_url / sms_from / email_from. A MARKETING send resolves {{firm.X}} from
 * the six-field firmValues() snapshot only (renderMarketing, strict), so a body
 * naming one of the others is refused at send — while the preview, which passed
 * no refs.firm, filled it in. previewCampaign now takes the campaign's class:
 * 'marketing' previews against the same snapshot; anything else is operational,
 * whose send (executeSend, refs {contacts}) reads the live identity.
 *
 * No DB: every template here names only firm.* fields, which the resolver
 * serves from lib/firmConfig in memory (spied below).
 *
 * Run:  npx jest tests/campaignPreviewFirm.test.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const firmConfig = require('../lib/firmConfig');
const campaignService = require('../services/campaignService');

const CFG = {
  firm_name: 'Test Firm PLLC',
  firm_email: 'office@firm.test',
  'fe-firm_phone': '2485550100',
  firm_attorney_name: 'A. Lawyer',
};
const db = { query: async () => { throw new Error('no query expected'); } };
const TOPIC = { topic_key: 'news', label: 'News', consent_model: 'opt_out' };
const BODY = '<p>{{firm.name}} / {{firm.email}}</p>';

beforeEach(() => {
  jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (k in CFG ? CFG[k] : null));
  jest.spyOn(firmConfig, 'cfgJson').mockImplementation((k, d) => (k === 'firm_address'
    ? { line1: '1 Main St', city: 'Detroit', state: 'MI', zip: '48201' } : d));
});
afterEach(() => jest.restoreAllMocks());

describe('previewCampaign — {{firm.X}} by class', () => {
  test('marketing: a field outside the send snapshot is unresolved; a snapshot field resolves', async () => {
    const r = await campaignService.previewCampaign(db, { body: BODY, subject: '{{firm.email}}', contactId: 1, type: 'email', class: 'marketing' });
    expect(r.body).toContain('Test Firm PLLC');
    expect(r.body).not.toContain('office@firm.test');
    expect(r.subject).not.toContain('office@firm.test');
    expect(r.unresolved.filter((u) => /firm\.email/.test(u)).length).toBe(2);
    expect(r.unresolved.some((u) => /firm\.name/.test(u))).toBe(false);
  });

  test('marketing preview and the marketing render agree: both leave it unresolved', async () => {
    const mk = await campaignService.renderMarketing(db, {
      body: BODY, subject: 's', contactId: 1, unsubscribeUrl: 'https://x.test/u/T', preferencesUrl: 'https://x.test/p/T',
      topic: TOPIC, firm: require('../lib/complianceFooter').firmValues(),
    });
    expect(mk.status).toBe('unresolved');
    expect(mk.detail).toMatch(/firm\.email/);
  });

  test.each([['operational'], [undefined], ['MARKETING']])('class %p is operational: the live firm identity, email included', async (klass) => {
    const r = await campaignService.previewCampaign(db, { body: BODY, contactId: 1, type: 'email', class: klass });
    expect(r.body).toContain('Test Firm PLLC');
    expect(r.body).toContain('office@firm.test');
    expect(r.unresolved).toEqual([]);
  });

  test('an SMS is never marketing: no snapshot even when the class says so', async () => {
    const r = await campaignService.previewCampaign(db, { body: '{{firm.email}}', contactId: 1, type: 'sms', class: 'marketing' });
    expect(r.body).toBe('office@firm.test');
  });
});

describe('the class reaches the service', () => {
  const route = fs.readFileSync(path.join(__dirname, '..', 'routes', 'campaign.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'campaign.html'), 'utf8');

  test('the route passes it, as exactly one of the two spellings', async () => {
    const express = require('express');
    jest.doMock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
    let seen;
    jest.spyOn(campaignService, 'previewCampaign').mockImplementation(async (_db, o) => { seen = o; return { body: '', subject: null, unresolved: [] }; });
    let router;
    jest.isolateModules(() => {
      jest.doMock('../services/campaignService', () => campaignService);
      router = require('../routes/campaign');
    });
    const app = express(); app.use(express.json()); app.use(router);
    const srv = app.listen(0);
    try {
      const url = `http://127.0.0.1:${srv.address().port}/api/campaigns/preview`;
      const post = (b) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      await post({ body: 'x', contactId: 1, class: 'marketing' });
      expect(seen.class).toBe('marketing');
      await post({ body: 'x', contactId: 1, class: 'Marketing' });
      expect(seen.class).toBe('operational');
      await post({ body: 'x', contactId: 1 });
      expect(seen.class).toBe('operational');
    } finally { srv.close(); }
    expect(route).toContain("router.post('/api/campaigns/preview'");
  });

  test('the compose page sends the class it will create the campaign with', () => {
    const a = page.indexOf("P.apiSend('/api/campaigns/preview'");
    expect(a).toBeGreaterThan(-1);
    const call = page.slice(a, page.indexOf('});', a));
    expect(call).toMatch(/class:\s*campaignClass\(\)/);
  });
});
