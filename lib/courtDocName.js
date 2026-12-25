// lib/courtDocName.js
//
/**
 * Court document identity and file names — pure, no I/O (court-docs arc).
 *
 * Two sources deliver the same court document: the notice of electronic filing
 * (NEF) the court emails, and a PDF somebody downloaded into the firm's
 * to-sort folder. Both have to arrive at ONE identity (`docketKey`) and ONE
 * file name, or the same entry is filed and calendared twice.
 *
 *   NEF body  ── parseNef ─────────┐
 *                                  ├─► docketKey ─► ecfFileName
 *   PDF text  ── currentEcfStamp ──┘
 *
 * The names follow the firm's filing convention, read off ~26,000 files in the
 * case folders' Docket subfolders (Dec 2026):
 *
 *   federal ECF     99-47542 - 054 - Notice of Hearing - Dec 17 26.pdf
 *   attachment      99-47542 - 053-1 - Notice of Reinstatement of Case.pdf
 *   proof of claim  99-50947 - Cl007-2 - Proof of Claim - Verizon.pdf
 *   state court     99-00697-LT - 261124 - Order Granting Motion for SD.pdf
 *
 * Federal names carry the BARE case number (no judge initials) and the docket
 * number padded to three digits; a state court has no docket numbers, so its
 * name carries the full case number and the filed date as YYMMDD.
 *
 * Only the bankruptcy court's two stamps are parsed here — the docket stamp
 * and the claims-register stamp, the formats verified against real downloads.
 * A district-court stamp is a different line and is not guessed at: a PDF with
 * no stamp this module knows returns null, and the caller sends it to a person.
 *
 * A proof of claim is not a docket entry: it carries the claims register's own
 * stamp and its own identity (`claimKey`, "99-50408#Cl26"), which can never
 * equal a docket key ("99-50408#26").
 *
 * A state court prints one case several ways ("2099-012345-CH", "99-012345-CH",
 * "99-12345-CH"); `normalizeStateCaseNumber` and `unifyStateCaseNumbers` give
 * one spelling.
 */

