#!/usr/bin/env node
// scripts/front-door/zoneExport.js
//
/**
 * Hosts-routes S5d — a saved export of a DNS zone, as `scripts/frontDoor.js
 * zone --export <file>` reads it, and everything that stage compares with:
 * pure functions, no network, no database.
 *
 * THE EXPORT FILE (strict; anything else is refused, naming the place):
 *
 *   {
 *     "zone": "firm.test",
 *     "records": [
 *       { "type": "A",   "name": "firm.test",      "content": "192.0.2.10" },
 *       { "type": "MX",  "name": "firm.test",      "content": "mx.mail.test", "priority": 10, "ttl": 300 },
 *       { "type": "TXT", "name": "_dmarc.firm.test", "content": "v=DMARC1; p=none" }
 *     ],
 *     "redirects": [ { "name": "*.firm.test", "to": "http://elsewhere.test", "mode": "Unmasked" } ]
 *   }
 *
 *   A record or a redirect that is deliberately NOT copied says so:
 *       { "type": "TXT", "name": "old.firm.test", "content": "…", "drop": true, "reason": "unused since the move" }
 *
 *   type      A | AAAA | CNAME | MX | NS | TXT | SRV | CAA | PTR
 *   name      the record's FULL name, lower case, the zone or a name under it
 *             (a `*` first label and `_` labels are names like any other)
 *   content   the value. TXT: the text itself, unquoted and in one piece
 *   priority  MX only, and required there
 *   ttl       seconds; left out = the old host's "automatic"
 *   drop      true = the old host has it and Cloudflare must NOT: the stage
 *             lists it as dropped on purpose, and finds it a fault if it is
 *             there. Always with
 *   reason    why, in a few words (it is printed)
 *   redirects what the old DNS host served that is NOT a DNS record (a
 *             registrar's URL forwarding): listed by the stage, compared
 *             with nothing
 *
 * WHAT IS COMPARED (normalize): names without case or a trailing dot; a TXT
 * as the text its strings join to — `"a" "b"` (how Cloudflare shows a text
 * cut into 255-byte strings), `ab` and the resolver's ['a', 'b'] are one
 * value; an MX by priority and target; CNAME / NS / MX / PTR targets as
 * names; an IPv6 address in its canonical text form. A TTL is never part of
 * a record's identity: a different TTL is reported, not a different record.
 * SRV and CAA are NOT compared as text by the stage: one DNS host writes an
 * SRV's priority inside the value and another beside it (normalize keeps a
 * priority for MX only), so the stage counts them and asks for a look by hand.
 *
 * THE MARKDOWN FORM (fromMarkdown, and this file run as a command): the
 * tables a registrar's DNS page is copied into by hand —
 *   | Type | Host | Value | TTL |            (and, for MX, a Priority column)
 *   | Host | Destination | Mode |            (URL redirects)
 * with a value in backticks or bare, `see below` for a value given in a
 * fenced block under a line "`<host>` <TYPE> value:", `@` for the apex.
 * The converter is strict and loud — it refuses, naming the line, whatever
 * it would otherwise skip or guess (fromMarkdown lists the cases), and a host
 * that ends in a dot. It prints a count per type: compare it with the old
 * host's own page.
 * The converter ALWAYS appends the zone to a host, because the registrar
 * this form comes from does: a host typed there as the zone's own name
 * (`firm.test` in the zone firm.test) lives at `firm.test.firm.test`, and is
 * dead. Typed as written at a DNS host that does not append, it would land on
 * the APEX. deadNames() finds them; the stage wants each one entered under
 * its real name or marked `drop` — the converter marks nothing itself.
 *
 *   node scripts/front-door/zoneExport.js <export.md> <out.json> [--zone <name>]
 *
 * writes <out.json> (refused when it exists) and prints counts and names —
 * never a record's value. Keep both files out of the repo (local/ is
 * gitignored): a zone's records name every service the firm uses.
 *
 * Tests: tests/frontDoorScript.test.js.
 */
'use strict';

const TYPES = Object.freeze(['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT', 'SRV', 'CAA', 'PTR']);
const NAME_TYPES = new Set(['CNAME', 'NS', 'MX', 'PTR']);
const RECORD_KEYS = new Set(['type', 'name', 'content', 'priority', 'ttl', 'drop', 'reason']);
const REDIRECT_KEYS = new Set(['name', 'to', 'mode', 'drop', 'reason']);

