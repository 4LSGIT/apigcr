// tests/courtDocName.test.js
//
// lib/courtDocName — the identity and file name of a court document.
//
// The stamp and notice shapes below were read off real CM/ECF downloads and
// notices (Eastern District of Michigan bankruptcy court, Dec 2026) and then
// rewritten: every case number, party, URL and free-look token here is made
// up. Nothing in this file is production data.

'use strict';

const n = require('../lib/courtDocName');

const stamp = (cn, doc, page, pages, filed = '12/21/26') =>
  `${cn}    Doc ${doc}    Filed ${filed}    Entered ${filed} 11:26:57    Page ${page} of ${pages}`;

describe('bareCaseNumber', () => {
  test('drops the judge initials and pads an adversary number to five digits', () => {
    expect(n.bareCaseNumber('99-40786-abc')).toBe('99-40786');
    expect(n.bareCaseNumber('99-40786')).toBe('99-40786');
    expect(n.bareCaseNumber('99-4162-abc')).toBe('99-04162');
  });
  test('refuses what is not a bankruptcy case number', () => {
    for (const v of ['2:99-cv-13930-AB-CD', '99-00697-LT-extra', '99-123', '', null, undefined, ['99-40786']]) {
      expect(n.bareCaseNumber(v)).toBeNull();
    }
  });
});

describe('dates', () => {
  test('US date → ISO, two- and four-digit years', () => {
    expect(n.isoFromUsDate('12/21/26')).toBe('2026-12-21');
    expect(n.isoFromUsDate('1/8/2027')).toBe('2027-01-08');
  });
  test('an impossible date is null, not rolled over', () => {
    expect(n.isoFromUsDate('2/30/26')).toBeNull();
    expect(n.isoFromUsDate('13/01/26')).toBeNull();
    expect(n.shortDate('2026-02-30')).toBeNull();
    expect(n.yymmdd('2026-13-01')).toBeNull();
  });
  test('the two name formats', () => {
    expect(n.shortDate('2027-01-08')).toBe('Jan 08 27');
    expect(n.shortDate('2026-12-17')).toBe('Dec 17 26');
    expect(n.yymmdd('2026-11-24')).toBe('261124');
  });
});