'use strict';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "99-04092-abc" → "99-04092"; "99-4162-abc" → "99-04162"; anything else → null. */
function bareCaseNumber(s) {
  if (typeof s !== 'string') return null;                       // an array stringifies to its one element
  const m = /^\s*(\d{2})-(\d{4,5})(?:-[A-Za-z]{2,4})?\s*$/.exec(String(s == null ? '' : s));
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(5, '0')}`;
}

/** "12/21/26" or "12/21/2026" → "2026-12-21"; not a real date → null. */
function isoFromUsDate(s) {
  const m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\s*$/.exec(String(s == null ? '' : s));
  if (!m) return null;
  const mo = Number(m[1]), d = Number(m[2]);
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function isoParts(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso == null ? '' : iso));
  if (!m || isoFromUsDate(`${m[2]}/${m[3]}/${m[1]}`) !== m[0]) return null;
  return { y: m[1], mo: m[2], d: m[3] };
}

/** "2026-12-17" → "Dec 17 26" (a hearing date at the end of a name). */
function shortDate(iso) {
  const p = isoParts(iso);
  return p ? `${MONTHS[Number(p.mo) - 1]} ${p.d} ${p.y.slice(2)}` : null;
}

/** "2026-11-24" → "261124" (a state-court filed date in a name). */
function yymmdd(iso) {
  const p = isoParts(iso);
  return p ? `${p.y.slice(2)}${p.mo}${p.d}` : null;
}

// One footer stamp, as CM/ECF prints it on every page of a bankruptcy filing:
//   99-04092-abc    Doc 54    Filed 12/21/26    Entered 12/21/26 11:26:57    Page 1 of 1
// Every repeat is bounded and every separator mandatory (linear on any input).
const STAMP_SRC =
  '(\\d{2}-\\d{4,5}(?:-[A-Za-z]{2,4})?)[ \\t]{1,12}Doc[ \\t]{1,4}(\\d{1,5})(?:-(\\d{1,4}))?' +
  '[ \\t]{1,12}Filed[ \\t]{1,4}(\\d{1,2}\\/\\d{1,2}\\/\\d{2,4})' +
  '[ \\t]{1,12}Entered[ \\t]{1,4}(\\d{1,2}\\/\\d{1,2}\\/\\d{2,4})[ \\t]{1,4}(\\d{1,2}:\\d{2}:\\d{2})' +
  '[ \\t]{1,12}Page[ \\t]{1,4}(\\d{1,5})[ \\t]{1,4}of[ \\t]{1,4}(\\d{1,5})';

/**
 * Every footer stamp in a PDF's extracted text, in order. Text whose stamps
 * may run together goes through splitRunTogetherStamps first (currentEcfStamp
 * does).
 */
function parseEcfStamps(text) {
  const src = String(text == null ? '' : text);
  const re = new RegExp(STAMP_SRC, 'g');
  const out = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    out.push({
      caseNumberFull: m[1],
      caseNumber: bareCaseNumber(m[1]),
      docNo: Number(m[2]),
      attNo: m[3] == null ? null : Number(m[3]),
      filed: isoFromUsDate(m[4]),
      entered: isoFromUsDate(m[5]),
      page: Number(m[7]),
      pages: Number(m[8]),
      index: m.index,
      end: m.index + m[0].length,
    });
  }
  return out;
}

// The run-together case: "Page 1 of 6" + "99-04172-abc Doc…" extracts as
// "Page 1 of 699-04172-abc Doc…", and the greedy stamp above reads pages=625
// and then cannot see the second stamp at all (its case number lost "25").
// Splitting first restores both. A page total is 1–4 digits here.
const RUN_TOGETHER = /(Page[ \t]{1,4}\d{1,5}[ \t]{1,4}of[ \t]{1,4}\d{1,4}?)(\d{2}-\d{4,5}(?:-[A-Za-z]{2,4})?[ \t]{1,12}Doc[ \t]{1,4}\d)/g;

// The first page of a district-court (civil) stamp, as CM/ECF prints it:
//   Case 2:99-cv-13930-AB-CD ECF No. 33-2, PageID.412 Filed 12/08/26 Page 1 of 9
// Not parsed into an identity (no real sample to name files from yet) — only
// recognised, with its page total. Bounded repeats, mandatory separators.
const DISTRICT_PAGE1 = /ECF No\.[ \t]{1,4}\d{1,5}(?:-\d{1,4})?,[ \t]{1,4}PageID\.\d{1,7}[ \t]{1,8}Filed[ \t]{1,4}\d{1,2}\/\d{1,2}\/\d{2,4}[ \t]{1,8}Page[ \t]{1,4}1[ \t]{1,4}of[ \t]{1,4}(\d{1,5})(?!\d)/g;

/** Extracted text with run-together stamps split onto their own tokens. */
function splitRunTogetherStamps(text) {
  return String(text == null ? '' : text).replace(RUN_TOGETHER, '$1 $2');
}

/**
 * The stamp that identifies THIS file.
 *
 * A document filed again as part of a later entry (an exhibit, a designation
 * of record) keeps its old stamps and gains the new one, and extracted text
 * does not keep them in a dependable order: the new stamp was read FIRST on
 * the first page of a 120-page attachment made of seven older entries, each
 * old page still carrying its own stamp (found on the real to-sort folder,
 * 2026-12-24). What tells them apart is the court's own page count: the
 * current stamp says "Page 1 of N" where N is the number of pages in THIS
 * file. So with `totalPages`:
 *   - the page-1 stamps whose N equals it are the candidates; the one entered
 *     (then filed) latest wins — a second re-filing of the same pages;
 *   - the older stamps inside are history, not a merge: `mixed` is false;
 *   - two candidates the dates cannot order → `mixed` (a person's call).
 * Without `totalPages`, or when no page-1 stamp counts that many pages (a
 * file someone merged or cut), the older rule stands: the last stamp of the
 * first page's leading run, `mixed` when a later page names another entry.
 *
 * @returns {null | { caseNumberFull, caseNumber, docNo, attNo, filed, entered,
 *   pages, mixed }} `mixed` is true when a later page names a different entry
 *   than the first page does — several documents merged into one PDF, which a
 *   person has to split or name.
 */
function currentEcfStamp(text, { totalPages } = {}) {
  const src = splitRunTogetherStamps(text);
  const all = parseEcfStamps(src);
  if (!all.length) return null;
  const key = (s) => `${s.caseNumberFull}#${s.docNo}#${s.attNo == null ? '' : s.attNo}`;
  const shape = (cur, mixed) => ({
    caseNumberFull: cur.caseNumberFull,
    caseNumber: cur.caseNumber,
    docNo: cur.docNo,
    attNo: cur.attNo,
    filed: cur.filed,
    entered: cur.entered,
    pages: cur.pages,
    mixed,
  });

  const n = Number(totalPages);
  if (Number.isInteger(n) && n > 0) {
    const whole = new Map();   // key → its page-1 stamp that counts n pages
    for (const s of all) if (s.page === 1 && s.pages === n && !whole.has(key(s))) whole.set(key(s), s);
    if (whole.size) {
      const when = (s) => `${s.entered || ''}|${s.filed || ''}`;
      const ranked = [...whole.values()].sort((a, b) => (when(a) < when(b) ? 1 : when(a) > when(b) ? -1 : 0));
      const win = ranked[0];
      const tied = ranked.length > 1 && when(win) === when(ranked[1]);
      // Two things the count alone cannot see, both a person's call:
      //  - ANOTHER entry stamped later than the winner somewhere in the file: a
      //    hand-merged PDF in which an old stamp happens to count the merged pages;
      //  - a district-court copy of a bankruptcy document: the district stamp
      //    ("ECF No. 33-2, PageID.412") is not one this module reads, so the old
      //    bankruptcy stamp underneath would win by default.
      const later = all.some((s) => key(s) !== key(win) && (s.entered || '') > (win.entered || ''));
      // (only a district stamp that counts THIS file's pages: "PageID." alone
      // also sits inside older documents that are part of a bankruptcy filing)
      let district = false;
      for (const m of src.matchAll(DISTRICT_PAGE1)) if (Number(m[1]) === n) { district = true; break; }
      return shape(win, tied || later || district);
    }
  }

  // the first page's stamps: the leading run separated by nothing but spaces
  const first = [all[0]];
  for (let i = 1; i < all.length; i++) {
    const gap = src.slice(all[i - 1].end, all[i].index);
    if (all[i].page !== all[0].page || !/^[ \t]{0,8}$/.test(gap)) break;
    first.push(all[i]);
  }
  const cur = first[first.length - 1];
  const known = new Set(first.map(key));
  return shape(cur, all.some((s) => !known.has(key(s))));
}

