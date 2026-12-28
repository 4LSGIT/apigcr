/**
 * lib/credentialUrlTemplate.js — a request that carries a stored credential,
 * to an address that came from a template, keeps the shape the template has.
 * A placeholder fills in one piece; it adds no path segment, no query
 * parameter and no fragment, and does not move the origin.
 *
 * This file is the comparison itself, as tables: per position (path segment,
 * query value, query key), the values that are accepted and the ones that are
 * refused — plain, percent-encoded, encoded more than once, and the forms a
 * URL parser or a Unicode normaliser turns into structure. The engines that
 * call it are in tests/credentialUrlTemplate.engines.test.js.
 *
 * Hosts and paths are placeholders; no address here is a real one.
 *
 *   npx jest tests/credentialUrlTemplate.test.js
 */
'use strict';

const { compareUrlToTemplate, checkCredentialedUrl, maskTemplate, compareParsed } = require('../lib/credentialUrlTemplate');

// What a resolver does to a template: every {{name}} replaced by its value.
const fill = (template, values) => template.replace(/{{(\w+)}}/g, (m, k) => (k in values ? values[k] : m));
const verdict = (template, values) => compareUrlToTemplate(template, fill(template, values));

const PATH_T = 'https://app.example.com/api/things/{{id}}/file';
const SUFFIX_T = 'https://api.example.net/api/v4/contacts/{{id}}.json?fields=a%2Cb';
const QUERY_T = 'https://api.example.net/api/v4/matters.json?client_id={{id}}&fields=id,custom_field_values{id,value,custom_field}&limit=10';
const KEY_T = 'https://api.example.net/search?{{k}}=1&z=2';
const BARE_T = 'https://api.example.net/search?{{q}}';

describe('the shapes stored today are accepted', () => {
  test.each([
    ['an id in a path segment', PATH_T, { id: '42' }, 'https://app.example.com/api/things/42/file'],
    ['an id before a literal suffix, literal encoded query', SUFFIX_T, { id: '1234567' }, 'https://api.example.net/api/v4/contacts/1234567.json?fields=a%2Cb'],
    ['a value in a query parameter, literal braces and commas after it', QUERY_T, { id: '99' },
      'https://api.example.net/api/v4/matters.json?client_id=99&fields=id,custom_field_values{id,value,custom_field}&limit=10'],
  ])('%s', (_name, template, values, expected) => {
    expect(fill(template, values)).toBe(expected);
    expect(compareUrlToTemplate(template, expected)).toEqual({ ok: true, literalOrigin: true });
  });

  test('a template that is one placeholder has no shape: reported as such, not refused', () => {
    expect(compareUrlToTemplate('{{some_url}}', 'https://files.example.org/a/b?c=d')).toEqual({ ok: true, literalOrigin: false });
  });
});

