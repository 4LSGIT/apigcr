// services/resolverService.js
//
// Universal placeholder resolver.
// Resolves {{table.column|modifier}} placeholders against live DB data.
// Fetches all referenced tables in a single JOIN query.
//
// Usage:
//   const { resolve } = require('./resolverService');
//   const result = await resolve({
//     db,
//     text: "Hi {{contacts.contact_fname}}, your appt is {{appts.appt_date|date:dddd MMMM Do}}",
//     refs: {
//       contacts: { contact_id: 1001 },
//       appts:    { appt_id: 456 }
//     },
//     strict: false
//   });
//
// Placeholder syntax:
//   {{table.column}}
//   {{table.column|modifier}}
//   {{table.column|default:fallback text}}
//   {{table.column|default:{{other.column}}|upper}}
//
// Pseudo-tables (PSEUDO_TABLES — in-memory, no SQL, dot-paths supported):
//   {{trigger_data.key}}         — from refs.trigger_data = <the object>
//   {{trigger_data.a.b.c}}       — dot-path supported for nested objects
//   {{send.unsubscribe_url}}     — from refs.send, CALLER-SUPPLIED only (YisraMail
//                                  C2 passes { unsubscribe_url, preferences_url,
//                                  topic_key, topic_label } for a marketing send)
//   {{firm.postal_address}}      — from refs.firm when the caller passes it (a
//                                  send-start snapshot — it wins untouched), else
//                                  the MERGED identity of the send, computed now:
//                                  the send's brand where the brand has a value,
//                                  else the firm (services/brandService.js). name,
//                                  postal_address, phone, email, logo_url,
//                                  site_url, public_url, sms_from, email_from —
//                                  and attorney_name, debt_relief_statement,
//                                  ad_label, which are always the firm's.
//                                  No brand = the firm's values, from
//                                  lib/firmConfig in memory; sms_from /
//                                  email_from are the one fresh settings read
//                                  the send sites make, made only when the text
//                                  names one the brand does not supply.
//   {{brand.sms_from}}           — RAW: the brand's own stored value, nothing
//                                  inherited — unresolved when the send has no
//                                  brand or the brand leaves the field blank, so
//                                  {{brand.sms_from|default:{{users.default_phone}}}}
//                                  means "the brand's line, else the provider's".
//                                  name, slug, phone, email, logo_url, site_url,
//                                  postal_address, sms_from, email_from,
//                                  public_url, favicon_url, accent_color. Never caller-supplied
//                                  (refs.brand is ignored).
//   The send's brand: refs.brand_id when the caller passes the key (null = the
//   firm, no lookup); else, only when the text holds a firm.* / brand.*
//   placeholder and refs.appts is anchored on appt_id, one query for
//   appts.brand_id; with no appointment and refs.cases anchored on case_id,
//   one query for cases.brand_id. With a refs.firm snapshot there is no brand at all: no
//   lookup, firm.* is the snapshot, brand.* is unresolved (campaigns).
//   {{staff.fname}}              — the person the message is from (lib/staffRef.js):
//                                  refs.staff_user when the caller passes the key,
//                                  else the appointment's provider, the case's
//                                  staff, the send's brand's default person, the
//                                  firm's (setting firm_default_staff) — the first
//                                  that is an ACTIVE user. id, fname, lname, name,
//                                  initials, email, phone, title, pname, goes_by,
//                                  formal_name. Unresolved when there is
//                                  nobody. Never caller-supplied (refs.staff is
//                                  ignored). Looked up only when the text names it;
//                                  beside a refs.firm snapshot there is no brand, so
//                                  the brand's default person is skipped.
//   {{setting.KEY}}              — an app_settings value, read once per resolve
//   {{setting.KEY.email}}          through lib/settingRefs (get_setting's gate:
//                                  exact key, never a secret). .id / .email /
//                                  .phone / .name on user-type settings. A secret
//                                  fails the resolve (errorType 'security', like a
//                                  blocked column); an unknown key or bad field
//                                  stays unresolved. refs.setting is ignored —
//                                  never caller-supplied.
//   Missing / unset keys leave the placeholder unresolved (soft-fail), same as
//   missing columns — a |default: fills them. The compliance FOOTER is not a
//   placeholder (escape:'html' would escape its markup): lib/complianceFooter.js.
//   scanExpressionRefs still reports send.* / firm.* / brand.* as table refs,
//   so the two whitelist validators built on it (esign expressions in
//   services/esignPrefillService.js, portal cards in lib/portalCardEngine.js)
//   keep refusing them.
//
// Modifiers (applied left-to-right):
//   default:VALUE or default:{{table.col}}
//   date:FORMAT / time:FORMAT / datetime:FORMAT
//   phone           → (123) 456-7890
//   email_mask      → t***@e*****.com
//   ssn_mask        → ***-**-6789
//   ssn_last4       → 6789
//   upper/uppercase, lower/lowercase, cap/capitalize
//
// FORMAT TOKENS: YYYY MM MMMM MMM DD D Do DoW dddd ddd HH hh h mm ss A