// ─────────────────────────────────────────────────────────────
// Proofs of claim: the claims register's stamp
// ─────────────────────────────────────────────────────────────

// One footer stamp, as CM/ECF prints it on every page of a proof of claim:
//   Case 99-50408-abc Claim 26 Filed 12/22/26 Page 1 of 3
//   Case 99-50408-abc Claim 26 Part 2 Filed 12/22/26 Page 1 of 2     (an attachment)
// Every repeat is bounded and every separator mandatory (linear on any input).
const CLAIM_SRC =
  'Case[ \\t]{1,4}(\\d{2}-\\d{4,5}(?:-[A-Za-z]{2,4})?)[ \\t]{1,12}Claim[ \\t]{1,4}(\\d{1,5})' +
  '(?:[ \\t]{1,12}Part[ \\t]{1,4}(\\d{1,4}))?' +
  '[ \\t]{1,12}Filed[ \\t]{1,4}(\\d{1,2}\\/\\d{1,2}\\/\\d{2,4})' +
  '[ \\t]{1,12}Page[ \\t]{1,4}(\\d{1,5})[ \\t]{1,4}of[ \\t]{1,4}(\\d{1,5})';

/** Every claims-register stamp in a PDF's extracted text, in order. */
function parseClaimStamps(text) {
  const src = String(text == null ? '' : text);
  const re = new RegExp(CLAIM_SRC, 'g');
  const out = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    out.push({
      caseNumberFull: m[1],
      caseNumber: bareCaseNumber(m[1]),
      claimNo: Number(m[2]),
      part: m[3] == null ? null : Number(m[3]),
      filed: isoFromUsDate(m[4]),
      page: Number(m[5]),
      pages: Number(m[6]),
      index: m.index,
      end: m.index + m[0].length,
    });
  }
  return out;
}

