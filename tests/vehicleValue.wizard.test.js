// tests/vehicleValue.wizard.test.js
//
/**
 * public/forms/hooks/vehicle_value.js — the vehicle value wizard, driven for
 * real in jsdom (vPIC stubbed). The file is shared platform code: it must take
 * its field names, valuation site and default plate state from the caller's
 * opts and hardcode none of them beyond the documented defaults.
 *
 *   npx jest tests/vehicleValue.wizard.test.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public/forms/hooks/vehicle_value.js'), 'utf8');
const tick = () => new Promise((r) => setTimeout(r, 0));

const DEFAULT_ROW = ['vehicle_year', 'make_model', 'vin_plate', 'mileage', 'value_kbb', 'value_basis'];

function setup({ rowFields = DEFAULT_ROW, formFields = { client_state: 'mi', client_zip: '48075-1234' }, vpic } = {}) {
  const inputs = (names) => names.map((n) => `<div class="yc-field"><label class="yc-label">${n}</label><input name="${n}"><small class="yc-error"></small></div>`).join('');
  const dom = new JSDOM(`<!doctype html><body><form id="f">
    ${Object.entries(formFields).map(([n, v]) => `<input name="${n}" value="${v}">`).join('')}
    <div id="rep"></div></form>
    <template id="tpl"><div class="yc-repeater-item"><div class="yc-row">${inputs(rowFields)}</div></div></template></body>`,
    { url: 'https://app.example.test/forms/render.html', runScripts: 'outside-only' });
  const w = dom.window, d = w.document;
  const fetched = [];
  w.fetch = async (url) => { fetched.push(url); return { json: async () => ({ Results: [vpic || { ModelYear: '2019', Make: 'BMW', Model: 'X3', Trim: 'xDrive30i', ErrorCode: '0' }] }) }; };
  w.eval(SRC);
  const toasts = [];
  const form = { el: d.getElementById('f'), _toast: (t, m) => toasts.push([t, m]) };
  const rep = d.getElementById('rep');
  const addRow = (data = {}) => {
    const item = d.getElementById('tpl').content.cloneNode(true).querySelector('.yc-repeater-item');
    Object.entries(data).forEach(([k, v]) => { item.querySelector(`[name="${k}"]`).value = v; });
    rep.appendChild(item);
    return item;
  };
  const ov   = () => d.querySelector('.vv-ov');
  const ui = {
    q: () => (ov() ? ov().querySelector('.vv-q').textContent : null),
    err: () => ov().querySelector('.vv-err').textContent,
    next: async () => { ov().querySelector('.vv-ft .vv-b1').click(); await tick(); await tick(); },
    inputs: () => [...ov().querySelectorAll('.vv-bd input:not([type=radio])')],
    select: () => ov().querySelector('select'),
    notes: () => [...ov().querySelectorAll('.vv-note')].map((n) => n.textContent).join(' | '),
    link: () => ov().querySelector('a.vv-b1'),
    chips: () => [...ov().querySelectorAll('.vv-chip')].map((c) => c.querySelector('small').textContent + '=' + c.childNodes[1].textContent),
    type: (el, v) => { el.value = v; el.dispatchEvent(new w.Event('input')); },
  };
  const val = (item, n) => item.querySelector(`[name="${n}"]`).value;
  return { w, d, form, rep, addRow, ov, ui, val, fetched, toasts };
}

/** Walk steps 2..6 with the given mileage/zip already valid; lands on the values step. */
async function toValues(ui) {
  await ui.next();   // vehicle
  await ui.next();   // mileage
  await ui.next();   // zip
  await ui.next();   // condition (keeps the preselected one)
  await ui.next();   // site step
}