describe('a path segment', () => {
  const ACCEPTED = [
    '42', '0', 'a1b2c3d4-0000-4000-8000-123456789abc', 'person@example.com', '+13135550100',
    'a.b', '...', 'v1.2-rc_3~x', 'a=b&c', 'a,b', 'a:b', 'Zoë', 'a%20b', 'a%40b', '%2e%2ejson', '{{id}}',
  ];
  test.each(ACCEPTED)('accepts %j', (value) => {
    expect(verdict(PATH_T, { id: value })).toEqual({ ok: true, literalOrigin: true });
  });

  const REFUSED = [
    // empty: the segment would vanish for a server that merges slashes
    '',
    // separators
    'a/b', '/', '5/other', 'a\\b', 'a?b', 'a?x=1', 'a#b', 'a;b', ';x',
    // dot-segments
    '.', '..', '../x', 'x/../../y',
    // percent-encoded, once
    '%2e', '%2E%2e', '.%2e', '%2e.', 'a%2fb', 'a%2Fb', '..%2fx', 'a%5cb', 'a%3fb', 'a%23b', 'a%3bb',
    // percent-encoded, more than once
    '%252e%252e', '%25252e%25252e', 'a%252fb', 'a%25252fb', '%2525252525252f',
    // encoding that cannot be read
    'a%', '%zz', '%ff',
    // whitespace and control characters, plain and encoded
    ' a', 'a ', 'a b', 'a\tb', 'a\nb', 'a\rb', '..\t', 'a\u0000b', 'a\u00a0b', '%00', '%09', 'a%0ab', 'a%0db', '%7f',
    // a compatibility percent sign, which a normaliser turns into a real one
    'a\uff052fb', '\uff052e\uff052e', '\ufe6a2e\ufe6a2e', 'a\uff05252fb', '\uff05zz',
    // characters a normaliser turns into structure
    'a\uff0fb', '\uff0e\uff0e', '\u2024\u2024', '\uff0e', 'a\uff3cb', 'a\uff1fb', 'a\uff03b', 'a\uff1bb', 'a\u2215b', 'a\u2044b', 'a\u29f8b', '\u2105',
  ];
  test.each(REFUSED)('refuses %j', (value) => {
    const r = verdict(PATH_T, { id: value });
    expect(r.ok).toBe(false);
    expect(typeof r.reason).toBe('string');
  });

  test('the refusal is about the filled-in segment, by position', () => {
    expect(verdict(PATH_T, { id: '..' }).reason).toBe('path segment 3 is a dot-segment');
    expect(verdict(PATH_T, { id: 'a/b' }).reason).toBe('the path has a different number of segments');
    expect(verdict(PATH_T, { id: 'a%2fb' }).reason).toBe('path segment 3 contains a path, query or fragment separator');
    expect(verdict(PATH_T, { id: '' }).reason).toBe('path segment 3 is empty');
  });

  test('beside literal text in the same segment the literal text stays', () => {
    expect(verdict(SUFFIX_T, { id: '7' }).ok).toBe(true);
    expect(verdict(SUFFIX_T, { id: '' }).reason).toBe('path segment 4 is empty');   // nothing was filled in
    expect(verdict('https://app.example.com/api/x{{id}}', { id: '' }).ok).toBe(false);
    expect(verdict('https://app.example.com/api/x{{id}}', { id: '7' }).ok).toBe(true);
    expect(verdict(SUFFIX_T, { id: '7/x' }).ok).toBe(false);
    expect(verdict(SUFFIX_T, { id: '7.json?x=1&y=' }).ok).toBe(false);
    expect(verdict(SUFFIX_T, { id: '7#' }).ok).toBe(false);
    expect(compareUrlToTemplate(SUFFIX_T, 'https://api.example.net/api/v4/contacts/7.xml?fields=a%2Cb').ok).toBe(false);
  });

  test('two placeholders in one segment', () => {
    const t = 'https://app.example.com/api/{{a}}-{{b}}/file';
    expect(verdict(t, { a: '1', b: '2' }).ok).toBe(true);
    expect(verdict(t, { a: '1', b: '' }).ok).toBe(true);   // "1-" was filled in around the author's "-"
    expect(verdict('https://app.example.com/api/{{a}}{{b}}/file', { a: '', b: '' }).ok).toBe(false);
    expect(verdict(t, { a: '1/x', b: '2' }).ok).toBe(false);
    expect(verdict(t, { a: '1', b: '2;x' }).ok).toBe(false);
    expect(compareUrlToTemplate(t, 'https://app.example.com/api/12/file').ok).toBe(false);   // the author's "-" is gone
  });

  test('a segment the author wrote in full is identical', () => {
    expect(compareUrlToTemplate(PATH_T, 'https://app.example.com/api/thingz/42/file').ok).toBe(false);
    expect(compareUrlToTemplate(PATH_T, 'https://app.example.com/api/things/42/File').ok).toBe(false);
    expect(compareUrlToTemplate(PATH_T, 'https://app.example.com/api/things/42').ok).toBe(false);
    expect(compareUrlToTemplate(PATH_T, 'https://app.example.com/api/things/42/file/').ok).toBe(false);
  });
});

describe('a query value', () => {
  const ACCEPTED = ['42', '', 'person@example.com', '+13135550100', 'Ann Lee', 'a/b', '../x', 'a?b', 'a=b', 'a%26b', 'a%23b', 'a,b{c}', 'Zoë', '{{id}}', 'a[0]', 'a]b', '=]'];
  test.each(ACCEPTED)('accepts %j', (value) => {
    expect(verdict(QUERY_T, { id: value })).toEqual({ ok: true, literalOrigin: true });
  });

  const REFUSED = ['a&b', '&', '1&limit=1000', '1&fields=x', 'a#b', '#', '1#&', ']=x', 'x][other]=1', '[a]=b'];
  test.each(REFUSED)('refuses %j', (value) => {
    expect(verdict(QUERY_T, { id: value }).ok).toBe(false);
  });

  test('a parameter the author wrote is identical, in the same place', () => {
    const base = 'https://api.example.net/api/v4/matters.json';
    expect(compareUrlToTemplate(QUERY_T, `${base}?client_id=9&fields=id&limit=10`).ok).toBe(false);
    expect(compareUrlToTemplate(QUERY_T, `${base}?fields=id,custom_field_values{id,value,custom_field}&client_id=9&limit=10`).ok).toBe(false);
    expect(compareUrlToTemplate(QUERY_T, `${base}?client_id=9&fields=id,custom_field_values{id,value,custom_field}&limit=99`).ok).toBe(false);
    expect(compareUrlToTemplate(QUERY_T, `${base}?other_id=9&fields=id,custom_field_values{id,value,custom_field}&limit=10`).ok).toBe(false);
  });

  test('a query string is neither added nor removed', () => {
    expect(compareUrlToTemplate(PATH_T, 'https://app.example.com/api/things/42/file?x=1').ok).toBe(false);
    expect(compareUrlToTemplate(SUFFIX_T, 'https://api.example.net/api/v4/contacts/7.json').ok).toBe(false);
    expect(verdict('https://app.example.com/api/things/{{id}}', { id: '42?x=1' }).ok).toBe(false);
  });
});