/**
 * The claims-register stamp that identifies THIS file — currentEcfStamp's
 * rule, on the claim's identity (case, claim number, part):
 *   - with `totalPages`, the page-1 stamps whose "Page 1 of N" equals it are
 *     the candidates and the one filed latest wins (`whole` is true); two the
 *     dates cannot order, or another claim identity filed later than the
 *     winner, or a district-court stamp that counts this file's pages (a
 *     district copy of the claim), is `mixed`;
 *   - otherwise the first stamp, `whole` false, `mixed` when any stamp names
 *     another identity. A stamp that is not `whole` does not say the FILE is
 *     that claim — a claim attached to something else as an exhibit reads the
 *     same — so a caller files on a claim stamp only when `whole` is true.
 *
 * @returns {null | { caseNumberFull, caseNumber, claimNo, part, filed, pages,
 *   whole, mixed }} `part` is null for the claim itself; the court's own Part
 *   number for an attachment.
 */
function currentClaimStamp(text, { totalPages } = {}) {
  const all = parseClaimStamps(text);
  if (!all.length) return null;
  const key = (s) => `${s.caseNumberFull}#${s.claimNo}#${s.part == null ? '' : s.part}`;
  const shape = (cur, whole, mixed) => ({
    caseNumberFull: cur.caseNumberFull,
    caseNumber: cur.caseNumber,
    claimNo: cur.claimNo,
    part: cur.part,
    filed: cur.filed,
    pages: cur.pages,
    whole,
    mixed,
  });

  const n = Number(totalPages);
  if (Number.isInteger(n) && n > 0) {
    const whole = new Map();
    for (const s of all) if (s.page === 1 && s.pages === n && !whole.has(key(s))) whole.set(key(s), s);
    if (whole.size) {
      const when = (s) => s.filed || '';
      const ranked = [...whole.values()].sort((a, b) => (when(a) < when(b) ? 1 : when(a) > when(b) ? -1 : 0));
      const win = ranked[0];
      const tied = ranked.length > 1 && when(win) === when(ranked[1]);
      const later = all.some((s) => key(s) !== key(win) && when(s) > when(win));
      let district = false;
      for (const m of String(text == null ? '' : text).matchAll(DISTRICT_PAGE1)) if (Number(m[1]) === n) { district = true; break; }
      return shape(win, true, tied || later || district);
    }
  }
  const cur = all[0];
  return shape(cur, false, all.some((s) => key(s) !== key(cur)));
}

/**
 * Which of the court's two stamps names THIS file.
 *
 * A filing may carry both: an objection that attaches the proof of claim it
 * objects to (docket stamp current, claim stamp history), or a claim whose
 * attachment is an order from the docket (the reverse). The stamp that counts
 * the file's own pages wins; when both do, the one filed later; filed the same
 * day, nobody can tell — `both`, a person's call. With no claim stamp that
 * counts the file's pages, a docket stamp is read exactly as currentEcfStamp
 * reads it alone.
 *
 * @returns {{ kind: 'ecf'|'claim'|'both'|null, ecf: object|null, claim: object|null }}
 */
function pickStamp(text, { totalPages } = {}) {
  const ecf = currentEcfStamp(text, { totalPages });
  const claim = currentClaimStamp(text, { totalPages });
  if (!ecf) return { kind: claim ? 'claim' : null, ecf: null, claim };
  if (!claim || !claim.whole) return { kind: 'ecf', ecf, claim };
  const n = Number(totalPages);
  const ecfWhole = parseEcfStamps(splitRunTogetherStamps(text))
    .some((s) => s.page === 1 && s.pages === n && s.docNo === ecf.docNo && s.attNo === ecf.attNo && s.caseNumberFull === ecf.caseNumberFull);
  if (!ecfWhole) return { kind: 'claim', ecf, claim };
  const e = ecf.filed || '';
  const c = claim.filed || '';
  return { kind: c > e ? 'claim' : c < e ? 'ecf' : 'both', ecf, claim };
}

/**
 * The identity of one proof of claim document: "99-50408#Cl26", an attachment
 * "99-50408#Cl26-2". The "Cl" keeps it apart from every docket key. Null when
 * it cannot be formed.
 */
function claimKey({ caseNumber, claimNo, part } = {}) {
  const bare = bareCaseNumber(caseNumber);
  const n = Number(claimNo);
  if (!bare || !Number.isInteger(n) || n < 1) return null;
  const p = part == null || part === '' ? null : Number(part);
  if (p != null && (!Number.isInteger(p) || p < 1)) return null;
  return `${bare}#Cl${n}${p == null ? '' : `-${p}`}`;
}