/** `drop` / `reason` of one entry, checked. → { drop: boolean, reason: string | null } */
function dropOf(r, at) {
  if (r.drop == null && r.reason == null) return { drop: false, reason: null };
  if (r.drop !== true) throw new Error(`${at}: "drop" is true or left out${r.reason != null ? ' — a "reason" belongs to a dropped entry only' : ''}`);
  if (typeof r.reason !== 'string' || !r.reason.trim() || r.reason.length > 200) throw new Error(`${at}: a dropped entry says why — "reason": a few words (at most 200 characters)`);
  return { drop: true, reason: r.reason.replace(/\s+/g, ' ').trim() };
}
const LABEL = '(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)';
const NAME_RE = new RegExp(`^(?:\\*\\.)?${LABEL}(?:\\.${LABEL})+$`);

/** A DNS name as it is compared: lower case, no trailing dot, no surrounding space. */
const fqdn = (s) => String(s == null ? '' : s).trim().toLowerCase().replace(/\.$/, '');

/** An IPv6 address in its canonical text form (RFC 5952, as the URL parser writes it); anything else as given, lower case. */
function ipv6(s) {
  const raw = String(s == null ? '' : s).trim().toLowerCase();
  if (!/^[0-9a-f:.]+$/.test(raw) || !raw.includes(':')) return raw;
  try { return new URL(`http://[${raw}]/`).hostname.slice(1, -1); } catch (_) { return raw; }
}

/**
 * The text of a TXT record. A value written as quoted strings — one, or
 * several separated by spaces — is the strings joined, with `\"` and `\\`
 * read as the character; anything else is the value as it stands.
 */
function txtValue(content) {
  const raw = String(content == null ? '' : content).trim();
  if (!raw.startsWith('"')) return raw;
  const parts = [];
  let at = 0;
  while (at < raw.length) {
    if (raw[at] === ' ' || raw[at] === '\t') { at += 1; continue; }
    if (raw[at] !== '"') return raw;                       // not a run of quoted strings: the value as it stands
    let s = '';
    let i = at + 1;
    let closed = false;
    for (; i < raw.length; i += 1) {
      if (raw[i] === '\\' && i + 1 < raw.length) { s += raw[i + 1]; i += 1; continue; }
      if (raw[i] === '"') { closed = true; break; }
      s += raw[i];
    }
    if (!closed) return raw;
    parts.push(s);
    at = i + 1;
  }
  return parts.join('');
}

/** One record as it is compared. → { type, name, content, priority: number | null, ttl: number | null } */
function normalize(r) {
  const type = String(r.type == null ? '' : r.type).trim().toUpperCase();
  let content = String(r.content == null ? '' : r.content).trim();
  if (type === 'TXT') content = txtValue(content);
  else if (type === 'AAAA') content = ipv6(content);
  else if (NAME_TYPES.has(type)) content = fqdn(content);
  else if (type !== 'A') content = content.replace(/\s+/g, ' ').toLowerCase().replace(/\.$/, '');
  const pr = type === 'MX' && r.priority != null && r.priority !== '' ? Number(r.priority) : null;
  const ttl = r.ttl == null || r.ttl === '' ? null : Number(r.ttl);
  return { type, name: fqdn(r.name), content, priority: Number.isFinite(pr) ? pr : null, ttl: Number.isFinite(ttl) ? ttl : null };
}

/** What makes two records the same record: type, name, priority (MX) and content — never the TTL. */
const keyOf = (n) => `${n.type}\u0000${n.name}\u0000${n.priority == null ? '' : n.priority}\u0000${n.content}`;
const setOf = (n) => `${n.type} ${n.name}`;

/** Is `name` the zone or a name under it? */
const inZone = (name, zone) => name === zone || name.endsWith('.' + zone);

/**
 * The export, checked and normalized. Throws an Error that names the place
 * and never a value. `zoneArg`, when given, must be the file's own zone.
 * → { zone, records: [normalized + { drop, reason }], redirects: [{ name, to, mode, drop, reason }] }
 */
