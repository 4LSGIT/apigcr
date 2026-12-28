// routes/api.sending.js
//
/**
 * Sending Form API routes
 * routes/api.sending.js
 *
 * GET  /api/phone-lines          list active phone lines
 * GET  /api/email-from           list email sender addresses (not bulk_ok rows)
 * GET  /api/email-senders/sendable  the ones the signed-in user may send from (E1b)
 * GET  /api/users/me             current user's defaults
 * POST /api/compose-docs-message assemble doc request message from selections
 *
 */

const express     = require('express');
const router      = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const mbx         = require('../services/mailboxService');

function requireJwt(req, res, next) {
  if (!req.auth || req.auth.type !== 'jwt' || req.auth.userId == null) {
    return res.status(403).json({ status: 'error', message: 'This list requires a signed-in user' });
  }
  next();
}


// ─── PHONE LINES ───
router.get('/api/phone-lines', jwtOrApiKey, async (req, res) => {
  try {
    const [lines] = await req.db.query(
      `SELECT id, phone_number, display_name, provider
       FROM phone_lines
       WHERE active = 1
       ORDER BY display_name DESC`
    );
    res.json({ status: 'success', lines });
  } catch (err) {
    console.error('GET /api/phone-lines error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch phone lines' });
  }
});


// ─── EMAIL FROM ADDRESSES ───
router.get('/api/email-from', jwtOrApiKey, async (req, res) => {
  try {
    const [emails] = await req.db.query(
      // bulk_ok rows (marketing transport, YisraMail T1 §5.2) are no sender.
      `SELECT id, email, from_name, provider
       FROM email_credentials
       WHERE bulk_ok = 0
       ORDER BY id --from_name, email`
    );
    res.json({ status: 'success', emails });
  } catch (err) {
    console.error('GET /api/email-from error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch email addresses' });
  }
});



// ─── EMAIL SENDERS THIS USER MAY SEND FROM ───
// What the direct-send pickers offer (public/js/emailSendable.js): open senders
// and those of the mailboxes the caller has Send on. Every list an automation,
// brand or settings editor reads stays whole (/api/email-from, firm-data).
router.get('/api/email-senders/sendable', jwtOrApiKey, requireJwt, async (req, res) => {
  try {
    res.json({ status: 'success', senders: await mbx.listEmailSendable(req.db, req.auth.userId) });
  } catch (err) {
    console.error('GET /api/email-senders/sendable error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch email senders' });
  }
});