// ─────────────────────────────────────────────────────────────
// State courts: one spelling per case
// ─────────────────────────────────────────────────────────────

/** "2099-012345-CH" → { yy:'23', seq:'012345', suffix:'CH' }; a suffix of 1–4 letters is read (an OCR slip), not vouched for. */
function stateCaseParts(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^\s{0,4}((?:19|20)\d{2}|\d{2})-(\d{1,7})-([A-Za-z]{1,4})\s{0,4}$/.exec(raw);
  if (!m || Number(m[2]) === 0) return null;
  return { yy: m[1].slice(-2), seq: m[2], suffix: m[3].toUpperCase() };
}

/**
 * A state trial-court case number in one form: two-digit year, the sequence as
 * printed (leading zeros kept), the two-letter case type upper-cased.
 * "2099-012345-ch" → "99-012345-CH". A shape this does not know → null.
 */
/**
 * A file name that already follows the state convention ("99-00697-LT - 261124
 * - Order Granting Motion.pdf"): { caseNumber, date (ISO), description }, else
 * null. The case number must be one normalizeStateCaseNumber leaves as it is
 * and the six digits a real date. Bounded, anchored pattern (linear).
 */
const STATE_NAME_RE = /^(\d{2}-\d{1,7}-[A-Z]{2}) - (\d{2})(\d{2})(\d{2}) - (\S[^\n]{0,180})\.pdf$/i;
function parseStateFileName(name) {
  const m = STATE_NAME_RE.exec(String(name == null ? '' : name));
  if (!m) return null;
  if (normalizeStateCaseNumber(m[1]) !== m[1]) return null;
  const date = `20${m[2]}-${m[3]}-${m[4]}`;
  if (yymmdd(date) !== `${m[2]}${m[3]}${m[4]}`) return null;
  const description = m[5].trim();
  if (!/[A-Za-z]{2}/.test(description)) return null;
  return { caseNumber: m[1], date, description };
}

function normalizeStateCaseNumber(raw) {
  const p = stateCaseParts(raw);
  if (!p || p.suffix.length !== 2) return null;
  return `${p.yy}-${p.seq}-${p.suffix}`;
}

/**
 * One spelling per case for the numbers read in one batch. Two numbers are the
 * same case when the year, the sequence AS A NUMBER and the two-letter suffix
 * agree — a plainly printed suffix is never changed: "99-1234-GC" beside
 * another court's "99-001234-CZ" is another case. The case takes its most
 * common sequence spelling (a tie: the longer, i.e. the zeros kept, then the
 * first seen). A number whose own suffix is NOT two letters (an OCR slip,
 * "-CII") joins the case of the same year and sequence whose suffix is the
 * most common (a tie: the first seen); with no such case, or a shape that is
 * not known, it maps to null.
 *
 * @param {string[]} raws
 * @returns {Map<string, string|null>} every distinct input → its spelling
 */
function unifyStateCaseNumbers(raws) {
  const groups = new Map();
  const seen = [];
  for (const raw of Array.isArray(raws) ? raws : []) {
    if (typeof raw !== 'string') continue;
    seen.push(raw);
    const p = stateCaseParts(raw);
    if (!p) continue;
    if (p.suffix.length !== 2) continue;                       // a slip votes for nothing
    const gk = `${p.yy}|${Number(p.seq)}`;
    if (!groups.has(gk)) groups.set(gk, { yy: p.yy, suffixes: new Map(), seqs: new Map() });
    const g = groups.get(gk);
    g.suffixes.set(p.suffix, (g.suffixes.get(p.suffix) || 0) + 1);
    if (!g.seqs.has(p.suffix)) g.seqs.set(p.suffix, new Map());   // sequence spellings, per suffix
    const spellings = g.seqs.get(p.suffix);
    spellings.set(p.seq, (spellings.get(p.seq) || 0) + 1);
  }
  // Map iteration is insertion order, so a strict ">" keeps the first seen on a tie
  const top = (counts, better) => {
    let best = null;
    for (const [v, c] of counts) if (best == null || c > best[1] || (c === best[1] && better && better(v, best[0]))) best = [v, c];
    return best ? best[0] : null;
  };
  const out = new Map();
  for (const raw of seen) {
    if (out.has(raw)) continue;
    const p = stateCaseParts(raw);
    const g = p && groups.get(`${p.yy}|${Number(p.seq)}`);
    // its own suffix when that is two letters; only a slip takes the case's commonest
    const suffix = !g ? null : p.suffix.length === 2 ? p.suffix : top(g.suffixes);
    out.set(raw, suffix ? `${g.yy}-${top(g.seqs.get(suffix), (a, b) => a.length > b.length)}-${suffix}` : null);
  }
  return out;
}