describe('vehicle_value.js — defaults (the ISS form\'s field names, KBB)', () => {
  test('VIN row: decode, walk every step, write the row and the basis line', async () => {
    const t = setup();
    const row = t.addRow({ make_model: '2019 BMW X3', vin_plate: '5UXTR9C55KLT87719', mileage: '152000' });
    t.w.ycVehicleValue.wire(t.form, t.rep);
    t.w.ycVehicleValue.wire(t.form, t.rep);                       // idempotent
    expect(row.querySelectorAll('.vv-btn')).toHaveLength(1);
    expect(row.querySelector('[name="value_kbb"]').closest('.yc-field').querySelector('.vv-btn')).not.toBeNull();
    expect(t.d.getElementById('vvCss')).not.toBeNull();            // styled before any popup opens

    let events = 0;
    t.form.el.addEventListener('input', () => events++);
    t.form.el.addEventListener('change', () => events++);

    row.querySelector('.vv-btn').click();
    expect(t.form.el.contains(t.ov())).toBe(false);                // popup is outside the form
    expect(t.ui.q()).toBe('Plate or VIN?');
    await t.ui.next();
    expect(t.fetched).toHaveLength(1);
    expect(t.fetched[0]).toContain('DecodeVinValues/5UXTR9C55KLT87719');
    expect(t.ui.inputs().map((i) => i.value)).toEqual(['2019', 'BMW X3', 'xDrive30i']);
    await t.ui.next();
    expect(t.ui.inputs()[0].value).toBe('152,000');
    await t.ui.next();
    expect(t.ui.inputs()[0].value).toBe('48075');                  // ZIP+4 trimmed
    await t.ui.next();
    expect(t.ui.notes()).toContain('KBB says most cars are in Good condition. Pick the same one on KBB.');
    await t.ui.next();
    expect(t.ui.q()).toBe('Look it up on KBB');
    expect(t.ui.link().href).toBe('https://www.kbb.com/whats-my-car-worth/');
    expect(t.ui.link().rel).toMatch(/noopener/);
    expect(t.ui.chips()).toEqual(['VIN=5UXTR9C55KLT87719', 'Vehicle=2019 BMW X3 xDrive30i', 'Mileage=152000', 'ZIP=48075', 'Condition=Good']);
    await t.ui.next();
    await t.ui.next();
    expect(t.ui.err()).toBe('Enter at least one value from KBB.');
    const [pp, ti] = t.ui.inputs();
    t.ui.type(pp, '$5,200'); t.ui.type(ti, '4550');
    await t.ui.next();

    expect(t.ov()).toBeNull();
    expect(t.val(row, 'vehicle_year')).toBe('2019');
    expect(t.val(row, 'make_model')).toBe('BMW X3 xDrive30i');
    expect(t.val(row, 'value_kbb')).toBe('5200');
    expect(t.val(row, 'value_basis')).toMatch(/^KBB private party \$5,200 \(trade-in \$4,550\) · Good · 152,000 mi · ZIP 48075 · VIN 5UXTR9C55KLT87719 · \d{4}-\d{2}-\d{2}$/);
    expect(events).toBe(8);                                        // input+change × year, make_model, value, basis
    expect(t.toasts).toHaveLength(1);
  });

  test('rows added later get a button; cancel writes nothing', async () => {
    const t = setup();
    t.w.ycVehicleValue.wire(t.form, t.rep);
    const row = t.addRow({});
    await tick();
    expect(row.querySelectorAll('.vv-btn')).toHaveLength(1);
    row.querySelector('.vv-btn').click();
    t.d.dispatchEvent(new t.w.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(t.ov()).toBeNull();
    expect(DEFAULT_ROW.map((n) => t.val(row, n)).join('')).toBe('');
  });
});

describe('vehicle_value.js — plate state comes from the row, the form, then opts (never hardcoded)', () => {
  const open = async (t, row) => { await tick(); row.querySelector('.vv-btn').click(); return t.ui.select().value; };

  test('the form\'s state field wins over opts.defaultState', async () => {
    const t = setup({ formFields: { client_state: 'oh', client_zip: '43004' } });
    const row = t.addRow({ vin_plate: 'ABC1234' });
    t.w.ycVehicleValue.wire(t.form, t.rep, { defaultState: 'MI' });
    expect(await open(t, row)).toBe('OH');
  });

  test('opts.defaultState is used when the form gives no state', async () => {
    const t = setup({ formFields: { client_state: '', client_zip: '' } });
    const row = t.addRow({ vin_plate: 'ABC1234' });
    t.w.ycVehicleValue.wire(t.form, t.rep, { defaultState: 'mi' });
    expect(await open(t, row)).toBe('MI');
  });

  test('a saved basis line wins over both', async () => {
    const t = setup({ formFields: { client_state: 'OH', client_zip: '' } });
    const row = t.addRow({ vin_plate: 'ABC1234', value_basis: 'KBB trade-in $1,000 · Fair · 9,000 mi · ZIP 46001 · plate ABC1234 IN · 2026-12-01' });
    t.w.ycVehicleValue.wire(t.form, t.rep, { defaultState: 'MI' });
    expect(await open(t, row)).toBe('IN');
  });

  test('with no state anywhere the user must pick one — there is no built-in default', async () => {
    const t = setup({ formFields: {} });
    const row = t.addRow({ vin_plate: 'ABC1234' });
    t.w.ycVehicleValue.wire(t.form, t.rep);
    expect(await open(t, row)).toBe('');
    await t.ui.next();
    expect(t.ui.err()).toBe('Pick the plate’s state.');
    t.ui.select().value = 'TX';
    await t.ui.next();
    expect(t.ui.q()).toBe('What vehicle is it?');
  });

  test('the shared file names no state as a fallback', () => {
    expect(SRC).not.toMatch(/:\s*'MI'\)/);
    expect(SRC).toMatch(/defaultState: ''/);
  });
});