function readExport(obj, zoneArg = null) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('the export is not a JSON object { zone, records, redirects }');
  for (const k of Object.keys(obj)) if (!['zone', 'records', 'redirects'].includes(k)) throw new Error(`the export has a key this format does not know: "${String(k).slice(0, 40)}"`);
  const zone = fqdn(obj.zone);
  if (!zone || !NAME_RE.test(zone) || zone.startsWith('*')) throw new Error('the export names no zone ("zone": "<the zone\'s name>")');
  if (zoneArg != null && fqdn(zoneArg) !== zone) throw new Error(`--zone names ${fqdn(zoneArg).slice(0, 80)} and the export is of ${zone} — one of them is the wrong file`);
  if (!Array.isArray(obj.records) || !obj.records.length) throw new Error('the export has no "records" list, or an empty one');
  const records = obj.records.map((r, i) => {
    const at = `records[${i}]`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`${at} is not an object`);
    for (const k of Object.keys(r)) if (!RECORD_KEYS.has(k)) throw new Error(`${at} has a key this format does not know: "${String(k).slice(0, 40)}"`);
    if (typeof r.type !== 'string' || !TYPES.includes(r.type)) throw new Error(`${at}: type is not one of ${TYPES.join(' | ')} (upper case)`);
    if (typeof r.name !== 'string' || r.name !== fqdn(r.name) || !NAME_RE.test(r.name)) throw new Error(`${at} (${r.type}): name is not a full lower-case DNS name without a trailing dot`);
    if (!inZone(r.name, zone)) throw new Error(`${at} (${r.type} ${r.name}): the name is not in the zone ${zone}`);
    if (typeof r.content !== 'string' || !r.content.trim()) throw new Error(`${at} (${r.type} ${r.name}): content is missing or empty`);
    if (r.type === 'MX') { if (!Number.isInteger(r.priority) || r.priority < 0 || r.priority > 65535) throw new Error(`${at} (MX ${r.name}): priority is required for an MX record, a whole number 0–65535`); }
    else if (r.priority != null) throw new Error(`${at} (${r.type} ${r.name}): priority belongs to MX records only`);
    if (r.ttl != null && (!Number.isInteger(r.ttl) || r.ttl < 1)) throw new Error(`${at} (${r.type} ${r.name}): ttl is seconds, a whole number — leave it out for the old host's "automatic"`);
    return { ...normalize(r), ...dropOf(r, `${at} (${r.type} ${r.name})`) };
  });
  const seen = new Set();
  for (const n of records) {
    if (seen.has(keyOf(n))) throw new Error(`the export lists the same record twice: ${n.type} ${n.name}`);
    seen.add(keyOf(n));
  }
  const redirects = (obj.redirects == null ? [] : obj.redirects);
  if (!Array.isArray(redirects)) throw new Error('"redirects" is not a list');
  const reds = redirects.map((r, i) => {
    const at = `redirects[${i}]`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`${at} is not an object`);
    for (const k of Object.keys(r)) if (!REDIRECT_KEYS.has(k)) throw new Error(`${at} has a key this format does not know: "${String(k).slice(0, 40)}"`);
    if (typeof r.name !== 'string' || !NAME_RE.test(r.name) || !inZone(fqdn(r.name), zone)) throw new Error(`${at}: name is not a full lower-case DNS name in the zone ${zone}`);
    if (typeof r.to !== 'string' || !r.to.trim()) throw new Error(`${at} (${r.name}): "to" is missing`);
    return { name: r.name, to: r.to.trim(), mode: r.mode == null ? '' : String(r.mode), ...dropOf(r, `${at} (${r.name})`) };
  });
  return { zone, records, redirects: reds };
}

/**
 * The names of the export that end in `<zone>.<zone>`: a host typed at the
 * old DNS host as a full name, to which that host appended the zone again.
 * Nothing asks for such a name. → [normalized records]
 */
const deadNames = (records, zone) => records.filter((n) => n.name === `${zone}.${zone}` || n.name.endsWith(`.${zone}.${zone}`));

/** A dead record's name with the doubled zone taken off once — where it would land if typed as written at a host that does not append. */
const asWritten = (n, zone) => n.name.slice(0, n.name.length - zone.length - 1);

/**
 * `want` against `have` (both normalized), in both directions. Pure.
 *   missing  in want, not in have          extra  in have, not in want
 *   ttl      the same record with another TTL: [{ rec, want, have }] — only where both sides state one
 * A record that differs is one missing and one extra of the same type and name.
 */
