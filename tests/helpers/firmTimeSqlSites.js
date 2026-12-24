// tests/helpers/firmTimeSqlSites.js
//
// Where SQL converts to the firm's zone (tenancy T8d-2e), read from the SOURCE
// by its syntax tree (@babel/parser, which jest runs on): the statements the
// engine twin executes are the ones the code issues, not copies of them.
//
//   fragments(file)  every string / template in the file that holds CONVERT_TZ(
//   queries(file)    every `<x>.query(<template>, [<array>])` whose template
//                    holds CONVERT_TZ( or interpolates one identifier:
//                    { sql, holes, elements } — sql with each `${name}` written
//                    as `${name}`, holes the interpolated names, elements one
//                    of 'firmTz()' | '...name' | 'value' per array element
//   bindings(sql, params)  → { placeholders, zoneAt } — how many `?` the text
//                    holds and which of them are CONVERT_TZ's target zone
'use strict';

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const ROOT = path.join(__dirname, '..', '..');
const FILES = ['routes/logs.js', 'services/emailIngestService.js', 'services/logService.js', 'services/intakeService.js', 'services/petitionIntakeService.js', 'services/caseService.js'];

function tree(rel) {
  return parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { sourceType: 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
}
function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'leadingComments' || k === 'trailingComments' || k === 'innerComments') continue;
    const v = node[k];
    if (Array.isArray(v)) v.forEach((c) => walk(c, visit));
    else if (v && typeof v === 'object') walk(v, visit);
  }
}
function templateText(t) {
  let s = '';
  t.quasis.forEach((q, i) => {
    s += q.value.cooked;
    if (i < t.expressions.length) s += '${' + (t.expressions[i].type === 'Identifier' ? t.expressions[i].name : '?expr') + '}';
  });
  return s;
}

function fragments(rel) {
  const out = [];
  walk(tree(rel), (n) => {
    if (n.type === 'StringLiteral' && n.value.includes('CONVERT_TZ(')) out.push(n.value);
    if (n.type === 'TemplateLiteral' && templateText(n).includes('CONVERT_TZ(')) out.push(templateText(n));
  });
  return out;
}

function queries(rel) {
  const out = [];
  walk(tree(rel), (n) => {
    if (n.type !== 'CallExpression' || n.callee.type !== 'MemberExpression' || n.callee.property.name !== 'query') return;
    const [a, b] = n.arguments;
    if (!a || a.type !== 'TemplateLiteral' || !b || b.type !== 'ArrayExpression') return;
    const sql = templateText(a);
    const holes = a.expressions.map((e) => (e.type === 'Identifier' ? e.name : '?expr'));
    if (!sql.includes('CONVERT_TZ(') && !holes.some((h) => /Date/.test(h))) return;
    out.push({
      sql,
      holes,
      elements: b.elements.map((e) => {
        if (e.type === 'SpreadElement') return '...' + (e.argument.type === 'Identifier' ? e.argument.name : '?expr');
        if (e.type === 'CallExpression' && e.callee.type === 'Identifier' && e.callee.name === 'firmTz' && e.arguments.length === 0) return 'firmTz()';
        return 'value';
      }),
    });
  });
  return out;
}

const ZONE_ARG = /CONVERT_TZ\((?:NOW\(\)|\?), (?:@@session\.time_zone|'UTC'|'\+00:00'), \?\)/g;

/** Placeholders in order; which of them is the last argument of a CONVERT_TZ. Throws on a CONVERT_TZ of any other shape. */
function bindings(sql) {
  const all = (sql.match(/CONVERT_TZ\(/g) || []).length;
  const shaped = (sql.match(ZONE_ARG) || []).length;
  if (all !== shaped) throw new Error(`firmTimeSqlSites: ${all - shaped} CONVERT_TZ call(s) do not take the zone as a placeholder`);
  const zoneAt = [];
  let n = 0;
  const marks = new Set();
  for (const m of sql.matchAll(ZONE_ARG)) marks.add(m.index + m[0].length - 2);   // the `?` before the closing paren
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] !== '?') continue;
    if (marks.has(i)) zoneAt.push(n);
    n++;
  }
  return { placeholders: n, zoneAt };
}

module.exports = { FILES, fragments, queries, bindings };