// ─── COMPOSE DOCUMENT REQUEST MESSAGE ───
// Takes the raw checkbox selections and assembles a coherent message.
// Returns { sms, email_text, email_html, checklist_items }
router.post('/api/compose-docs-message', jwtOrApiKey, async (req, res) => {
  try {
    const {
      docs = [],            // array of { value, extra? } or plain strings
      income_from = '',     // month name, e.g. "January"
      spouse_income_from = '',
      tax_federal = [],     // array of year strings: ["2023","2024"]
      tax_state = [],       // array of year strings
      irs_years = [],       // array of year strings
      bank_from = '',       // month name
      banks = [],           // array of bank names
      property_address = '',// address for property deed
      other_docs_text = '', // free text for "Other Documents"
      send_docs_to = '',    // 'portal' | 'pdf' | '' (none)
      case_id = '',         // for portal link
    } = req.body;

    // Validation warnings (items checked but sub-selection empty)
    const warnings = [];

    // Process each doc item, expanding sub-selections
    const items = [];

    for (const doc of docs) {
      if (doc.includes('pay stubs / proof of all income') && !doc.includes("spouse")) {
        items.push(`PDF copies of pay stubs / proof of all income — from ${income_from || '___'} to present`);

      } else if (doc.includes("spouse's pay stubs")) {
        items.push(`PDF copies of your spouse's pay stubs / proof of all income — from ${spouse_income_from || income_from || '___'} to present`);

      } else if (doc.includes('Tax Returns')) {
        const parts = [];
        if (tax_federal.length) parts.push(`Federal tax returns for ${joinYears(tax_federal)}`);
        if (tax_state.length)   parts.push(`State tax returns for ${joinYears(tax_state)}`);
        if (parts.length) {
          items.push(parts.join(' and '));
        } else {
          warnings.push('Tax Returns checked but no years selected');
        }

      } else if (doc.includes('IRS.GOV')) {
        if (irs_years.length) {
          items.push(`PDF copies of documents from IRS.GOV (including "Wage and Income Transcripts", "Tax Return Transcripts", and "Account Transcripts") ${forYears(irs_years)}`);
        } else {
          warnings.push('IRS.GOV checked but no years selected');
        }

      } else if (doc.includes('bank statements')) {
        if (banks.length) {
          const bankList = formatList(banks);
          items.push(`PDF copies of bank statements from ${bank_from || '___'} to the present from ${bankList}`);
        } else {
          warnings.push('Bank statements checked but no banks selected');
        }

      } else if (doc.includes('Property Deed')) {
        items.push(`PDF copy of the deed to your real estate${property_address ? ` at ${property_address}` : ''}`);

      } else if (doc.includes('Other Documents') && other_docs_text) {
        items.push(other_docs_text.trim());

      } else if (doc.includes('Other Documents') && !other_docs_text) {
        warnings.push('Other Documents checked but no description provided');

      } else {
        items.push(doc.trim());
      }
    }

    // Whose message it is: the firm's, or the brand's of the case it is about
    // (lib/docsEmail) - the address documents are emailed to, and the host of
    // the upload link. A brand with no address gets no "send to" address,
    // never the firm's.
    const contact = await require('../lib/docsEmail').docsContact(req.db, case_id);   // lazy require (convention)
    const docsEmail = contact.email;
    const appUrl = contact.base;
    const portalLink = case_id ? `${appUrl}/docReq?case=${case_id}` : '';
    const portalText = portalLink || appUrl.replace(/^https?:\/\//, '') + '/docReq';
    if (contact.unread) warnings.push('This case\'s brand could not be read - the message carries the firm\'s documents address and link. Check it before sending');
    if (!docsEmail && send_docs_to === 'pdf') warnings.push('This case\'s brand has no documents email or email - the message names no address to send the PDFs to');
    // No address for the app at all (lib/docsEmail gives '' - a tenant with no
    // app_url): there is no upload page to point at. The portal sentence is
    // left out, never written as a link with no host.
    const noPortal = !appUrl && send_docs_to === 'portal';
    if (noPortal) warnings.push('The app has no address set (app_url) - the message carries no upload link');

    // The instruction, as plain text (SMS and the email's text part) and as HTML.
    let sendDocsText = '';
    let sendDocsHtml = '';
    if (noPortal) {
      if (docsEmail) {
        sendDocsText = `\n\nPlease send the requested documents to ${docsEmail}. Thanks!`;
        sendDocsHtml = `<p><strong>Please send the requested documents to ${escapeHtml(docsEmail)}. Thanks!</strong></p>`;
      }
    } else if (send_docs_to === 'portal') {
      const linkHtml = portalLink
        ? `<a href="${escapeHtml(portalLink)}">secure document upload portal</a>`
        : 'secure document upload portal';
      if (docsEmail) {
        sendDocsText = `\n\nPlease send the requested documents to ${docsEmail} or use our secure document upload portal at ${portalText} . Thanks!`;
        sendDocsHtml = `<p><strong>Please send the requested documents to ${escapeHtml(docsEmail)} or use our ${linkHtml}. Thanks!</strong></p>`;
      } else {
        sendDocsText = `\n\nPlease use our secure document upload portal at ${portalText} to send the requested documents. Thanks!`;
        sendDocsHtml = `<p><strong>Please use our ${linkHtml} to send the requested documents. Thanks!</strong></p>`;
      }
    } else if (send_docs_to === 'pdf' && docsEmail) {
      sendDocsText = `\n\nPlease send the .PDF documents to ${docsEmail}.`;
      sendDocsHtml = `<p><strong>Please send the .PDF documents to ${escapeHtml(docsEmail)}.</strong></p>`;
    }

    // Build SMS text — docs instruction on a separate line
    const bulletList = items.map(item => `• ${item}`).join('\n');
    const smsText = `HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n${bulletList}` + sendDocsText;

    const emailHtml = `<h3>Homework Assignment</h3>
<p>We need the following documents:</p>
<ul>
${items.map(item => `  <li>${escapeHtml(item)}</li>`).join('\n')}
</ul>
${sendDocsHtml}`;

    const emailText = `Homework Assignment\n\nWe need the following documents:\n\n${bulletList}` + sendDocsText;

    res.json({
      status: 'success',
      sms: smsText,
      email_text: emailText,
      email_html: emailHtml,
      checklist_items: items,
      warnings,
    });

  } catch (err) {
    console.error('POST /api/compose-docs-message error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to compose message' });
  }
});


// ─── Helpers ───

function joinYears(years) {
  if (years.length === 0) return '';
  if (years.length === 1) return years[0];
  return years.slice(0, -1).join(', ') + ' and ' + years[years.length - 1];
}

function forYears(years) {
  if (years.length === 0) return '';
  if (years.length === 1) return `for the year ${years[0]}`;
  return `for the years ${joinYears(years)}`;
}

function formatList(items) {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  return items.slice(0, -1).join(', ') + ' & ' + items[items.length - 1];
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}


module.exports = router;