/** A Court of Appeals docket number is bare digits ("365432"): returned trimmed, anything else → null. */
function appealsCaseNumber(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^\s{0,4}(\d{5,7})\s{0,4}$/.exec(raw);
  return m ? m[1] : null;
}

/**
 * The identity of one docket document, the same string whichever source it
 * came from: "99-04092#54", "99-04172#131-1". Null when it cannot be formed.
 */
function docketKey({ caseNumber, docNo, attNo } = {}) {
  const bare = bareCaseNumber(caseNumber);
  const n = Number(docNo);
  if (!bare || !Number.isInteger(n) || n < 1) return null;
  const a = attNo == null || attNo === '' ? null : Number(attNo);
  if (a != null && (!Number.isInteger(a) || a < 0)) return null;
  return `${bare}#${n}${a == null ? '' : `-${a}`}`;
}

/**
 * What a notice of electronic filing says about its document.
 * Bankruptcy-court case numbers only (see the header); a district notice or a
 * receipt gives no case number, an entry with no document no docNo. The mail
 * arrives in two renderings — plain labels with the link beside the value, and
 * starred labels ("*Case Number:* …") with the link on the next line.
 */
function parseNef(body) {
  const src = String(body == null ? '' : body);
  const out = { caseNumberFull: null, caseNumber: null, docNo: null, docUrl: null, docketText: null, filed: null };

  const c = /Case Number:\*?[ \t]{0,4}(\d{2}-\d{4,5}(?:-[A-Za-z]{2,4})?)(?![\w-])/.exec(src);
  if (c) { out.caseNumberFull = c[1]; out.caseNumber = bareCaseNumber(c[1]); }

  const d = /Document Number:\*?\s{0,12}(\d{1,5})(?:\s{0,6}<(https:\/\/[^\s<>]{1,400})>)?/.exec(src);
  if (d) {
    out.docNo = Number(d[1]);
    if (d[2] && /^https:\/\/ecf\.[a-z0-9.]{1,40}\.uscourts\.gov\/doc1\//.test(d[2])) out.docUrl = d[2];
  }

  const f = /filed on[ \t]{1,4}(\d{1,2}\/\d{1,2}\/\d{4})/.exec(src);
  if (f) out.filed = isoFromUsDate(f[1]);

  const t = src.indexOf('Docket Text:');
  if (t !== -1) {
    const rest = src.slice(t + 'Docket Text:'.length, t + 'Docket Text:'.length + 6000).replace(/^\*/, '');
    // the docket text ends where the file list or the recipient lists begin
    const stop = rest.search(/\n[^\n]{0,80}(?:Notice (?:has been|will be|will not be) (?:electronically )?mailed|The following document\(s\) are associated)/);
    const txt = (stop === -1 ? rest : rest.slice(0, stop)).replace(/\s+/g, ' ').trim();
    out.docketText = txt || null;
  }
  return out;
}

/**
 * The first `max` UTF-16 units of a string, never ending on half of a
 * surrogate pair (an emoji or a rare CJK character cut in two is a lone
 * surrogate, which no file system or database stores as written).
 */
function cutText(s, max) {
  const v = String(s == null ? '' : s);
  if (v.length <= max) return v;
  const last = v.charCodeAt(max - 1);
  return v.slice(0, last >= 0xD800 && last <= 0xDBFF ? max - 1 : max);
}

// Characters that show nothing and can reorder or hide what a name displays:
// zero-width and direction marks (U+200B–200F), the bidi embeddings and
// overrides (U+202A–202E), the isolates (U+2066–2069) and the BOM (U+FEFF).
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/** No invisible or path/reserved characters, one-spaced, trimmed. */
function scrub(s) {
  return String(s == null ? '' : s)
    .replace(INVISIBLE, '')
    .replace(/[\/\\:*?"<>|\u0000-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Text safe to put in a file name: no path, reserved or invisible characters, one-spaced, ≤ 120. */
function cleanName(s) {
  return cutText(scrub(s), 120).replace(/[ .]+$/, '');
}

// The clerk's initials the court's docket text ends with: " (qrs)",
// " . (ADI xyz)" — an optional 2–4 CAPITALS and a space, then 2–4 lower-case
// letters, in parentheses at the very end. "(Fee)", "(USA)", "(Chapter 13)"
// and "(RE: related document(s) 12)" are not that shape and stay.
const CLERK_TAIL = /[ .]{0,4}\((?:[A-Z]{2,4} )?[a-z]{2,4}\)$/;

/** A document TITLE safe to put in a file name: cleanName, less a trailing clerk-initials tail. */
function cleanTitle(s) {
  return cleanName(scrub(s).replace(CLERK_TAIL, ''));
}

function pad3(n) { return String(n).padStart(3, '0'); }

/** "99-47542 - 054 - Notice of Hearing - Dec 17 26.pdf"; null when a part is missing. */
function ecfFileName({ caseNumber, docNo, attNo, title, hearingDate } = {}) {
  if (!docketKey({ caseNumber, docNo, attNo })) return null;
  const t = cleanTitle(title);
  if (!t) return null;
  const num = `${pad3(Number(docNo))}${attNo == null || attNo === '' ? '' : `-${Number(attNo)}`}`;
  const h = hearingDate == null ? null : shortDate(hearingDate);
  if (hearingDate != null && !h) return null;
  return `${bareCaseNumber(caseNumber)} - ${num} - ${t}${h ? ` - ${h}` : ''}.pdf`;
}

/** "99-50947 - Cl007-2 - Proof of Claim - Verizon.pdf" */
function claimFileName({ caseNumber, claimNo, part, creditor } = {}) {
  const bare = bareCaseNumber(caseNumber);
  const n = Number(claimNo);
  const c = cleanName(creditor);                               // a name: "Example Bank (USA)" keeps its tail
  if (!bare || !Number.isInteger(n) || n < 1 || !c) return null;
  const p = part == null || part === '' ? null : Number(part);
  if (p != null && (!Number.isInteger(p) || p < 1)) return null;
  return `${bare} - Cl${pad3(n)}${p == null ? '' : `-${p}`} - Proof of Claim - ${c}.pdf`;
}

/** "99-00697-LT - 261124 - Order Granting Motion for SD.pdf" — the case number as the court writes it. */
function stateFileName({ caseNumberFull, filed, title } = {}) {
  const cn = cleanName(caseNumberFull);
  const d = yymmdd(filed);
  const t = cleanTitle(title);
  if (!cn || !d || !t) return null;
  return `${cn} - ${d} - ${t}.pdf`;
}

/**
 * The case folder's Docket subfolder among its children's names: the one
 * naming this case number wins; a lone "Docket…" folder that names no case
 * number at all is taken; anything else (two folders for this number, or only
 * folders naming other cases — a main case beside its adversary) is no answer:
 * null, never a guess.
 */
function pickDocketFolder(names, caseNumber) {
  const bare = bareCaseNumber(caseNumber);
  const dockets = (Array.isArray(names) ? names : []).filter((n) => /^\s{0,4}Docket\b/i.test(String(n)));
  if (!dockets.length) return null;
  if (bare) {
    const short = bare.replace(/-0(\d{4})$/, '-$1');            // "99-04162" is also written "99-4162"
    const re = new RegExp(`(^|[^\\d])(${bare}|${short})([^\\d]|$)`);   // bare / short: digits and one hyphen
    const hit = dockets.filter((n) => re.test(n));
    if (hit.length === 1) return hit[0];
    if (hit.length > 1) return null;
  }
  // a lone folder that names some OTHER case number belongs to that case
  return dockets.length === 1 && !/\d-\d{4}/.test(dockets[0]) ? dockets[0] : null;
}

module.exports = {
  bareCaseNumber, isoFromUsDate, shortDate, yymmdd,
  parseEcfStamps, splitRunTogetherStamps, currentEcfStamp,
  parseClaimStamps, currentClaimStamp, pickStamp, claimKey,
  stateCaseParts, normalizeStateCaseNumber, parseStateFileName, unifyStateCaseNumbers, appealsCaseNumber,
  docketKey, parseNef,
  cutText, cleanName, cleanTitle, ecfFileName, claimFileName, stateFileName,
  pickDocketFolder,
};
