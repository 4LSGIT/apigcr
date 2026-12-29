// tests/consentSurveyFixture.test.js
//
// Tenancy T8d-5: the mobile survey's mock settings (scripts/mobile-survey/
// fixtures/api/app-settings.json) carry the "Marketing email & consent"
// section and three of its rows — the advertisement label, the switch that
// leaves it out, and the closing statement — exactly as routes/api.appSettings.js
// serves a registered key that has no row. The fixture is kept by hand, so this
// is what stops its labels and descriptions drifting from lib/settingsRegistry.js.
'use strict';

const fs = require('fs');
const path = require('path');
const reg = require('../lib/settingsRegistry');

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts/mobile-survey/fixtures/api/app-settings.json'), 'utf8'));
const KEYS = ['marketing_ad_label', 'marketing_ad_label_off', 'marketing_debt_relief_statement'];
const SEC = reg.SECTIONS.firm.find((s) => s.id === 'consent');

describe('the survey fixture holds the consent section as the route serves it', () => {
  test('the section is in the fixture\'s firm sections once, where the registry has it (after E-Sign)', () => {
    expect(SEC).toBeTruthy();
    expect(FIXTURE.sections.firm.filter((s) => s.id === 'consent')).toEqual([{ id: SEC.id, title: SEC.title, icon: SEC.icon }]);
    const ids = FIXTURE.sections.firm.map((s) => s.id);
    expect(ids[ids.indexOf('consent') - 1]).toBe('esign');
  });

  test('the three rows, once each, every field the route derives from the registry equal to it; no row is stored', () => {
    const rows = FIXTURE.settings.filter((r) => r.section === 'consent' || KEYS.includes(r.key));
    expect(rows.map((r) => r.key)).toEqual(KEYS);
    for (const r of rows) {
      const e = reg.SETTINGS[r.key];
      expect(e.desc).toBeTruthy();
      expect([r.key, r]).toEqual([r.key, {
        key: r.key, value: null, updated_at: null, exists: false, registered: true,
        kind: e.kind, home: e.home, section: e.section, type: e.type, options: e.options ? e.options.slice() : null,
        label: e.label, description: e.desc, sort_order: e.sort,
        edit: reg.editOf(e), editor: e.editor || null, env: e.env || null, required: e.required === true,
        can_edit: true, category: SEC.title,
      }]);
    }
  });
});