// ─────────────────────────────────────────────────────────────
// Security config
// ─────────────────────────────────────────────────────────────

const ALLOWED_TABLES = [
  'contacts',
  'cases',
  'appts',
  'tasks',
  'log',
  'users',
  'phone_lines',
  'scheduled_jobs',
  'workflows',
  'workflow_executions',
  'sequence_enrollments',
  'sequence_templates',
];

// contacts USED to block contact_ssn. Removed 2026-09-24 on Fred's ruling:
// the firm files Form 121, staff read the number all day, and the resolver
// was the one surface pretending otherwise while case.html rendered it in a
// table and getContact returned it via SELECT *. Treat it as an ordinary
// column here. What still refuses SSN does so for reasons that are not
// secrecy-from-staff: lib/portalCardEngine.js (its own deny-by-default
// whitelist — those values land in a CLIENT browser) and lib/domainEvents.js
// (envelopes persist independently of the contact row).
//
// cases.custom / contacts.custom (custom-fields S2) are blocked for a
// different reason again: the raw JSON bag never travels whole (design doc
// §3) — a placeholder would print it as [object Object] at best. Individual
// fields become resolvable as named cf_ columns once S3's virtual columns
// exist.
const BLOCKED_COLUMNS = {
  users: ['password', 'password_hash', 'reset_token', 'reset_expires', 'recovery_email', 'password_version'],
  cases: ['custom'],
  contacts: ['custom'],
};

// Resolved from refs.<name> by the same dot-path walk, never by SQL (header).
const PSEUDO_TABLES = Object.freeze(['trigger_data', 'send', 'firm', 'setting', 'brand', 'staff']);

// ─────────────────────────────────────────────────────────────
// Placeholder scanner — depth-counting character scanner
// Handles nested {{...}} correctly, which regex cannot.
// ─────────────────────────────────────────────────────────────

/**
 * Find all top-level {{...}} placeholders in text.
 * Returns array of { match: string, start: number, end: number }
 */
function findPlaceholders(text) {
  const results = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '{' && text[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === '{' && text[j + 1] === '{')       { depth++; j += 2; }
        else if (text[j] === '}' && text[j + 1] === '}') { depth--; j += 2; }
        else j++;
      }
      if (depth === 0) {
        results.push({ match: text.slice(i, j), start: i, end: j });
        i = j;
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  return results;
}

/**
 * Replace all top-level placeholders in text using a resolver function.
 * Leaves unresolved placeholders in place (returns the original match string).
 */
function replacePlaceholders(text, resolveFn) {
  let result = '';
  let lastEnd = 0;
  for (const { match, start, end } of findPlaceholders(text)) {
    result += text.slice(lastEnd, start);
    const resolved = resolveFn(match);
    result += resolved !== null ? resolved : match;
    lastEnd = end;
  }
  result += text.slice(lastEnd);
  return result;
}

// ─────────────────────────────────────────────────────────────
// Split modifier parts — handles nested braces in defaults
// ─────────────────────────────────────────────────────────────

