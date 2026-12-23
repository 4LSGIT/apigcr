// tests/helpers/projectedRow.js
//
// The row a SELECT returns — ONLY the columns its select list names. A fake db
// that hands back a fixed row whatever the SQL selects cannot see a dropped
// column: the greeting tests passed with user_lname and user_name_style gone
// from their queries (review of 08b4421..4e0d1ef, 2026-12-23).
//
//   projectedRow(sql, { '': row })              unqualified columns
//   projectedRow(sql, { r: report, u: user })   r.id, u.email AS user_email, fr.*
//   projectedRow(sql, sources, { alias: v })    an expression `… AS alias`
//
// Like MySQL, a column the source row does not have THROWS (Unknown column),
// and so does an expression whose alias the caller did not supply. Reads the
// list up to the first FROM: not for a select list that holds a subquery.
'use strict';

function splitTop(list) {
  const out = [];
  let depth = 0; let cur = '';
  for (const ch of list) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function projectedRow(sql, sources, computed = {}) {
  const flat = String(sql).replace(/\s+/g, ' ').trim();
  const m = /^SELECT (.+?) FROM /i.exec(flat);
  if (!m) throw new Error('projectedRow: not a SELECT … FROM — ' + flat.slice(0, 80));
  const src = (alias) => {
    const s = sources[alias || ''];
    if (!s) throw new Error(`projectedRow: no source for alias "${alias || ''}"`);
    return s;
  };
  const out = {};
  for (const term of splitTop(m[1])) {
    const as = / AS `?(\w+)`?$/i.exec(term);
    const expr = as ? term.slice(0, as.index).trim() : term;
    const star = /^(?:(\w+)\.)?\*$/.exec(expr);
    if (star) { Object.assign(out, src(star[1])); continue; }
    const col = /^(?:(\w+)\.)?`?(\w+)`?$/.exec(expr);
    if (col) {
      const row = src(col[1]);
      if (!(col[2] in row)) throw new Error(`Unknown column '${expr}' in 'field list'`);
      out[as ? as[1] : col[2]] = row[col[2]];
      continue;
    }
    if (!as || !(as[1] in computed)) throw new Error(`projectedRow: no value supplied for expression "${term}"`);
    out[as[1]] = computed[as[1]];
  }
  return out;
}

module.exports = { projectedRow };