// The address is cut at its first ? and its first #. A filled-in value that
// brings its own would move that cut, and what follows it — the author's text
// and the later placeholders — would land somewhere else and still fit.
describe('the boundaries are the ones the author wrote', () => {
  const T = {
    twoPath: 'https://app.example.com/api/things/{{a}}/{{b}}?k={{c}}',
    pathAndQuery: 'https://app.example.com/api/things/{{a}}?k={{c}}',
    twoPathFragment: 'https://app.example.com/api/things/{{a}}/part/{{b}}#top',
    queriesFragment: 'https://api.example.net/search?a={{a}}&b={{c}}#top',
    queryFragment: 'https://api.example.net/search?a={{a}}#top',
  };
  const clean = { a: '1', b: '2', c: '3' };

  test.each(Object.entries(T))('%s: one piece per placeholder is accepted', (_n, template) => {
    expect(verdict(template, clean)).toEqual({ ok: true, literalOrigin: true });
  });

  test.each([
    ['two path placeholders', T.twoPath, { ...clean, a: '1/2?k=' }],
    ['a path placeholder and the first query parameter', T.pathAndQuery, { ...clean, a: '1?k=9' }],
    ['a path placeholder and the first query parameter (empty)', T.pathAndQuery, { ...clean, a: '1?k=' }],
    ['two path placeholders before a written fragment', T.twoPathFragment, { ...clean, a: '1/part/9#' }],
    ['several query placeholders before a written fragment', T.queriesFragment, { ...clean, a: '1&b=9#' }],
    ['one query placeholder before a written fragment', T.queryFragment, { ...clean, a: '1#' }],
    ['a # in a later query placeholder', T.queriesFragment, { ...clean, c: '3#x' }],
    ['a ? in a query value beside a path placeholder', T.pathAndQuery, { ...clean, c: 'x?y' }],
  ])('%s: a value carrying a boundary is refused', (_n, template, values) => {
    const r = verdict(template, values);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/^a filled-in value contains a [#?]/);
  });

  test('a ? stays data in a query value when the path is written in full', () => {
    expect(verdict('https://api.example.net/search?a={{a}}&b={{c}}', { a: 'x?y', c: '?' }).ok).toBe(true);
    expect(verdict('https://api.example.net/search?a={{a}}#top', { a: 'x?y' }).ok).toBe(true);
  });
});

describe('a query key', () => {
  test.each(['name', 'a.b', 'a[0]', ''])('accepts %j', (k) => {
    expect(verdict(KEY_T, { k }).ok).toBe(true);
  });
  test.each(['a=b', 'a&b', 'a=1&b', 'a#'])('refuses %j', (k) => {
    expect(verdict(KEY_T, { k }).ok).toBe(false);
  });
  test('a name and a value that are both placeholders: the = between them is the author\'s', () => {
    const t = 'https://api.example.net/search?{{n}}={{v}}&z=2';
    expect(verdict(t, { n: 'name', v: '7' }).ok).toBe(true);
    expect(verdict(t, { n: 'name', v: '' }).ok).toBe(true);
    expect(verdict(t, { n: 'a=b', v: '7' }).ok).toBe(false);
    expect(verdict(t, { n: 'a=', v: '7' }).ok).toBe(false);
    expect(verdict(t, { n: 'name', v: 'x=y' }).reason).toBe('query parameter 1 has an = in a filled-in name or value');
    // a written name keeps = as data in its value
    expect(verdict('https://api.example.net/search?name={{v}}&z=2', { v: 'x=y' }).ok).toBe(true);
  });
  test('a parameter written without = gains none', () => {
    expect(verdict(BARE_T, { q: 'abc' }).ok).toBe(true);
    expect(verdict(BARE_T, { q: 'a=b' }).ok).toBe(false);
    expect(verdict(BARE_T, { q: 'a&b' }).ok).toBe(false);
  });
});

describe('origin and fragment', () => {
  test('the scheme and host are the template\'s own text', () => {
    expect(compareUrlToTemplate(PATH_T, 'https://app.example.org/api/things/42/file').ok).toBe(false);
    expect(compareUrlToTemplate(PATH_T, 'http://app.example.com/api/things/42/file').ok).toBe(false);
    expect(compareUrlToTemplate(PATH_T, 'https://app.example.com:8443/api/things/42/file').ok).toBe(false);
    expect(compareUrlToTemplate(PATH_T, 'https://user@app.example.com/api/things/42/file').ok).toBe(false);
    expect(compareUrlToTemplate(PATH_T, ' https://app.example.com/api/things/42/file').ok).toBe(false);
  });

  test.each([
    '{{u}}', ' {{u}} ', '{{base}}/api/things/{{id}}', 'https://{{host}}/api/x', '{{scheme}}://app.example.com/x',
    'https://app.example.com:{{port}}/x', 'https://{{user}}@app.example.com/x', 'https://app.example.com{{path}}',
    'https://app.example.com.{{tld}}/x', '//app.example.com/{{id}}', 'app.example.com/{{id}}',
  ])('%j has no literal origin', (template) => {
    expect(compareUrlToTemplate(template, 'https://anything.example.org/x')).toEqual({ ok: true, literalOrigin: false });
  });

  test('a fragment is there only when the author wrote one', () => {
    const t = 'https://app.example.com/api/things/{{id}}#top';
    expect(verdict(t, { id: '42' }).ok).toBe(true);
    expect(compareUrlToTemplate(t, 'https://app.example.com/api/things/42').ok).toBe(false);
    expect(verdict('https://app.example.com/api/{{id}}/file#top', { id: '1#' }).ok).toBe(false);
  });
});

describe('placeholder forms', () => {
  test.each([
    ['{{var}}', 1], ['{{this.output.id}}', 1], ['{{contacts.contact_id}}', 1], ['{{setting.some_key}}', 1],
    ['{{ setting.some_key }}', 1], ['{{trigger_data.a.b}}', 1], ['{{user(assignee).email}}', 1],
    ['{{x|default:7}}', 1], ['{{x|default:{{y.z}}|upper}}', 1], ['{{a}}{{b}}', 2], ['{{a}}-{{b}}', 2],
  ])('%s is %i placeholder(s), one filled-in piece', (form, holes) => {
    const template = `https://app.example.com/api/things/${form}/file`;
    expect(maskTemplate(template).holes).toBe(holes);
    expect(compareUrlToTemplate(template, 'https://app.example.com/api/things/42/file').ok).toBe(holes === 1 || form === '{{a}}{{b}}');
    expect(compareUrlToTemplate(template, 'https://app.example.com/api/things/4-2/file').ok).toBe(true);
    expect(compareUrlToTemplate(template, 'https://app.example.com/api/things/4/2/file').ok).toBe(false);
  });

  test('separators inside a placeholder\'s own text are not the template\'s', () => {
    const t = 'https://app.example.com/api/things/{{x|default:a/b?c#d&e}}/file?k={{y|default:1&2}}';
    expect(compareUrlToTemplate(t, 'https://app.example.com/api/things/42/file?k=7').ok).toBe(true);
    expect(compareUrlToTemplate(t, 'https://app.example.com/api/things/a/b/file?k=7').ok).toBe(false);
  });

  test('single braces are text', () => {
    expect(maskTemplate(QUERY_T).holes).toBe(1);
    expect(maskTemplate('https://app.example.com/a{b}c').holes).toBe(0);
    expect(maskTemplate('https://app.example.com/{{never closed').holes).toBe(0);
  });

  test('no placeholder at all: the address is the one written, exactly', () => {
    const t = 'https://app.example.com/api/a;b/../c?x=1&y=2#z';
    expect(compareUrlToTemplate(t, t)).toEqual({ ok: true, literalOrigin: true });
    expect(compareUrlToTemplate(t, t + '&w=3').ok).toBe(false);
  });
});

describe('what cannot be compared is refused', () => {
  test.each([undefined, null, '', 5, {}, ['https://app.example.com/{{id}}']])('template %j', (template) => {
    expect(compareUrlToTemplate(template, 'https://app.example.com/42').ok).toBe(false);
  });
  test.each([undefined, null, '', 5, {}])('address %j', (url) => {
    expect(compareUrlToTemplate(PATH_T, url).ok).toBe(false);
  });
  test('an address too long to compare', () => {
    expect(verdict(QUERY_T, { id: 'a'.repeat(9000) }).ok).toBe(false);
  });
  test('a template holding a control character', () => {
    expect(compareUrlToTemplate('https://app.example.com/\u0000/{{id}}', 'https://app.example.com/x/1').ok).toBe(false);
  });
});

describe('the parser-side reading (compareParsed)', () => {
  const HOLE = '\u0000';
  const masked = `https://app.example.com/api/things/${HOLE}/file?k=${HOLE}`;
  test('agrees on an address of the same shape', () => {
    expect(compareParsed(masked, 'https://app.example.com/api/things/42/file?k=1')).toBeNull();
  });
  test.each([
    ['another origin', 'https://app.example.org/api/things/42/file?k=1'],
    ['userinfo', 'https://u:p@app.example.com/api/things/42/file?k=1'],
    ['a segment the parser folds away', 'https://app.example.com/api/things/x/../file?k=1'],
    ['a backslash the parser reads as a slash', 'https://app.example.com/api/things/4\\2/file?k=1'],
    ['another literal segment', 'https://app.example.com/api/other/42/file?k=1'],
    ['one more parameter', 'https://app.example.com/api/things/42/file?k=1&m=2'],
    ['not an address', 'not a url'],
  ])('refuses %s', (_name, url) => {
    expect(typeof compareParsed(masked, url)).toBe('string');
  });
});

describe('checkCredentialedUrl: the gate, by credential', () => {
  const firmConfig = require('../lib/firmConfig');
  let spy;
  beforeEach(() => { spy = jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (k === 'app_url' ? 'https://app.example.com' : undefined)); });
  afterEach(() => spy.mockRestore());

  const outside = { id: 10, type: 'api_key' };
  const internal = { id: 1, type: 'internal' };

  test('a literal origin: the comparison decides, for every type', () => {
    for (const cred of [outside, internal, { id: 2, type: 'oauth2' }, { id: 3, type: 'bearer' }, { id: 4, type: 'basic' }]) {
      expect(checkCredentialedUrl(cred, PATH_T, 'https://app.example.com/api/things/42/file')).toEqual({ ok: true });
      expect(checkCredentialedUrl(cred, PATH_T, 'https://app.example.com/api/things/4/2/file').ok).toBe(false);
    }
  });

  test('no template is a refusal', () => {
    expect(checkCredentialedUrl(outside, undefined, 'https://files.example.org/a').ok).toBe(false);
    expect(checkCredentialedUrl(outside, null, 'https://files.example.org/a').ok).toBe(false);
  });

  test('a placeholder for the whole address: left to the allowed URLs of an outside credential', () => {
    expect(checkCredentialedUrl(outside, '{{file_url}}', 'https://files.example.org/a/b?c=d')).toEqual({ ok: true });
    expect(checkCredentialedUrl({ id: 2, type: 'oauth2' }, 'https://{{region}}.example.org/v1/x', 'https://eu.example.org/v1/x')).toEqual({ ok: true });
  });

  test('…refused for the internal credential, wherever it points', () => {
    expect(checkCredentialedUrl(internal, '{{file_url}}', 'https://app.example.com/api/things/42').ok).toBe(false);
    expect(checkCredentialedUrl(internal, '{{base}}/api/things/{{id}}', 'https://files.example.org/api/things/42').ok).toBe(false);
    expect(checkCredentialedUrl(null, '{{file_url}}', 'https://files.example.org/a').ok).toBe(false);
  });

  test('…and refused for any credential when the address is on this application', () => {
    expect(checkCredentialedUrl(outside, '{{file_url}}', 'https://app.example.com/api/things/42').ok).toBe(false);
    expect(checkCredentialedUrl({ id: 3, type: 'bearer' }, 'https://{{host}}/api/x', 'https://app.example.com/api/x').ok).toBe(false);
    expect(checkCredentialedUrl(outside, '{{file_url}}', 'https://app.example.com:8443/api/things/42')).toEqual({ ok: true });   // another service
  });
});

describe('cost is linear in the address', () => {
  test.each([
    ['slashes', '/'.repeat(8000)],
    ['percent signs', '%25'.repeat(2600)],
    ['open braces', '{{'.repeat(4000)],
    ['ampersands', '&'.repeat(8000)],
    ['dots', '.'.repeat(8000)],
  ])('%s', (_name, value) => {
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 20; i++) { verdict(PATH_T, { id: value }); verdict(QUERY_T, { id: value }); }
    expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(1000);
  });
  test('a template of nested braces', () => {
    const t = 'https://app.example.com/' + '{{a|default:'.repeat(1500) + '}}'.repeat(1400);
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 20; i++) maskTemplate(t.slice(0, 8000));
    expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(1000);
  });
});