function splitParts(content) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (const ch of content) {
    if (ch === '|' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      if (ch === '{') depth++;
      if (ch === '}') depth--;
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

// ─────────────────────────────────────────────────────────────
// Date formatter — marker-based to prevent token re-substitution
// e.g. 'h' (hour) must not replace the 'h' inside already-resolved "March"
// ─────────────────────────────────────────────────────────────

const pad = n => String(n).padStart(2, '0');

const ORDINAL_WORDS = [
  'First','Second','Third','Fourth','Fifth','Sixth','Seventh','Eighth','Ninth','Tenth',
  'Eleventh','Twelfth','Thirteenth','Fourteenth','Fifteenth','Sixteenth','Seventeenth',
  'Eighteenth','Nineteenth','Twentieth','Twenty-first','Twenty-second','Twenty-third',
  'Twenty-fourth','Twenty-fifth','Twenty-sixth','Twenty-seventh','Twenty-eighth',
  'Twenty-ninth','Thirtieth','Thirty-first'
];

const ordinal = n => {
  if (n % 100 >= 11 && n % 100 <= 13) return n + 'th';
  switch (n % 10) {
    case 1: return n + 'st';
    case 2: return n + 'nd';
    case 3: return n + 'rd';
    default: return n + 'th';
  }
};

const WEEKDAYS      = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const WEEKDAYS_ABBR = ['Sun','Mon','Tues','Wed','Thurs','Fri','Sat'];
const MONTHS        = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const MONTHS_ABBR   = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sept','Oct','Nov','Dec'];

function formatDate(value, format) {
  const d = new Date(value);
  if (isNaN(d)) return null;

  const tokens = {
    YYYY:  String(d.getFullYear()),
    MMMM:  MONTHS[d.getMonth()],
    MMM:   MONTHS_ABBR[d.getMonth()],
    MM:    pad(d.getMonth() + 1),
    DoW:   ORDINAL_WORDS[d.getDate() - 1] || String(d.getDate()),
    Do:    ordinal(d.getDate()),
    DD:    pad(d.getDate()),
    D:     String(d.getDate()),
    dddd:  WEEKDAYS[d.getDay()],
    ddd:   WEEKDAYS_ABBR[d.getDay()],
    HH:    pad(d.getHours()),
    hh:    pad(d.getHours() % 12 || 12),
    h:     String(d.getHours() % 12 || 12),
    mm:    pad(d.getMinutes()),
    ss:    pad(d.getSeconds()),
    A:     d.getHours() >= 12 ? 'PM' : 'AM',
  };

  // Phase 1: replace each token with a unique null-char marker.
  // Sorted longest-first so MMMM is matched before MM, Do before D, etc.
  // Using null chars (\x00) as delimiters guarantees no collision with
  // user text or token values.
  const markers = {};
  let out = format;
  Object.keys(tokens)
    .sort((a, b) => b.length - a.length)
    .forEach((token, i) => {
      const marker = `\x00${i}\x00`;
      out = out.split(token).join(marker);
      markers[marker] = tokens[token];
    });

  // Phase 2: replace markers with their values
  for (const [marker, val] of Object.entries(markers)) {
    out = out.split(marker).join(val);
  }

  return out;
}

// ─────────────────────────────────────────────────────────────
// Other modifiers
// ─────────────────────────────────────────────────────────────

function formatPhone(value) {
  if (!value) return value;
  const d = String(value).replace(/\D/g, '');
  if (d.length === 10) return `(${d.slice(0,3)}) ${d.slice(3,6)}-${d.slice(6)}`;
  if (d.length === 7)  return `${d.slice(0,3)}-${d.slice(3)}`;
  return value;
}

// SSN formatters. Format matches esignPrefillService.ssnMasked exactly
// ('xxx-xx-6789') — the same number must not render two ways depending on
// which layer printed it. Fewer than four digits yields '' rather than a
// partial mask: 'xxx-xx-' with nothing after it is worse than a blank the
// template collapses. Generic like `phone` — applied to whatever value the
// placeholder resolved to, SSN-shaped or not.
function ssnLast4(value) {
  const digits = String(value == null ? '' : value).replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : '';
}

function ssnMask(value) {
  const last4 = ssnLast4(value);
  return last4 ? `xxx-xx-${last4}` : '';
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return email;
  const [local, domain] = email.split('@');
  const parts = domain.split('.');
  const tld   = parts.pop();
  const dn    = parts.join('.');

  const maskStr = (s) =>
    s.length <= 1 ? s :
    s.length === 2 ? s[0] + '*' :
    s[0] + '*'.repeat(s.length - 2) + s.at(-1);

  return `${maskStr(local)}@${maskStr(dn)}.${tld}`;
}

function applyTextTransform(value, mod) {
  if (typeof value !== 'string') return value;
  switch (mod) {
    case 'upper': case 'uppercase': return value.toUpperCase();
    case 'lower': case 'lowercase': return value.toLowerCase();
    case 'cap':   case 'capitalize':
      return value.toLowerCase().split(/\s+/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    default: return value;
  }
}

// ─────────────────────────────────────────────────────────────
// Nested path accessor — used for the pseudo-tables (trigger_data, send, firm, brand).
// Mirrors sequenceEngine.checkCondition's dot-path lookup so that
// {{trigger_data.a.b.c}} and paramMap: { x: "trigger_data.a.b.c" }
// walk an object the same way.
// ─────────────────────────────────────────────────────────────

function getNestedValue(obj, path) {
  if (!obj || !path) return undefined;
  return path.split('.').reduce((current, key) => current?.[key], obj);
}

// ─────────────────────────────────────────────────────────────
// Expression scanner — PURE, exported (Phase 2E, esign)
// ─────────────────────────────────────────────────────────────

/**
 * Statically scan a template-expression string for its real-table references,
 * using the SAME scanner (findPlaceholders) and splitter (splitParts) the
 * resolver itself uses — so anything this reports is exactly what resolve()
 * would try to fetch, including refs hidden inside nested |default:{{...}}.
 *
 * Consumers (esignTemplateService) validate the result against
 * ALLOWED_TABLES / BLOCKED_COLUMNS + information_schema at SAVE time, so a
 * template can never store an expression that only fails at send time.
 *
 * PURE — no db, no refs, no side effects.
 *
 * @param {string} text
 * @returns {{ refs: Array<{table:string, column:string}>,
 *             triggerData: boolean,       // any {{trigger_data.*}} seen
 *             placeholderCount: number }} // top-level {{...}} found
 */
function scanExpressionRefs(text) {
  const refs = [];
  let triggerData = false;
  let placeholderCount = 0;

  const walk = (content, depth = 0) => {
    if (depth > 20) return;
    const parts = splitParts(content);
    if (!parts.length) return;

    const head = parts[0];
    const dotIdx = head.indexOf('.');
    if (dotIdx !== -1) {
      const table  = head.slice(0, dotIdx).trim();
      const column = head.slice(dotIdx + 1).trim();
      if (table === 'trigger_data') triggerData = true;
      else refs.push({ table, column });
    }

    for (const mod of parts.slice(1)) {
      if (mod.startsWith('default:')) {
        const inner = mod.slice(8).trim();
        if (inner.startsWith('{{') && inner.endsWith('}}')) {
          walk(inner.slice(2, -2), depth + 1);
        }
      }
    }
  };

  if (typeof text === 'string') {
    for (const { match } of findPlaceholders(text)) {
      placeholderCount += 1;
      walk(match.slice(2, -2));
    }
  }

  return { refs, triggerData, placeholderCount };
}

// ─────────────────────────────────────────────────────────────
// Core resolver
// ─────────────────────────────────────────────────────────────

// A resolved value is substituted into `text` verbatim. When the caller's
// `text` is SERIALIZED JSON (the sequence engine stringifies a step's
// action_config, resolves, then parses it back), a value containing a quote,
// a backslash or a newline breaks the parse — and the caller's catch then runs
// the step with its config ENTIRELY unresolved, i.e. a client message full of
// literal {{...}}. `escape: 'json'` escapes each substituted value for a JSON
// string context so that cannot happen. Plain-text callers (SMS campaign
// bodies, portal cards, esign prefill, POST /resolve) pass nothing and are
// unaffected; campaign EMAIL bodies pass `escape: 'html'` (below).
function escapeForJsonString(s) {
  const encoded = JSON.stringify(s);   // '"a\"b"'
  return encoded.slice(1, -1);         //  'a\"b'
}

// `escape: 'html'` — for callers that substitute into an HTML document (the
// campaign email body and its preview). A substituted VALUE is data, never
// markup: a contact name like `<img src=x onerror=…>` (web-form intake,
// imports) must arrive as text. Escapes the five characters that can open a
// tag, an entity or an attribute (single quote included — authored HTML may
// use single-quoted attributes). The authored template around the
// placeholders is untouched. Applied once, to the final value of each
// placeholder, so a nested {{…|default:{{…}}}} is never double-escaped.
function escapeForHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Under `escape: 'json'` the text IS serialized JSON, so a literal |default: is
// read out of it still ENCODED: \" for a quote the author typed, \n for a
// newline. Returned as it stood, it was escaped a second time on the way out
// and reached the recipient as \"friend\" and a literal \n. Decode it to the
// text the author typed — the modifiers after it then see real text, and the
// one escape at the end encodes it once. Trimmed like every default (a plain
// caller's trailing newline is trimmed before it gets here). A default with no
// backslash is returned untouched; one that is not valid JSON string content
// (the text was not serialized JSON after all) is returned as written.
function decodeJsonStringContent(s) {
  if (!s.includes('\\')) return s;
  try {
    const v = JSON.parse(`"${s}"`);
    return typeof v === 'string' ? v.trim() : s;
  } catch {
    return s;
  }
}

async function resolve({ db, text, refs = {}, strict = false, escape = null }) {
  if (escape !== null && escape !== 'json' && escape !== 'html') {
    throw new Error(`resolve: unsupported escape mode ${JSON.stringify(escape)}`);
  }
  if (!text || typeof text !== 'string') {
    return { status: 'success', text: text ?? '', unresolved: [] };
  }

  // ── Step 1: Scan all placeholders to find which tables/columns are needed ──

  const tableColumns = new Map(); // Map<table, Set<column>>
  const scanErrors   = [];

  // hasPseudo: tracks whether any pseudo-table placeholder ({{trigger_data.X}},
  // {{send.X}}, {{firm.X}}) was seen. Those are resolved from refs at resolve
  // time, not via SQL. We still need to know one is present so the "no SQL
  // tables referenced → short-circuit" gate doesn't bypass the resolve pass.
  let hasPseudo = false;
  // {{setting.…}} paths ("KEY" / "KEY.FIELD"), loaded in one read below.
  const settingPaths = new Set();
  // {{firm.X}} field names seen, and whether any {{brand.X}} was: they decide
  // whether the send's brand is looked up at all (header).
  const firmFields = new Set();
  let hasBrandRef = false;
  let hasStaffRef = false;

  // unknownTables: tables referenced in placeholders but not in ALLOWED_TABLES.
  // These are treated as soft unresolved (not hard errors) so the rest can still resolve.
  const unknownTables = new Set();

  const scanContent = (content, depth = 0) => {
    if (depth > 20) return;
    const parts = splitParts(content);
    if (!parts.length) return;

    const entityField = parts[0];
    const dotIdx      = entityField.indexOf('.');
    if (dotIdx === -1) return;

    const tableName  = entityField.slice(0, dotIdx).trim();
    const columnName = entityField.slice(dotIdx + 1).trim();

    // A pseudo-table is resolved from refs.<name> directly, no SQL lookup.
    // Don't add to tableColumns (which drives SELECT), but DO recurse into
    // default: modifiers so that a construct like
    //   {{trigger_data.amount|default:{{contacts.contact_fname}}}}
    // still picks up the real-table ref for the default branch.
    if (PSEUDO_TABLES.includes(tableName)) {
      hasPseudo = true;
      if (tableName === 'setting') settingPaths.add(columnName);
      if (tableName === 'firm') firmFields.add(columnName.split('.')[0]);
      if (tableName === 'brand') hasBrandRef = true;
      if (tableName === 'staff') hasStaffRef = true;
      for (const mod of parts.slice(1)) {
        if (mod.startsWith('default:')) {
          const inner = mod.slice(8).trim();
          if (inner.startsWith('{{') && inner.endsWith('}}')) {
            scanContent(inner.slice(2, -2), depth + 1);
          }
        }
      }
      return;
    }

    if (!ALLOWED_TABLES.includes(tableName)) {
      // Soft: mark as unknown — placeholder will remain unresolved
      unknownTables.add(tableName);
      return;
    }

    const blocked = BLOCKED_COLUMNS[tableName] || [];
    if (blocked.includes(columnName)) {
      // Hard: security violation — caller must know
      scanErrors.push(`Column '${tableName}.${columnName}' is not accessible`);
      return;
    }

    if (!tableColumns.has(tableName)) tableColumns.set(tableName, new Set());
    tableColumns.get(tableName).add(columnName);

    // Recurse into nested defaults
    for (const mod of parts.slice(1)) {
      if (mod.startsWith('default:')) {
        const inner = mod.slice(8).trim();
        if (inner.startsWith('{{') && inner.endsWith('}}')) {
          scanContent(inner.slice(2, -2), depth + 1);
        }
      }
    }
  };

  for (const { match } of findPlaceholders(text)) {
    scanContent(match.slice(2, -2)); // strip {{ }}
  }

  if (scanErrors.length) {
    return { status: 'failed', text, unresolved: [], errors: scanErrors, errorType: 'security' };
  }

  if (tableColumns.size === 0 && !hasPseudo) {
    return { status: 'success', text, unresolved: [] };
  }

  // {{setting.…}}: one read for every key referenced (a DB error propagates,
  // like the row query below). A secret is a security failure — the same
  // posture as a blocked column; any other bad reference stays unresolved.
  let settingMap = null;
  if (settingPaths.size) {
    settingMap = await require('../lib/settingRefs').load(db, settingPaths);
    const { valueFor } = require('../lib/settingRefs');
    const secretErrors = [...new Set([...settingPaths]
      .map((p) => valueFor(settingMap, p)).filter((r) => r.secret).map((r) => r.error))];
    if (secretErrors.length) {
      return { status: 'failed', text, unresolved: [], errors: secretErrors, errorType: 'security' };
    }
  }

  // ── Step 2: Partition referenced tables into resolvable vs. unresolvable ──
  //
  // A referenced table is "resolvable" only if its ref is present AND carries a
  // usable anchor value (the first ref key's value is not null/undefined/'').
  // Empty string and null mean "no such entity for this row" (e.g. an appt with
  // no case → refs.cases absent, or case_id ''). Such tables are NOT an error:
  // we simply drop them from the SQL below and let their placeholders resolve to
  // null in Step 5 (→ a |default: fills them; otherwise they remain unresolved,
  // same soft-fail as a null column).
  //
  // Why this is safe (was previously a hard 'missing_refs' failure): the prior
  // behavior aborted the ENTIRE resolve and returned the text with every
  // {{token}} intact, which then flowed downstream as a literal (e.g. a raw
  // "{{users.default_phone}}" reaching send_sms). Required fields are guarded at
  // the send boundary instead — send_sms/send_email throw on a falsy `to`/`from`
  // — so a genuinely-missing required value still fails loudly, with a clean
  // empty value rather than a raw placeholder. Optional/informational fields
  // (e.g. {{cases.case_number}} in a staff email) just blank out.
  //
  // Note: 0 is treated as a valid anchor (kept), so a legitimate id of 0 still
  // attempts its JOIN rather than being silently dropped.
  const isUsableRef = (t) => {
    const ref = refs[t];
    if (!ref) return false;
    const refCol = Object.keys(ref)[0];
    if (!refCol) return false;            // ref is {} — no anchor column
    const refVal = ref[refCol];
    return refVal !== null && refVal !== undefined && refVal !== '';
  };

  const resolvableTables = [...tableColumns.keys()].filter(isUsableRef);

  // ── Step 3 & 4: Build + execute SQL (skipped entirely when only pseudo-tables are referenced) ──
  //
  // `row` stays null when there are no real-table placeholders; resolveContent's
  // pseudo-table branch doesn't need a row, and the real-table branch guards
  // against null before touching row[aliasKey]. Skipping the query here also
  // avoids a meaningless "no rows" early return in pseudo-table-only cases.

  let row = null;

  if (resolvableTables.length > 0) {
    // First resolvable table → FROM. All others → LEFT JOIN.
    // Tables referenced in the text but without a usable ref are skipped here;
    // their columns resolve to null in Step 5. LEFT JOIN ensures a non-matching
    // secondary anchor nulls only its own columns rather than the whole row.
    // All columns aliased as `table__column` to prevent name collisions.

    const selectParts = [];
    const joinParts   = [];
    const params      = [];
    let   baseTable   = null;
    let   baseRefCol  = null;
    let   baseRefVal  = null;

    for (const tableName of resolvableTables) {
      const ref    = refs[tableName];
      const refCol = Object.keys(ref)[0];
      const refVal = ref[refCol];

      // Safety: identifier validation (prevents SQL injection via table/column names)
      if (!/^\w+$/.test(tableName) || !/^\w+$/.test(refCol)) {
        return { status: 'failed', text, unresolved: [], errors: [`Invalid identifier in refs for '${tableName}'`] };
      }

      const blocked = BLOCKED_COLUMNS[tableName] || [];
      if (blocked.includes(refCol)) {
        return { status: 'failed', text, unresolved: [], errors: [`Ref column '${tableName}.${refCol}' is not accessible`] };
      }

      // Columns to select for this table (ref col + all referenced columns)
      const cols = [...new Set([refCol, ...tableColumns.get(tableName)])];
      for (const col of cols) {
        if (!/^\w+$/.test(col)) continue;
        selectParts.push(`\`${tableName}\`.\`${col}\` AS \`${tableName}__${col}\``);
      }

      if (!baseTable) {
        baseTable  = tableName;
        baseRefCol = refCol;
        baseRefVal = refVal;
      } else {
        // LEFT JOIN — if this anchor doesn't match, columns come back NULL
        // rather than nuking the entire row
        joinParts.push(`LEFT JOIN \`${tableName}\` ON \`${tableName}\`.\`${refCol}\` = ?`);
        params.push(refVal);
      }
    }

    const sql = [
      `SELECT ${selectParts.join(', ')}`,
      `FROM \`${baseTable}\``,
      ...joinParts,
      `WHERE \`${baseTable}\`.\`${baseRefCol}\` = ?`,
      'LIMIT 1'
    ].join(' ');

    params.push(baseRefVal);

    // Note on error handling: we deliberately do NOT catch DB errors here.
    // A DB connection blip / deadlock during placeholder resolution is an
    // infrastructure failure, not a semantic resolver failure. Returning
    // status='failed' would mask it as permanent (e.g. campaignService would
    // record the contact as permanently failed and the job system would not
    // retry). Letting the error propagate lets the caller / job system decide
    // whether to retry. We still log here so the SQL is captured for debugging.
    try {
      const [rows] = await db.query(sql, params);
      row = rows[0] || null;
    } catch (err) {
      console.error('[resolver] Query failed:', err.message, '\nSQL:', sql);
      throw err;
    }

    if (!row) {
      // Every placeholder that depended on a real-table row is now unresolvable.
      // trigger_data placeholders in the same text COULD still resolve, but we
      // preserve the pre-existing "no row → bail" semantics here since mixing
      // partially-resolved real-table placeholders with resolved trigger_data
      // ones would change behavior for existing callers (e.g. campaignService).
      const allUnresolved = findPlaceholders(text).map(p => p.match);
      const status = strict ? 'failed' : 'partial_success';
      return { status, text, unresolved: allUnresolved };
    }
  }

  // ── Step 4b: the send's brand (header) ──
  //
  // Only for a text that holds a firm.* / brand.* placeholder, and never beside
  // a refs.firm snapshot. `brand` stays null for the firm itself, an unknown id,
  // an unbranded appointment and an unbranded case alike. DB errors propagate, like the row query.
  let brand = null;
  let firmSenders = null;
  const snapshot = refs.firm != null;
  if (!snapshot && (firmFields.size || hasBrandRef || hasStaffRef)) {
    const brandService = require('./brandService');
    let brandId = null;
    if (refs.brand_id !== undefined) {
      brandId = refs.brand_id;
    } else if (isUsableRef('appts') && Object.keys(refs.appts)[0] === 'appt_id') {
      const [[appt]] = await db.query('SELECT brand_id FROM appts WHERE appt_id = ? LIMIT 1', [refs.appts.appt_id]);
      brandId = appt ? appt.brand_id : null;
    } else if (isUsableRef('cases') && Object.keys(refs.cases)[0] === 'case_id') {
      // No appointment in the send: the case's own brand (cases.brand_id).
      // An appointment, when there is one, decides alone — its brand is
      // stamped, and an unbranded appointment on a branded case is the firm's.
      const [[kase]] = await db.query('SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1', [refs.cases.case_id]);
      brandId = kase ? kase.brand_id : null;
    }
    if (brandId != null) brand = await brandService.getCached(db, brandId);
    const sms = firmFields.has('sms_from');
    const email = firmFields.has('email_from');
    if (sms || email) firmSenders = await brandService.sendersOf(db, brand, { sms, email });
  }

  // The person the message is from — only for a text that holds a staff.*
  // placeholder (lib/staffRef.js). DB errors propagate, like the row query.
  const staff = hasStaffRef ? await require('../lib/staffRef').resolveFor(db, refs, brand) : null;

  // ── Step 5: Resolve placeholders against row data ──

  const unresolved = new Set();

  // The pseudo-tables' sources. `firm` and `brand` are computed once per
  // resolve, and only when such a placeholder actually reaches here. `brand`
  // is never read from refs.
  let firmComputed;
  let brandComputed;
  const pseudoSource = (name) => {
    if (name === 'brand') {
      if (brandComputed === undefined) brandComputed = require('./brandService').rawBrandValues(brand);
      return brandComputed;
    }
    if (name === 'staff') return staff;
    if (name !== 'firm' || snapshot) return refs[name];
    if (firmComputed === undefined) {
      firmComputed = { ...require('./brandService').mergeTemplateIdentity(brand, firmFields), ...(firmSenders || {}) };
    }
    return firmComputed;
  };

  const resolveContent = (content, depth = 0) => {
    if (depth > 20) return null;

    const parts = splitParts(content);
    if (!parts.length) return null;

    const [entityField, ...modifiers] = parts;
    const dotIdx = entityField.indexOf('.');
    if (dotIdx === -1) return null;

    const tableName  = entityField.slice(0, dotIdx).trim();
    const columnName = entityField.slice(dotIdx + 1).trim();
    const aliasKey   = `${tableName}__${columnName}`;

    // Two value sources:
    //   • a pseudo-table — dot-path walk over its in-memory object (pseudoSource)
    //   • anything else — `table__column` alias on the row returned by the SQL
    // For the real-table branch, `row` can be null only when no real-table
    // placeholders were present in the text (SQL was skipped). In that case we
    // fall through to null here and let modifiers/defaults take over.
    let value;
    if (tableName === 'setting') {
      const r = require('../lib/settingRefs').valueFor(settingMap, columnName);
      value = (!r.error && r.value !== '') ? r.value : null;
    } else if (PSEUDO_TABLES.includes(tableName)) {
      const td = pseudoSource(tableName);
      const v  = td ? getNestedValue(td, columnName) : undefined;
      value = (v !== undefined && v !== null && v !== '') ? v : null;
    } else {
      value = (row && row[aliasKey] !== undefined && row[aliasKey] !== '')
        ? row[aliasKey]
        : null;
    }

    // Apply defaults (in order, stop at first non-null result)
    for (const mod of modifiers) {
      if (value !== null) break;
      if (!mod.startsWith('default:')) continue;

      const defaultContent = mod.slice(8).trim();
      if (defaultContent.startsWith('{{') && defaultContent.endsWith('}}')) {
        value = resolveContent(defaultContent.slice(2, -2), depth + 1);
      } else {
        value = escape === 'json' ? decodeJsonStringContent(defaultContent) : defaultContent;
      }
    }

    if (value === null) return null;

    // Apply remaining modifiers
    for (const mod of modifiers) {
      if (mod.startsWith('default:')) continue;

      if (mod.startsWith('date:') || mod.startsWith('time:') || mod.startsWith('datetime:')) {
        const fmt       = mod.slice(mod.indexOf(':') + 1);
        const formatted = formatDate(value, fmt);
        if (formatted !== null) value = formatted;
      } else if (mod === 'phone') {
        value = formatPhone(value);
      } else if (mod === 'email_mask') {
        value = maskEmail(String(value));
      } else if (mod === 'ssn_mask') {
        value = ssnMask(value);
      } else if (mod === 'ssn_last4') {
        value = ssnLast4(value);
      } else if (['upper','uppercase','lower','lowercase','cap','capitalize'].includes(mod)) {
        value = applyTextTransform(String(value), mod);
      }
    }

    return value !== null ? String(value) : null;
  };

  // One pass — our scanner handles nesting so no loop needed
  const output = replacePlaceholders(text, match => {
    const inner    = match.slice(2, -2);
    const resolved = resolveContent(inner);
    if (resolved === null) {
      unresolved.add(match);
      return null;   // replacePlaceholders keeps the literal {{...}}
    }
    if (escape === 'json') return escapeForJsonString(resolved);
    if (escape === 'html') return escapeForHtml(resolved);
    return resolved;
  });

  const status = unresolved.size === 0
    ? 'success'
    : strict ? 'failed' : 'partial_success';

  return {
    status,
    text:       output,
    unresolved: [...unresolved]
  };
}

module.exports = { resolve, scanExpressionRefs, ALLOWED_TABLES, BLOCKED_COLUMNS, PSEUDO_TABLES,
  // the |date: token formatter — shared with esignPrefillLists so a generated
  // date list speaks the same format language as every {{…|date:…}} modifier
  formatDate };