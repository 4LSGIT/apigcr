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
 * Only the bankruptcy-court stamp is parsed here — the one format verified
 * against real downloads. A district-court stamp is a different line and is
 * not guessed at: a PDF with no stamp this module knows returns null, and the
 * caller sends it to a person.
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

/** A title safe to put in a file name: no path or reserved characters, one-spaced, ≤ 120. */
function cleanTitle(s) {
  let v = String(s == null ? '' : s)
    .replace(/[\/\\:*?"<>|\u0000-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  v = v.slice(0, 120).replace(/[ .]+$/, '');
  return v;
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
  const c = cleanTitle(creditor);
  if (!bare || !Number.isInteger(n) || n < 1 || !c) return null;
  const p = part == null || part === '' ? null : Number(part);
  if (p != null && (!Number.isInteger(p) || p < 1)) return null;
  return `${bare} - Cl${pad3(n)}${p == null ? '' : `-${p}`} - Proof of Claim - ${c}.pdf`;
}

/** "99-00697-LT - 261124 - Order Granting Motion for SD.pdf" — the case number as the court writes it. */
function stateFileName({ caseNumberFull, filed, title } = {}) {
  const cn = cleanTitle(caseNumberFull);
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
  docketKey, parseNef,
  cleanTitle, ecfFileName, claimFileName, stateFileName,
  pickDocketFolder,
};