function compare(want, have) {
  const hk = new Map(have.map((n) => [keyOf(n), n]));
  const wk = new Map(want.map((n) => [keyOf(n), n]));
  const ttl = [];
  for (const [k, w] of wk) {
    const h = hk.get(k);
    if (h && w.ttl != null && h.ttl != null && w.ttl !== h.ttl) ttl.push({ rec: w, want: w.ttl, have: h.ttl });
  }
  return { missing: want.filter((n) => !hk.has(keyOf(n))), extra: have.filter((n) => !wk.has(keyOf(n))), ttl };
}

/**
 * What a resolver answered for one name and type (node:dns `resolve`), as
 * records to compare. Types it has no reading for → null.
 */
function fromResolver(type, name, answer) {
  const list = Array.isArray(answer) ? answer : [];
  if (type === 'A' || type === 'AAAA' || type === 'CNAME' || type === 'NS' || type === 'PTR') return list.map((c) => normalize({ type, name, content: String(c) }));
  if (type === 'MX') return list.map((m) => normalize({ type, name, content: String(m && m.exchange), priority: m && m.priority }));
  if (type === 'TXT') return list.map((chunks) => ({ type, name: fqdn(name), content: (Array.isArray(chunks) ? chunks : [chunks]).join(''), priority: null, ttl: null }));
  return null;
}
const RESOLVER_TYPES = Object.freeze(['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT']);

// ─────────────────────────────────────────────────────────────────────────────
// The Markdown form
// ─────────────────────────────────────────────────────────────────────────────

const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const bare = (c) => { const m = /^`([\s\S]*)`$/.exec(c); return m ? m[1] : c; };

function ttlOf(text, at) {
  const t = String(text == null ? '' : text).trim().toLowerCase();
  if (!t || t === 'automatic' || t === 'auto') return null;
  let m = /^(\d+)\s*(?:s|sec|secs|seconds?)?$/.exec(t);
  if (m) return Number(m[1]);
  m = /^(\d+)\s*(?:m|min|mins|minutes?)$/.exec(t);
  if (m) return Number(m[1]) * 60;
  m = /^(\d+)\s*(?:h|hr|hrs|hours?)$/.exec(t);
  if (m) return Number(m[1]) * 3600;
  m = /^(\d+)\s*(?:d|days?)$/.exec(t);
  if (m) return Number(m[1]) * 86400;
  throw new Error(`${at}: a TTL this converter cannot read ("${t.slice(0, 20)}")`);
}

const RECORD_HEAD = Object.freeze({ need: ['type', 'host', 'value'], may: ['priority', 'ttl'] });
const REDIRECT_HEAD = Object.freeze({ need: ['host', 'destination'], may: ['mode'] });
/** Which of the two tables a header row is — 'records' | 'redirects' | null (anything else, a data row included). */
function headKind(head) {
  const fits = (h) => new Set(head).size === head.length && h.need.every((c) => head.includes(c)) && head.every((c) => h.need.includes(c) || h.may.includes(c));
  return fits(RECORD_HEAD) ? 'records' : fits(REDIRECT_HEAD) ? 'redirects' : null;
}

/** A host cell as it was typed, lower case. A trailing dot is refused: nobody can say what the old host made of it. */
function hostTyped(raw, at) {
  const h = bare(String(raw == null ? '' : raw).trim()).trim().toLowerCase();
  if (!h) throw new Error(`${at}: no host — write @ for the zone itself`);
  if (h.endsWith('.')) throw new Error(`${at}: the host ${h.slice(0, 80)} ends in a dot — absolute or relative? A DNS host that appends the zone makes it a name under the zone, a zone file reads it as a full name. Rewrite it without the dot, as the old host's page shows it`);
  return h;
}

/**
 * The value of a fenced block. One line is the value. Several lines are
 * joined only where the join cannot be wrong: one unbroken base64 run cut
 * into lines (joined with nothing), or a run of quoted strings (one value in
 * several strings). Anything else is refused — a space lost or added at a
 * line end is a different record.
 */
function blockValue(body, at) {
  if (!body.length) throw new Error(`${at}: an empty value block`);
  if (body.length === 1) return body[0];
  if (body.every((l) => /^[A-Za-z0-9+/=]+$/.test(l))) return body.join('');
  if (body.every((l) => /^"(?:[^"\\]|\\.)*"$/.test(l))) return body.join(' ');
  throw new Error(`${at}: a value on ${body.length} lines that is neither one unbroken base64 run nor a run of quoted strings — how its lines join cannot be known. Put the value on ONE line`);
}

