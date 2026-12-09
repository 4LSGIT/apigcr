// tests/followupsF0SurveyFixture.test.js
//
// Follow-ups F0: the mobile survey's mock settings (scripts/mobile-survey/
// fixtures/api/app-settings.json) carry the Automated acknowledgements section
// exactly as routes/api.appSettings.js serves a registered key — so the
// survey's Firm tab measures the real rows (the long email body, the two-
// segment text, the long descriptions), and cannot drift from
// lib/settingsRegistry.js for these keys. Values are the seed script's
// defaults (scripts/followupsF0AckSettings.js).
'use strict';

const fs = require('fs');
const path = require('path');
const reg = require('../lib/settingsRegistry');
const { SEED } = require('../scripts/followupsF0AckSettings');

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts/mobile-survey/fixtures/api/app-settings.json'), 'utf8'));
const ACKS = Object.keys(reg.SETTINGS).filter((k) => reg.SETTINGS[k].section === 'acks');
const SEC = reg.SECTIONS.firm.find((s) => s.id === 'acks');

describe('the survey fixture holds the acks section as the route serves it', () => {
  test('the section is in the fixture\'s firm sections, as the registry has it', () => {
    expect(SEC).toBeTruthy();
    expect(FIXTURE.sections.firm.filter((s) => s.id === 'acks')).toEqual([{ id: SEC.id, title: SEC.title, icon: SEC.icon }]);
  });

  test('every acks key, once, each field the route derives from the registry equal to it; the value is the seeded default', () => {
    expect(ACKS).toHaveLength(9);
    const rows = FIXTURE.settings.filter((r) => r.section === 'acks' || /^web_ack_/.test(r.key));
    expect(rows.map((r) => r.key).sort()).toEqual([...ACKS].sort());
    for (const r of rows) {
      const e = reg.SETTINGS[r.key];
      expect([r.key, r]).toEqual([r.key, {
        key: r.key, value: SEED[r.key], updated_at: '{{TODAY}}T08:00:00.000Z', exists: true, registered: true,
        kind: e.kind, home: e.home, section: e.section, type: e.type, options: e.options ? e.options.slice() : null,
        label: e.label || r.key, description: e.desc || null, sort_order: e.sort == null ? null : e.sort,
        edit: reg.editOf(e), editor: e.editor || null, env: e.env || null, required: e.required === true,
        can_edit: true, category: SEC.title,
      }]);
    }
  });
});