describe('vehicle_value.js — another form\'s field names and another site', () => {
  const OPTS = {
    fields: { id: 'plate_or_vin', year: 'yr', makeModel: 'car', mileage: 'odo', value: 'worth', basis: 'worth_source' },
    context: { zip: 'owner_zip', state: 'owner_state' },
    site: { name: 'J.D. Power', url: 'https://www.jdpower.com/cars' },
  };

  test('reads and writes the configured fields, labels the steps and the basis with the site', async () => {
    const t = setup({ rowFields: ['yr', 'car', 'plate_or_vin', 'odo', 'worth', 'worth_source'], formFields: { owner_state: 'TX', owner_zip: '75001' } });
    const row = t.addRow({ car: '2022 Ford Escape', plate_or_vin: 'euj 7982', odo: '60000' });
    t.w.ycVehicleValue.wire(t.form, t.rep, OPTS);
    await tick();
    expect(row.querySelector('[name="worth"]').closest('.yc-field').querySelector('.vv-btn')).not.toBeNull();
    row.querySelector('.vv-btn').click();
    expect(t.ui.select().value).toBe('TX');
    expect(t.ui.notes()).toContain('look it up on J.D. Power');
    await t.ui.next();
    expect(t.fetched).toHaveLength(0);                             // a plate is never sent to vPIC
    expect(t.ui.inputs().slice(0, 2).map((i) => i.value)).toEqual(['2022', 'Ford Escape']);
    await t.ui.next(); await t.ui.next();
    expect(t.ui.inputs()[0].value).toBe('75001');
    await t.ui.next();
    expect(t.ui.notes()).toBe('Pick the same one on J.D. Power.');   // KBB's hint is not inherited
    await t.ui.next();
    expect(t.ui.q()).toBe('Look it up on J.D. Power');
    expect(t.ui.link().href).toBe('https://www.jdpower.com/cars');
    expect(t.ui.link().textContent).toBe('Open J.D. Power ↗');
    expect(t.ui.chips().slice(0, 2)).toEqual(['Plate=EUJ7982', 'State=TX']);
    await t.ui.next();
    expect(t.ui.q()).toBe('What does J.D. Power show?');
    t.ui.type(t.ui.inputs()[1], '14,300');                          // trade-in only
    await t.ui.next();

    expect(t.val(row, 'worth')).toBe('14300');
    expect(t.val(row, 'plate_or_vin')).toBe('EUJ7982');
    expect(t.val(row, 'yr')).toBe('2022');
    expect(t.val(row, 'car')).toBe('Ford Escape');
    expect(t.val(row, 'worth_source')).toMatch(/^J\.D\. Power trade-in \$14,300 · Good · 60,000 mi · ZIP 75001 · plate EUJ7982 TX · /);
  });

  test('a row without the optional fields still works; missing ones are skipped', async () => {
    const t = setup({ rowFields: ['car', 'worth'], formFields: {} });
    const row = t.addRow({ car: '2015 Honda Civic' });
    t.w.ycVehicleValue.wire(t.form, t.rep, { fields: { makeModel: 'car', value: 'worth' } });
    await tick();
    row.querySelector('.vv-btn').click();
    await t.ui.next();
    await t.ui.next();
    t.ui.type(t.ui.inputs()[0], '90000'); await t.ui.next();
    t.ui.inputs()[0].value = '48075'; await t.ui.next();
    await t.ui.next(); await t.ui.next();
    t.ui.type(t.ui.inputs()[0], '7000');
    await t.ui.next();
    expect(t.ov()).toBeNull();
    expect(t.val(row, 'worth')).toBe('7000');
    expect(t.val(row, 'car')).toBe('2015 Honda Civic');           // no year field → the year is not dropped
  });

  test('no value field in the row → no button, no error', async () => {
    const t = setup({ rowFields: ['car'] });
    const row = t.addRow({});
    expect(() => t.w.ycVehicleValue.wire(t.form, t.rep, OPTS)).not.toThrow();
    expect(row.querySelectorAll('.vv-btn')).toHaveLength(0);
  });
});