describe('currentEcfStamp', () => {
  test('a one-page notice', () => {
    const text = `NOTICE OF HEARING\n\nDated: 12/21/26\n\n${stamp('99-04092-abc', 54, 1, 1)}\n\n`;
    expect(n.currentEcfStamp(text)).toEqual({
      caseNumberFull: '99-04092-abc', caseNumber: '99-04092', docNo: 54, attNo: null,
      filed: '2026-12-21', entered: '2026-12-21', pages: 1, mixed: false,
    });
  });

  test('every page of one document is not "mixed"', () => {
    const text = `page one\n${stamp('99-47511-abc', 55, 1, 2)}\n\npage two\n${stamp('99-47511-abc', 55, 2, 2)}\n`;
    const s = n.currentEcfStamp(text);
    expect(s).toMatchObject({ caseNumber: '99-47511', docNo: 55, attNo: null, pages: 2, mixed: false });
  });

  test('a re-filed document: the LAST stamp on the first page is this file, though the two run together', () => {
    // exactly as the text extracts: the old stamp's page total and the new
    // stamp's case number share no separator ("Page 1 of 6" + "99-04172-abc")
    const line = (p) => `${stamp('99-04172-abc', 128, p, 6, '12/03/26')}${stamp('99-04172-abc', '131-1', p, 6, '12/18/26')}`;
    const text = [1, 2, 3, 4, 5, 6].map((p) => `body of page ${p}\n\n${line(p)}\n\n`).join('');
    expect(text).toContain('Page 1 of 699-04172-abc');
    const s = n.currentEcfStamp(text);
    expect(s).toMatchObject({ caseNumber: '99-04172', docNo: 131, attNo: 1, filed: '2026-12-18', pages: 6, mixed: false });
  });

  test('run-together stamps are split whatever the page total is', () => {
    for (const pages of [1, 6, 12, 125]) {
      const text = `${stamp('99-04172-abc', 128, 1, pages)}${stamp('99-04172-abc', 131, 1, pages)}`;
      const all = n.parseEcfStamps(n.splitRunTogetherStamps(text));
      expect(all.map((s) => [s.docNo, s.pages])).toEqual([[128, pages], [131, pages]]);
    }
  });

  test('several documents merged into one PDF are flagged', () => {
    const text = `a\n${stamp('99-47511-abc', 55, 1, 1)}\n\nb\n${stamp('99-47511-abc', 56, 1, 1)}\n`;
    const s = n.currentEcfStamp(text);
    expect(s.docNo).toBe(55);
    expect(s.mixed).toBe(true);
  });

  describe('with the file\'s page count', () => {
    test('an attachment made of older entries: the stamp counting the whole file is it, wherever it was read', () => {
      // as the real 120-page attachment extracted: the NEW stamp first, once,
      // then every old page under its own entry's stamp
      const old = (doc, pages) => Array.from({ length: pages }, (_, i) => `text\n${stamp('99-04172-abc', doc, i + 1, pages, '03/02/26')}\n`).join('');
      const text = `${stamp('99-04172-abc', '128-2', 1, 5, '12/03/26')}   ${old(8, 2)}${old(10, 3)}`;
      expect(n.currentEcfStamp(text).mixed).toBe(true);                       // the old rule cannot tell
      expect(n.currentEcfStamp(text, { totalPages: 5 })).toMatchObject({ docNo: 128, attNo: 2, pages: 5, filed: '2026-12-03', mixed: false });
    });

    test('the same pages filed twice: the later entry wins, in either reading order', () => {
      const a = stamp('99-04172-abc', '128-1', 1, 6, '12/03/26');
      const b = stamp('99-04172-abc', '131-2', 1, 6, '12/18/26');
      for (const text of [`${a}  \n${b}\n`, `${b}  \n${a}\n`]) {
        expect(n.currentEcfStamp(text, { totalPages: 6 })).toMatchObject({ docNo: 131, attNo: 2, mixed: false });
      }
    });

    test('a hand-merged file in which an OLD stamp happens to count the merged pages → mixed', () => {
      // docs 60 and 61 (2 pages each) merged; a page of 60 is an exhibit still stamped "Doc 12 … Page 1 of 4"
      const text = `${stamp('99-47511-abc', 60, 1, 2, '12/10/26')}${stamp('99-47511-abc', 12, 1, 4, '03/02/26')}\n${stamp('99-47511-abc', 60, 2, 2, '12/10/26')}\n`
        + `${stamp('99-47511-abc', 61, 1, 2, '12/11/26')}\n${stamp('99-47511-abc', 61, 2, 2, '12/11/26')}\n`;
      expect(n.currentEcfStamp(text, { totalPages: 4 })).toMatchObject({ docNo: 12, mixed: true });
    });

    test('a district-court copy of a bankruptcy document → mixed (its own stamp is not one this reads)', () => {
      const text = `Case 2:99-cv-13930-AB-CD ECF No. 33-2, PageID.412 Filed 12/08/26 Page 1 of 3\n${stamp('99-47511-abc', 40, 1, 3, '03/02/26')}\n`;
      expect(n.currentEcfStamp(text, { totalPages: 3 })).toMatchObject({ docNo: 40, mixed: true });
      expect(n.currentEcfStamp(`${stamp('99-47511-abc', 40, 1, 3, '03/02/26')}\n`, { totalPages: 3 }).mixed).toBe(false);
      // an older document INSIDE a bankruptcy filing may carry district text; it does not count this file's pages
      const inside = `${stamp('99-47511-abc', '128-2', 1, 3, '12/03/26')}\nCase 2:99-cv-13930-AB-CD ECF No. 33-2, PageID.412 Filed 12/08/25 Page 1 of 2\nsee PageID.77\n`;
      expect(n.currentEcfStamp(inside, { totalPages: 3 })).toMatchObject({ docNo: 128, attNo: 2, mixed: false });
    });

    test('two whole-file stamps the dates cannot order → mixed', () => {
      const text = `${stamp('99-04172-abc', 40, 1, 6, '12/03/26')}\n${stamp('99-04172-abc', 41, 1, 6, '12/03/26')}\n`;
      expect(n.currentEcfStamp(text, { totalPages: 6 }).mixed).toBe(true);
    });

    test('no stamp counts that many pages (a merged or cut file) → the older rule, flagged', () => {
      const text = `a\n${stamp('99-47511-abc', 55, 1, 1)}\n\nb\n${stamp('99-47511-abc', 56, 1, 1)}\n`;
      expect(n.currentEcfStamp(text, { totalPages: 2 })).toMatchObject({ docNo: 55, mixed: true });
      // a later-dated first page of ANOTHER document is not this file's stamp
      const later = `a\n${stamp('99-47511-abc', 55, 1, 1, '12/01/26')}\n\nb\n${stamp('99-47511-abc', 56, 1, 1, '12/20/26')}\n`;
      expect(n.currentEcfStamp(later, { totalPages: 2 })).toMatchObject({ docNo: 55, mixed: true });
      // a page count that is not a positive whole number is no page count
      for (const bad of [0, -1, 1.5, '6x', null, undefined, NaN]) {
        expect(n.currentEcfStamp(`${stamp('99-47511-abc', 55, 1, 1)}`, { totalPages: bad })).toMatchObject({ docNo: 55, mixed: false });
      }
    });
  });

  test('no stamp → null (a scan, a state-court paper, a district filing)', () => {
    expect(n.currentEcfStamp('STATE OF MICHIGAN\nCASE NO. 99-00697-LT\nORDER')).toBeNull();
    expect(n.currentEcfStamp('Case 2:99-cv-13930-AB-CD ECF No. 33-2, PageID.412 Filed 12/08/26 Page 1 of 9')).toBeNull();
    expect(n.currentEcfStamp('')).toBeNull();
    expect(n.currentEcfStamp(null)).toBeNull();
  });

  test('stays linear on a long hostile input', () => {
    const hostile = '99-04172-abc    Doc 1    Filed 1/1/26    Entered 1/1/26 1:11:11    Page 1 of '.repeat(20000);
    const t0 = Date.now();
    n.currentEcfStamp(hostile);
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe('docketKey', () => {
  test('one string for one entry, whatever form the case number came in', () => {
    expect(n.docketKey({ caseNumber: '99-04092-abc', docNo: 54 })).toBe('99-04092#54');
    expect(n.docketKey({ caseNumber: '99-4092', docNo: '54' })).toBe('99-04092#54');
    expect(n.docketKey({ caseNumber: '99-04172-abc', docNo: 131, attNo: 1 })).toBe('99-04172#131-1');
  });
  test('an attachment is not its main document', () => {
    expect(n.docketKey({ caseNumber: '99-04172', docNo: 131, attNo: 1 }))
      .not.toBe(n.docketKey({ caseNumber: '99-04172', docNo: 131 }));
  });
  test('null when it cannot be formed', () => {
    expect(n.docketKey({ caseNumber: 'nope', docNo: 1 })).toBeNull();
    expect(n.docketKey({ caseNumber: '99-04172', docNo: 0 })).toBeNull();
    expect(n.docketKey({ caseNumber: '99-04172', docNo: 'x' })).toBeNull();
    expect(n.docketKey({ caseNumber: '99-04172', docNo: 5, attNo: 'x' })).toBeNull();
    expect(n.docketKey()).toBeNull();
  });
});

describe('parseNef', () => {
  const NEF = [
    'U.S. Bankruptcy Court', '', 'Eastern District of Michigan', '', 'Notice of Electronic Filing', '',
    'The following transaction was received from Clerk, A on 12/23/2026 at 2:02', 'PM EST and filed on 12/23/2026', '',
    'Case Name:', 'Jane Q. Sample', '',
    'Case Number: 99-50412-abc <https://ecf.mieb.uscourts.gov/cgi-bin/DktRpt.pl?1000001>', '',
    'Document Number:', '',
    '45 <https://ecf.mieb.uscourts.gov/doc1/096000000001?de_seq_num=190&caseid=1000001&magic_num=FAKEFAKE&pdf_header=>', '',
    'Docket Text:', '',
    'Order Allowing Debtor to Incur Mortgage Debt (Related Doc # 43 <https://ecf.mieb.uscourts.gov/doc1/096000000002>)', '(Clerk, A)', '',
    '99-50412-abc Notice will be electronically mailed to:', '', 'A Lawyer', 'lawyer@example.com',
  ].join('\n');

  test('a notice with a document', () => {
    const r = n.parseNef(NEF);
    expect(r.caseNumberFull).toBe('99-50412-abc');
    expect(r.caseNumber).toBe('99-50412');
    expect(r.docNo).toBe(45);
    expect(r.docUrl).toMatch(/^https:\/\/ecf\.mieb\.uscourts\.gov\/doc1\/096000000001\?/);
    expect(r.filed).toBe('2026-12-23');
    expect(r.docketText).toMatch(/^Order Allowing Debtor to Incur Mortgage Debt/);
    expect(r.docketText).not.toMatch(/lawyer@example\.com|electronically mailed/);
  });

  test('the notice and the downloaded PDF give the same key', () => {
    const fromMail = n.parseNef(NEF);
    const fromFile = n.currentEcfStamp(`ORDER\n\n${stamp('99-50412-abc', 45, 1, 2, '12/23/26')}\n`);
    expect(n.docketKey(fromMail)).toBe('99-50412#45');
    expect(n.docketKey(fromFile)).toBe(n.docketKey(fromMail));
  });

  test('the "Document Number:" value may sit on the same line', () => {
    const r = n.parseNef(NEF.replace('Document Number:\n\n45', 'Document Number:\n45'));
    expect(r.docNo).toBe(45);
    expect(r.docUrl).not.toBeNull();
  });

  test('the starred rendering: labels in asterisks, links on the next line', () => {
    const starred = [
      'Notice of Electronic Filing ', '',
      'The following transaction was received from A Lawyer entered on ', '10/15/2026 at 2:26 AM EDT and filed on 10/15/2026 ',
      '*Case Name:* Jane Q. Sample ', '*Case Number:* 99-32362-abc ',
      '<https://ecf.mieb.uscourts.gov/cgi-bin/DktRpt.pl?1000002> ', '*Document Number:* 33 ',
      '<https://ecf.mieb.uscourts.gov/doc1/096000000003?caseid=1000002&pdf_header=&de_seq_num=129&magic_num=FAKEFAKE> ', '',
      '*Docket Text:* ', 'Motion to Compel Discovery Filed by Creditor Some Body (Lawyer, A) ', '',
      'The following document(s) are associated with this transaction:', '*Document description:*Main Document ',
    ].join('\n');
    const r = n.parseNef(starred);
    expect(n.docketKey(r)).toBe('99-32362#33');
    expect(r.docUrl).toMatch(/\/doc1\/096000000003\?/);
    expect(r.filed).toBe('2026-10-15');
    expect(r.docketText).toBe('Motion to Compel Discovery Filed by Creditor Some Body (Lawyer, A)');
  });

  test('a link that is not a court document link is not kept', () => {
    const r = n.parseNef(NEF.replace('https://ecf.mieb.uscourts.gov/doc1/096000000001', 'https://ecf.mieb.uscourts.gov.evil.example/doc1/1'));
    expect(r.docNo).toBe(45);
    expect(r.docUrl).toBeNull();
  });

  test('a receipt or a district notice gives no bankruptcy identity', () => {
    expect(n.parseNef('*** ATTORNEY RECEIPT ***\nthe order submission has been received')).toEqual({
      caseNumberFull: null, caseNumber: null, docNo: null, docUrl: null, docketText: null, filed: null,
    });
    const district = NEF.replace('99-50412-abc <', '2:99-cv-11910-AB-CD <');
    expect(n.parseNef(district).caseNumber).toBeNull();
    expect(n.docketKey(n.parseNef(district))).toBeNull();
  });
});

describe('file names — the firm\'s convention', () => {
  test('a docket entry, padded to three digits, bare case number', () => {
    expect(n.ecfFileName({ caseNumber: '99-47542-abc', docNo: 54, title: 'Notice of Hearing', hearingDate: '2026-12-17' }))
      .toBe('99-47542 - 054 - Notice of Hearing - Dec 17 26.pdf');
    expect(n.ecfFileName({ caseNumber: '99-47542', docNo: 7, title: 'CNR' })).toBe('99-47542 - 007 - CNR.pdf');
    expect(n.ecfFileName({ caseNumber: '99-47781', docNo: 141, title: 'Preliminary Motion to Approve Fees' }))
      .toBe('99-47781 - 141 - Preliminary Motion to Approve Fees.pdf');
  });
  test('an attachment', () => {
    expect(n.ecfFileName({ caseNumber: '99-47542', docNo: 53, attNo: 1, title: 'Notice of Reinstatement of Case' }))
      .toBe('99-47542 - 053-1 - Notice of Reinstatement of Case.pdf');
  });
  test('a title cannot carry a path or reserved characters', () => {
    expect(n.ecfFileName({ caseNumber: '99-47542', docNo: 5, title: '  ../../Order: "A/B"  <x>|?*\n ' }))
      .toBe('99-47542 - 005 - .. .. Order A B x.pdf');
    expect(n.cleanTitle('x'.repeat(300)).length).toBe(120);
    expect(n.cleanTitle('Order. . ')).toBe('Order');
  });
  test('missing parts → null, never a half name', () => {
    expect(n.ecfFileName({ caseNumber: '99-47542', docNo: 5, title: '  ' })).toBeNull();
    expect(n.ecfFileName({ caseNumber: 'x', docNo: 5, title: 'Order' })).toBeNull();
    expect(n.ecfFileName({ caseNumber: '99-47542', docNo: 5, title: 'Order', hearingDate: 'soon' })).toBeNull();
    expect(n.ecfFileName()).toBeNull();
  });
  test('a proof of claim', () => {
    expect(n.claimFileName({ caseNumber: '99-50947-abc', claimNo: 7, part: 2, creditor: 'Verizon' }))
      .toBe('99-50947 - Cl007-2 - Proof of Claim - Verizon.pdf');
    expect(n.claimFileName({ caseNumber: '99-50947', claimNo: 11, creditor: 'First Investors' }))
      .toBe('99-50947 - Cl011 - Proof of Claim - First Investors.pdf');
    expect(n.claimFileName({ caseNumber: '99-50947', claimNo: 0, creditor: 'X' })).toBeNull();
    expect(n.claimFileName({ caseNumber: '99-50947', claimNo: 3, creditor: '' })).toBeNull();
  });
  test('a state-court paper keeps the full case number and the filed date', () => {
    expect(n.stateFileName({ caseNumberFull: '99-00697-LT', filed: '2026-11-24', title: 'Order Granting Motion for SD' }))
      .toBe('99-00697-LT - 261124 - Order Granting Motion for SD.pdf');
    expect(n.stateFileName({ caseNumberFull: '99-00697-LT', filed: 'x', title: 'Order' })).toBeNull();
  });
});

describe('pickDocketFolder', () => {
  const kids = [' Drafts - Jane Sample', ' Docket - Jane Q. Sample - Chapter 13 - 99-50412', 'Client Uploads'];
  test('the folder naming this case', () => {
    expect(n.pickDocketFolder(kids, '99-50412-abc')).toBe(' Docket - Jane Q. Sample - Chapter 13 - 99-50412');
  });
  test('an adversary written without its leading zero', () => {
    expect(n.pickDocketFolder([' Docket - Sample v. Lender Adversary - 99-4162-abc'], '99-04162'))
      .toBe(' Docket - Sample v. Lender Adversary - 99-4162-abc');
  });
  test('the main case\'s folder is not taken for its adversary', () => {
    expect(n.pickDocketFolder(kids, '99-04162')).toBeNull();
  });
  test('a number that merely contains ours is not a hit', () => {
    expect(n.pickDocketFolder([' Docket - X - 199-41621'], '99-04162')).toBeNull();
  });
  test('a lone Docket folder with no case number in it is taken', () => {
    expect(n.pickDocketFolder(['Docket - Overbid Funds', 'Drafts'], '99-50412')).toBe('Docket - Overbid Funds');
  });
  test('two candidates, or none → null', () => {
    expect(n.pickDocketFolder([' Docket - A - 99-50412', ' Docket - B - 99-50412'], '99-50412')).toBeNull();
    expect(n.pickDocketFolder(['Docket - A', 'Docket - B'], '99-50412')).toBeNull();
    expect(n.pickDocketFolder(['Drafts'], '99-50412')).toBeNull();
    expect(n.pickDocketFolder(null, '99-50412')).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// Proofs of claim, state case numbers, clerk initials (court-docs S3b)
// ─────────────────────────────────────────────────────────────

const claimStamp = (cn, claim, part, page = 1, pages = 1, filed = '12/22/26') =>
  `Case ${cn} Claim ${claim}${part ? ` Part ${part}` : ''} Filed ${filed} Page ${page} of ${pages}`;

describe('parseClaimStamps', () => {
  test('reads the claims-register stamp, with and without a Part', () => {
    const got = n.parseClaimStamps(`${claimStamp('99-50408-abc', 26, null, 1, 3)}\nbody\n${claimStamp('99-50408-abc', 26, 2, 1, 2)}`);
    expect(got.map(({ index, end, ...r }) => r)).toEqual([
      { caseNumberFull: '99-50408-abc', caseNumber: '99-50408', claimNo: 26, part: null, filed: '2026-12-22', page: 1, pages: 3 },
      { caseNumberFull: '99-50408-abc', caseNumber: '99-50408', claimNo: 26, part: 2, filed: '2026-12-22', page: 1, pages: 2 },
    ]);
  });
  test('a docket stamp is not a claim stamp, and a claim stamp is not a docket stamp', () => {
    expect(n.parseClaimStamps(stamp('99-50408-abc', 26, 1, 1))).toEqual([]);
    expect(n.parseEcfStamps(claimStamp('99-50408-abc', 26))).toEqual([]);
    expect(n.currentEcfStamp(claimStamp('99-50408-abc', 26), { totalPages: 1 })).toBeNull();
  });
  test('text that only resembles one is nothing', () => {
    for (const t of ['Case 99-50408-abc Claim Filed 12/22/26 Page 1 of 3', 'Case 99-50408-abc Claim 26 Page 1 of 3', 'Claim 26 Filed 12/22/26 Page 1 of 3', '', null]) {
      expect(n.parseClaimStamps(t)).toEqual([]);
    }
  });
  test('stays linear on a long hostile input', () => {
    const hostile = `${'Case 99-50408-abc Claim 26 Part 2 Filed 12/22/26 Page 1 of '.repeat(20000)}${'Case 99-50408-abc Claim 26          '.repeat(20000)}`;
    const t0 = Date.now();
    n.currentClaimStamp(hostile, { totalPages: 3 });
    n.pickStamp(hostile, { totalPages: 3 });
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe('currentClaimStamp', () => {
  const three = [1, 2, 3].map((p) => claimStamp('99-50408-abc', 26, null, p, 3)).join('\nbody\n');
  test('the stamp whose "Page 1 of N" is the file\'s page count', () => {
    expect(n.currentClaimStamp(three, { totalPages: 3 })).toEqual({
      caseNumberFull: '99-50408-abc', caseNumber: '99-50408', claimNo: 26, part: null, filed: '2026-12-22', pages: 3, whole: true, mixed: false,
    });
  });
  test('an attachment keeps the court\'s Part number', () => {
    expect(n.currentClaimStamp(claimStamp('99-50408-abc', 26, 2, 1, 1), { totalPages: 1 })).toMatchObject({ claimNo: 26, part: 2, whole: true, mixed: false });
  });
  test('no stamp → null', () => {
    expect(n.currentClaimStamp('A letter.', { totalPages: 1 })).toBeNull();
    expect(n.currentClaimStamp(null)).toBeNull();
  });
  test('no page count, or a count no stamp matches: the first stamp, whole false', () => {
    expect(n.currentClaimStamp(three)).toMatchObject({ claimNo: 26, whole: false, mixed: false });
    expect(n.currentClaimStamp(three, { totalPages: 7 })).toMatchObject({ claimNo: 26, whole: false, mixed: false });
  });
  test('a district-court copy — its stamp counts this file\'s pages — is mixed', () => {
    const district = 'Case 2:99-cv-13930-AB-CD ECF No. 33-2, PageID.412 Filed 12/28/26 Page 1 of 3';
    expect(n.currentClaimStamp(`${district}\n${three}`, { totalPages: 3 })).toMatchObject({ claimNo: 26, whole: true, mixed: true });
    // a district stamp of another length is part of something inside, not a copy of this file
    expect(n.currentClaimStamp(`${district.replace('of 3', 'of 2')}\n${three}`, { totalPages: 3 })).toMatchObject({ whole: true, mixed: false });
  });
  test('a claim attached to an unstamped paper: the stamp does not count the file — whole is false', () => {
    const exhibit = [1, 2, 3].map((p) => claimStamp('99-50408-abc', 26, null, p, 3)).join('\nbody\n');
    expect(n.currentClaimStamp(`A nine-page brief.\n${exhibit}`, { totalPages: 9 })).toMatchObject({ claimNo: 26, whole: false, mixed: false });
    expect(n.pickStamp(`A nine-page brief.\n${exhibit}`, { totalPages: 9 })).toMatchObject({ kind: 'claim', claim: { whole: false } });
  });
  test('a claim and its attachment merged into one file: mixed', () => {
    const merged = `${three}\n${claimStamp('99-50408-abc', 26, 2, 1, 2)}\n${claimStamp('99-50408-abc', 26, 2, 2, 2)}`;
    expect(n.currentClaimStamp(merged, { totalPages: 5 })).toMatchObject({ claimNo: 26, part: null, whole: false, mixed: true });
    expect(n.currentClaimStamp(merged)).toMatchObject({ mixed: true });
  });
  test('an older claim inside the file is history; a later one, or two the dates cannot order, is mixed', () => {
    const cur = [1, 2].map((p) => claimStamp('99-50408-abc', 26, 2, p, 2, '12/22/26')).join('\n');
    const older = claimStamp('99-50408-abc', 4, null, 1, 1, '11/02/26');
    expect(n.currentClaimStamp(`${cur}\n${older}`, { totalPages: 2 })).toMatchObject({ claimNo: 26, part: 2, whole: true, mixed: false });
    const later = claimStamp('99-50408-abc', 31, null, 1, 1, '12/23/26');
    expect(n.currentClaimStamp(`${cur}\n${later}`, { totalPages: 2 })).toMatchObject({ claimNo: 26, mixed: true });
    const twin = [1, 2].map((p) => claimStamp('99-50408-abc', 27, null, p, 2, '12/22/26')).join('\n');
    expect(n.currentClaimStamp(`${cur}\n${twin}`, { totalPages: 2 })).toMatchObject({ whole: true, mixed: true });
    const twinOlder = [1, 2].map((p) => claimStamp('99-50408-abc', 27, null, p, 2, '12/01/26')).join('\n');
    expect(n.currentClaimStamp(`${twinOlder}\n${cur}`, { totalPages: 2 })).toMatchObject({ claimNo: 26, part: 2, mixed: false });
  });
});

describe('pickStamp', () => {
  const ecf3 = [1, 2, 3].map((p) => stamp('99-40786-abc', 54, p, 3, '12/21/26')).join('\nbody\n');
  test('a docket stamp alone is read exactly as currentEcfStamp reads it', () => {
    const got = n.pickStamp(ecf3, { totalPages: 3 });
    expect(got.kind).toBe('ecf');
    expect(got.ecf).toEqual(n.currentEcfStamp(ecf3, { totalPages: 3 }));
    expect(got.claim).toBeNull();
  });
  test('a claim stamp alone; no stamp at all', () => {
    expect(n.pickStamp(claimStamp('99-50408-abc', 26), { totalPages: 1 })).toMatchObject({ kind: 'claim', ecf: null, claim: { claimNo: 26 } });
    expect(n.pickStamp('A letter.', { totalPages: 1 })).toEqual({ kind: null, ecf: null, claim: null });
  });
  test('an objection that attaches the claim it objects to is the docket entry', () => {
    const text = `${ecf3}\n${claimStamp('99-40786-abc', 5, null, 1, 2, '10/01/26')}\n${claimStamp('99-40786-abc', 5, null, 2, 2, '10/01/26')}`;
    expect(n.pickStamp(text, { totalPages: 3 })).toMatchObject({ kind: 'ecf', ecf: { docNo: 54 } });
    // …also when the claim inside was filed AFTER the entry (a re-filed exhibit), and when neither stamp counts the file's pages
    const laterInside = `${ecf3}\n${claimStamp('99-40786-abc', 5, null, 1, 2, '12/30/26')}`;
    expect(n.pickStamp(laterInside, { totalPages: 3 }).kind).toBe('ecf');
    expect(n.pickStamp(text, { totalPages: 9 }).kind).toBe('ecf');
    expect(n.pickStamp(text).kind).toBe('ecf');
  });
  test('a claim attachment made of an older docket document is the claim', () => {
    const claim3 = [1, 2, 3].map((p) => claimStamp('99-40786-abc', 26, 2, p, 3)).join('\n');
    const oldOrder = [1, 2].map((p) => stamp('99-40786-abc', 12, p, 2, '03/02/26')).join('\n');
    expect(n.pickStamp(`${claim3}\n${oldOrder}`, { totalPages: 3 })).toMatchObject({ kind: 'claim', claim: { claimNo: 26, part: 2 } });
  });
  test('both count the file\'s pages: the one filed later; the same day is nobody\'s to call', () => {
    const claim3 = (filed) => [1, 2, 3].map((p) => claimStamp('99-40786-abc', 26, null, p, 3, filed)).join('\n');
    expect(n.pickStamp(`${ecf3}\n${claim3('10/01/26')}`, { totalPages: 3 }).kind).toBe('ecf');
    expect(n.pickStamp(`${ecf3}\n${claim3('12/22/26')}`, { totalPages: 3 }).kind).toBe('claim');
    expect(n.pickStamp(`${ecf3}\n${claim3('12/21/26')}`, { totalPages: 3 }).kind).toBe('both');
  });
});

describe('claimKey', () => {
  test('one string per claim document, apart from every docket key', () => {
    expect(n.claimKey({ caseNumber: '99-50408-abc', claimNo: 26 })).toBe('99-50408#Cl26');
    expect(n.claimKey({ caseNumber: '99-50408', claimNo: '26', part: 2 })).toBe('99-50408#Cl26-2');
    expect(n.claimKey({ caseNumber: '99-50408', claimNo: 26 })).not.toBe(n.docketKey({ caseNumber: '99-50408', docNo: 26 }));
    expect(n.claimKey({ caseNumber: '99-50408', claimNo: 26, part: 2 })).not.toBe(n.docketKey({ caseNumber: '99-50408', docNo: 26, attNo: 2 }));
  });
  test('null when it cannot be formed', () => {
    for (const v of [{ caseNumber: 'x', claimNo: 1 }, { caseNumber: '99-50408', claimNo: 0 }, { caseNumber: '99-50408', claimNo: 1.5 },
      { caseNumber: '99-50408', claimNo: 1, part: 0 }, { caseNumber: '99-50408', claimNo: 1, part: 'x' }, {}, undefined]) {
      expect(n.claimKey(v)).toBeNull();
    }
  });
  test('the longest key the stamp can give fits court_docket_entries.docket_key VARCHAR(40)', () => {
    const [longest] = n.parseClaimStamps(claimStamp('99-50408-abcd', 99999, 9999, 1, 1));
    expect(n.claimKey(longest)).toBe('99-50408#Cl99999-9999');
    expect(n.claimKey(longest).length).toBeLessThanOrEqual(40);
  });
});

describe('state case numbers', () => {
  test('parseStateFileName: only a name already in the state pattern, with a canonical number and a real date', () => {
    expect(n.parseStateFileName('99-00697-LT - 261124 - Order Granting Motion for SD.pdf')).toEqual({ caseNumber: '99-00697-LT', date: '2026-11-24', description: 'Order Granting Motion for SD' });
    expect(n.parseStateFileName('99-00697-LT - 261124 - Order.PDF')).toEqual({ caseNumber: '99-00697-LT', date: '2026-11-24', description: 'Order' });
    for (const no of [
      '99-50408 - 025 - Order.pdf', '99-50408 - Cl026 - Proof of Claim - Example Bank.pdf',   // federal names
      '2099-012345-CH - 261124 - Order.pdf', '99-00697-lt - 261124 - Order.pdf',              // not the canonical number
      '99-00697-LT - 261340 - Order.pdf', '99-00697-LT - 260230 - Order.pdf',                 // no such day
      '99-00697-LT - 261124 - 12.pdf', '99-00697-LT - 261124 - Order.docx', '99-00697-LT - 261124 - .pdf',
      'x 99-00697-LT - 261124 - Order.pdf', 'show_temp.pdf', '', null, undefined, 7,
    ]) expect(n.parseStateFileName(no)).toBeNull();
    const t0 = Date.now();
    n.parseStateFileName(`99-00697-LT - 261124 - ${'a - '.repeat(200000)}.pdf`);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  test('normalizeStateCaseNumber: two-digit year, the sequence as printed, the suffix upper-cased', () => {
    expect(n.normalizeStateCaseNumber('2099-012345-CH')).toBe('99-012345-CH');
    expect(n.normalizeStateCaseNumber('99-012345-ch')).toBe('99-012345-CH');
    expect(n.normalizeStateCaseNumber(' 99-12345-CH ')).toBe('99-12345-CH');
    expect(n.normalizeStateCaseNumber('1999-000042-dm')).toBe('99-000042-DM');
  });
  test('a shape it does not know is null', () => {
    for (const v of ['99-012345-CII', '99-012345-C', '99-012345', '3099-012345-CH', '199-012345-CH', '23-000000-CH', '23-12345678-CH',
      '99-012345-CH-2', 'CH-99-012345', '365432', '', null, undefined, 23, ['99-012345-CH']]) {
      expect(n.normalizeStateCaseNumber(v)).toBeNull();
    }
  });
  test('unifyStateCaseNumbers: one spelling per case — the commonest sequence and the commonest two-letter suffix', () => {
    const got = n.unifyStateCaseNumbers(['2099-012345-CH', '99-012345-CH', '99-12345-CH', '99-012345-CII', '24-000555-GC']);
    expect([...got]).toEqual([
      ['2099-012345-CH', '99-012345-CH'],
      ['99-012345-CH', '99-012345-CH'],
      ['99-12345-CH', '99-012345-CH'],
      ['99-012345-CII', '99-012345-CH'],
      ['24-000555-GC', '24-000555-GC'],
    ]);
  });
  test('the commonest sequence spelling wins, not the first or the longest; a tie keeps the zeros, then the first seen', () => {
    expect(n.unifyStateCaseNumbers(['99-012345-CH', '99-12345-CH', '99-12345-CH']).get('99-012345-CH')).toBe('99-12345-CH');
    expect(n.unifyStateCaseNumbers(['99-12345-CH', '99-012345-CH']).get('99-12345-CH')).toBe('99-012345-CH');
    expect(n.unifyStateCaseNumbers(['99-12345-CH', '99-012345-CH', '99-0012345-CH']).get('99-12345-CH')).toBe('99-0012345-CH');
    expect(n.unifyStateCaseNumbers(['99-12345-CH', '99-12345-ch', '99-012345-CH']).get('99-012345-CH')).toBe('99-12345-CH');
  });
  test('a plainly printed two-letter suffix is never changed: the same number in another court is another case', () => {
    expect([...n.unifyStateCaseNumbers(['99-1234-GC', '99-001234-CZ', '99-001234-CZ'])]).toEqual([
      ['99-1234-GC', '99-1234-GC'], ['99-001234-CZ', '99-001234-CZ'],
    ]);
    // …and neither lends the other its sequence spelling
    expect(n.unifyStateCaseNumbers(['99-1234-GC', '99-001234-CZ']).get('99-1234-GC')).toBe('99-1234-GC');
    expect(n.unifyStateCaseNumbers(['99-012345-CK', '99-012345-CH']).get('99-012345-CH')).toBe('99-012345-CH');
  });
  test('only a suffix that is not two letters is replaced: by its case\'s commonest (a tie: the first seen), with that case\'s spelling', () => {
    const got = n.unifyStateCaseNumbers(['99-1234-GC', '99-001234-CZ', '99-001234-CZ', '99-01234-CII', '99-1234-G']);
    expect(got.get('99-01234-CII')).toBe('99-001234-CZ');
    expect(got.get('99-1234-G')).toBe('99-001234-CZ');
    expect(n.unifyStateCaseNumbers(['99-1234-GC', '99-001234-CZ', '99-1234-CII']).get('99-1234-CII')).toBe('99-1234-GC');
    // a slip votes for no spelling and no suffix
    expect(n.unifyStateCaseNumbers(['99-0001234-CII', '99-0001234-CII', '99-1234-GC']).get('99-1234-GC')).toBe('99-1234-GC');
  });
  test('another year or another sequence is another case; no two-letter suffix anywhere is no spelling', () => {
    const got = n.unifyStateCaseNumbers(['99-012345-CH', '24-012345-GC', '23-031972-DM', '22-000009-CII', 'nonsense', 7]);
    expect([...got]).toEqual([
      ['99-012345-CH', '99-012345-CH'], ['24-012345-GC', '24-012345-GC'], ['23-031972-DM', '23-031972-DM'],
      ['22-000009-CII', null], ['nonsense', null],
    ]);
    expect(n.unifyStateCaseNumbers(null).size).toBe(0);
  });
  test('appealsCaseNumber: bare digits only', () => {
    expect(n.appealsCaseNumber(' 365432 ')).toBe('365432');
    expect(n.appealsCaseNumber('36543')).toBe('36543');
    expect(n.appealsCaseNumber('3654321')).toBe('3654321');
    for (const v of ['1234', '12345678', '365432-A', 'No. 365432', '99-012345-CH', '', null, 365432]) {
      expect(n.appealsCaseNumber(v)).toBeNull();
    }
  });
  test('stays linear on a long hostile input', () => {
    const t0 = Date.now();
    n.normalizeStateCaseNumber(`23-${'1'.repeat(200000)}-CH`);
    n.normalizeStateCaseNumber(`${' '.repeat(200000)}99-012345-CH`);
    n.appealsCaseNumber(' '.repeat(200000));
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe('cleanTitle and the clerk\'s initials', () => {
  test('a trailing clerk-initials tail is dropped', () => {
    expect(n.cleanTitle("Clerk's Notice of Fees Due (qrs)")).toBe("Clerk's Notice of Fees Due");
    expect(n.cleanTitle('Order Discharging Debtor . (ADI xyz)')).toBe('Order Discharging Debtor');
    expect(n.cleanTitle('Notice of Hearing (ab)')).toBe('Notice of Hearing');
    expect(n.cleanTitle('Notice of Hearing(abcd) ')).toBe('Notice of Hearing');
  });
  test('a parenthetical that means something stays', () => {
    for (const t of ['Plan (Chapter 13)', 'Order (RE related document(s) 12)', 'Motion (Amended)', 'Notice (a)', 'Order (ab cd ef)',
      'Order (ab1)', 'Order (qrs) Entered', 'Order (abcde)', 'Order (ab cd', 'Statement (Form 122A-1)']) {
      expect(n.cleanTitle(t)).toBe(t);
    }
  });
  test('only the clerk\'s shape goes — capitals then lower case; (Fee), (USA) and the like stay', () => {
    for (const t of ['Notice of Deficiency (Fee)', 'Example Bank (USA)', 'Order (ADI AGS)', 'Order (ADI)', 'Order (Qrs)', 'Order (qrs ADI)',
      'Order (qrs xyz)', 'Order (A xyz)', 'Order (ADIXY xyz)', 'Order (ADI xyzab)', 'Order (ADI xyz', 'Order (x)', 'Order (LLC)', 'Order (ADI x)']) {
      expect(n.cleanTitle(t)).toBe(t);
    }
    for (const t of ['Order (qr)', 'Order (qrst)', 'Order (AD xy)', 'Order (ADIX wxyz)', 'Order .. (ADI xyz)']) expect(n.cleanTitle(t)).toBe('Order');
  });
  test('invisible characters are removed: zero-width, bidi marks, overrides, isolates, the BOM', () => {
    const marks = ['\u200B', '\u200C', '\u200D', '\u200E', '\u200F', '\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069', '\uFEFF'];
    for (const m of marks) {
      expect([m.charCodeAt(0).toString(16), n.cleanName(`Or${m}der${m}`)]).toEqual([m.charCodeAt(0).toString(16), 'Order']);
      expect(n.cleanTitle(`Or${m}der (q${m}rs)${m}`)).toBe('Order');
    }
    expect(n.cleanName('Order \u202Efdp.exe')).toBe('Order fdp.exe');
    expect(n.claimFileName({ caseNumber: '99-50947', claimNo: 7, creditor: 'Example\u202E Bank' })).toBe('99-50947 - Cl007 - Proof of Claim - Example Bank.pdf');
    expect(n.stateFileName({ caseNumberFull: '99-012345-CH\u200B', filed: '2026-11-24', title: '\uFEFFOrder' })).toBe('99-012345-CH - 261124 - Order.pdf');
    // their neighbours stay
    expect(n.cleanName('a\u200Ab\u2010c\u2029d\u2065e\u206Af')).toBe('a b\u2010c d\u2065e\u206Af');   // U+200A and U+2029 are white space
  });
  test('a cut never lands inside a surrogate pair', () => {
    const cat = '\uD83D\uDC08';
    expect(n.cutText(`ab${cat}`, 3)).toBe('ab');
    expect(n.cutText(`ab${cat}`, 4)).toBe(`ab${cat}`);
    expect(n.cutText(`a${cat}b`, 3)).toBe(`a${cat}`);
    expect(n.cutText('abc', 2)).toBe('ab');
    expect(n.cutText(null, 2)).toBe('');
    const long = `${'x'.repeat(119)}${cat}tail`;
    expect(n.cleanName(long)).toBe('x'.repeat(119));
    expect(n.cleanTitle(long)).toBe('x'.repeat(119));
    expect(n.cleanName(`${'x'.repeat(118)}${cat}tail`)).toBe(`${'x'.repeat(118)}${cat}`);
  });
  test('only one tail, and only at the very end', () => {
    expect(n.cleanTitle('Order (USA) (qrs)')).toBe('Order (USA)');
  });
  test('cleanName does not drop it: a creditor or a case number is not a title', () => {
    expect(n.cleanName('Example Bank (USA)')).toBe('Example Bank (USA)');
    expect(n.claimFileName({ caseNumber: '99-50947', claimNo: 7, creditor: 'Example Bank (USA)' })).toBe('99-50947 - Cl007 - Proof of Claim - Example Bank (USA).pdf');
    expect(n.cleanName('a/b:c  d. ')).toBe('a b c d');
    expect(n.cleanName('x'.repeat(300)).length).toBe(120);
  });
  test('the file names use it', () => {
    expect(n.ecfFileName({ caseNumber: '99-47542', docNo: 9, title: "Clerk's Notice of Fees Due (qrs)" })).toBe("99-47542 - 009 - Clerk's Notice of Fees Due.pdf");
    expect(n.stateFileName({ caseNumberFull: '99-012345-CH', filed: '2026-11-24', title: 'Order (qrs)' })).toBe('99-012345-CH - 261124 - Order.pdf');
  });
  test('stays linear on a long hostile input', () => {
    const t0 = Date.now();
    n.cleanTitle('(ab '.repeat(100000));
    n.cleanTitle(`${' .'.repeat(100000)}(ab cd`);
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});