/**
 * The Markdown tables → the export object (not yet checked: hand it to
 * readExport). The zone comes from `zone`, else from a first-level heading
 * that ends in it ("# DNS Records — firm.test").
 *
 * STRICT, because a row this converter skips is a record nobody copies: it
 * throws, naming the line, on a table whose first row is not one of the two
 * headers (a row after a blank or a note line has lost its header), on a
 * header without its rule line or without a row, on a line outside a table
 * that looks like a row, on a row with another number of cells than its
 * header, on a host that ends in a dot, on an unknown type, on an empty
 * value, on "see below" without its block, on a value block no row uses, on
 * a fenced block nothing introduces, and on a block of several lines whose
 * join is a guess (blockValue).
 */
function fromMarkdown(md, { zone: zoneArg = null } = {}) {
  const text = String(md == null ? '' : md).replace(/\r\n/g, '\n');
  let zone = zoneArg ? fqdn(zoneArg) : null;
  if (!zone) {
    const h = /^#\s+.*?([a-z0-9_-]+(?:\.[a-z0-9_-]+)+)\s*$/im.exec(text);
    if (!h) throw new Error('no zone: pass --zone <name>, or start the file with a heading that ends in the zone\'s name');
    zone = fqdn(h[1]);
  }
  // ALWAYS appended, as the registrar does — a host typed as a full name ends in <zone>.<zone>
  const nameOf = (h) => (h === '@' ? zone : `${h}.${zone}`);
  const lines = text.split('\n');
  const FENCE = /^\s*```/;
  const blocks = new Map();                    // `TYPE host` → { value, line, used }
  const pending = [];                          // rows, in order; "see below" is resolved once every block is read
  const redirects = [];
  let table = null;                            // { head, kind, line, ruled, data }
  const endTable = () => {
    if (table && !table.data) throw new Error(`line ${table.line}: a table header with no row under it`);
    table = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const at = `line ${i + 1}`;
    const intro = /^\s*`([^`\n]+)`\s+([A-Za-z]+)\s+value:[ \t]*$/.exec(line);
    if (intro) {
      endTable();
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j += 1;
      if (j >= lines.length || !FENCE.test(lines[j])) throw new Error(`${at}: "value:" and no fenced block (\`\`\`) under it`);
      let e = j + 1;
      while (e < lines.length && !FENCE.test(lines[e])) e += 1;
      if (e >= lines.length) throw new Error(`line ${j + 1}: a fenced block that is never closed`);
      const key = `${intro[2].toUpperCase()} ${hostTyped(intro[1], at)}`;
      if (blocks.has(key)) throw new Error(`${at}: a second value block for ${key}`);
      blocks.set(key, { value: blockValue(lines.slice(j + 1, e).map((l) => l.trim()).filter(Boolean), `line ${j + 1}`), line: i + 1, used: false });
      i = e;
      continue;
    }
    if (FENCE.test(line)) throw new Error(`${at}: a fenced block that no line "\`<host>\` <TYPE> value:" introduces — its value would be read by nothing`);
    if (!/^\s*\|/.test(line)) {
      endTable();
      if (line.includes(' | ') || (line.match(/\|/g) || []).length >= 2) throw new Error(`${at}: a line that looks like a table row and does not start with "|" — it would be skipped. Start every row of a table with "|"`);
      continue;
    }
    const row = cells(line);
    const isRule = row.every((c) => /^:?-+:?$/.test(c));
    if (!table) {
      const head = row.map((c) => c.toLowerCase());
      const kind = isRule ? null : headKind(head);
      if (!kind) throw new Error(`${at}: a table starts here with a row that is not a header this converter knows — Type | Host | Value [| Priority] [| TTL], or Host | Destination [| Mode]. A row after a blank or a note line has lost its header: close the gap`);
      table = { head, kind, line: i + 1, ruled: false, data: 0 };
      continue;
    }
    if (isRule) {
      if (table.ruled || table.data) throw new Error(`${at}: a second rule line in one table`);
      table.ruled = true;
      continue;
    }
    if (!table.ruled) throw new Error(`${at}: a row straight under a header — the rule line (|---|---|) is missing`);
    if (row.length !== table.head.length) throw new Error(`${at}: ${row.length} cells under a header of ${table.head.length} — a "|" inside a value cannot be read; put the value in a block below`);
    table.data += 1;
    const col = (name) => { const j = table.head.indexOf(name); return j < 0 ? null : row[j]; };
    const host = hostTyped(col('host'), at);
    if (table.kind === 'redirects') {
      const to = bare(col('destination'));
      if (!to) throw new Error(`${at}: no destination`);
      redirects.push({ name: nameOf(host), to, mode: col('mode') || '' });
      continue;
    }
    const type = bare(col('type')).toUpperCase();
    if (!TYPES.includes(type)) throw new Error(`${at}: the type ${type.slice(0, 20) || '(empty)'} is not one of ${TYPES.join(' | ')}`);
    const value = bare(col('value'));
    if (!value) throw new Error(`${at}: no value`);
    const rec = { type, name: nameOf(host), content: value };
    const below = /^see below$/i.test(value) ? `${type} ${host}` : null;
    const pr = col('priority');
    if (pr != null && pr !== '') { if (!/^\d+$/.test(pr)) throw new Error(`${at}: the priority is not a number`); rec.priority = Number(pr); }
    const ttl = ttlOf(col('ttl'), at);
    if (ttl != null) rec.ttl = ttl;
    pending.push({ rec, below, at, host });
  }
  endTable();
  const records = pending.map(({ rec, below, at, host }) => {
    if (!below) return rec;
    const b = blocks.get(below);
    if (!b) throw new Error(`${at}: "see below", and no block "\`${host}\` ${rec.type} value:" follows`);
    if (b.used) throw new Error(`${at}: "see below" names a value block another row already used (${below})`);
    b.used = true;
    return { ...rec, content: b.value };
  });
  for (const [key, b] of blocks) if (!b.used) throw new Error(`line ${b.line}: the value block for ${key} is used by no row — no row of that type and host says "see below"`);
  if (!records.length) throw new Error('no record table found (a header with Type, Host and Value)');
  return { zone, records, redirects };
}

module.exports = { TYPES, RESOLVER_TYPES, fqdn, ipv6, txtValue, normalize, keyOf, setOf, inZone, readExport, deadNames, asWritten, compare, fromResolver, fromMarkdown, ttlOf, blockValue, headKind };

if (require.main === module) {
  const fs = require('fs');
  const argv = process.argv.slice(2);
  const zi = argv.indexOf('--zone');
  const zone = zi >= 0 ? argv.splice(zi, 2)[1] : null;
  const [src, dst] = argv;
  try {
    if (!src || !dst || argv.length !== 2) throw new Error('usage: node scripts/front-door/zoneExport.js <export.md> <out.json> [--zone <name>]');
    const obj = fromMarkdown(fs.readFileSync(src, 'utf8'), { zone });
    const ex = readExport(obj);
    fs.writeFileSync(dst, JSON.stringify(obj, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const byType = ex.records.reduce((a, n) => { a[n.type] = (a[n.type] || 0) + 1; return a; }, {});
    process.stdout.write(`  · zone ${ex.zone}: ${ex.records.length} record(s) — ${Object.entries(byType).map(([t, n]) => `${t} ${n}`).join(', ')}; ${ex.redirects.length} redirect(s) that are not DNS\n`);
    process.stdout.write('  · count each type on the old host\'s own page — every screen of it; mail records often have one of their own — and compare: a row this converter did not get is a record nobody copies\n');
    for (const n of deadNames(ex.records, ex.zone)) process.stdout.write(`  ! ${n.type} ${n.name} — dead at the old host (the zone was appended to a full name): enter it under this real name, or mark it "drop": true with a "reason" in ${dst} — never as written (${asWritten(n, ex.zone)})\n`);
    process.stdout.write(`\nGO — wrote ${dst} (no value was printed). Next: node scripts/frontDoor.js zone --export ${dst}\n`);
  } catch (e) {
    process.stdout.write(`\nNO-GO — ${String(e.code === 'EEXIST' ? `${dst} exists — it was not overwritten` : e.message).replace(/\s*\n\s*/g, ' ')}\n`);
    process.exit(1);
  }
}
