// routes/api.mailProvider.js
//
/**
 * What exists at the mail provider — the panel under Admin → Mailboxes — and
 * "Add to YisraCase", its one write.
 *
 *   GET /api/mail-provider                  → {status, provider: null}   none is set up
 *                                             {status, provider, domains}
 *   GET /api/mail-provider/domains/:domain  → {status, domain, checks, mailboxes, aliases, missing}
 *   POST /api/mail-provider/domains/:domain/mailboxes/:local/add   (empty body)
 *                                           → {status, mailbox: {id, address, label}, did: [sentence…]}
 *                                             refused or failed: {status, message, done: […], not_done: […]}
 * Shapes and rules: services/mailProviderViewService.js for the two reads, which
 * write nothing; services/mailboxLoginService.js addProviderMailbox for the POST.
 *
 * SUPERUSER ONLY, read from the users row like the SU-only reads of
 * routes/api.mailboxes.js, whose gates this file borrows: a signed-in person
 * (an API key is refused), no step-up for a read, and not under View-as — the
 * panel shows every address on the account. Closed to Casey and to connected
 * AI apps for the same reason (lib/caseySensitivity.js NEVER_AUTO_GET).
 * The POST has the same gates plus the step-up, as POST
 * /api/mailboxes/:id/provider-login has, and its own limiter; it is
 * NEVER_PROPOSABLE. Order: session, no API key, no View-as, the address's shape
 * (text, before any query of ours), superuser, step-up, empty body, limiter.
 */
'use strict';

const express = require('express');
const router = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const { makeLimiter, tenantKey } = require('../lib/rateLimiter');
const { isSuperuser } = require('../services/mailboxService');
const view = require('../services/mailProviderViewService');
const { addProviderMailbox, providerAddress } = require('../services/mailboxLoginService');
const {
  requireJwt, refusedViewAs, sendError, isElevated, rejectNoElevation, reqMeta,
} = require('./api.mailboxes').gates;

// Both reads together, per person: each one calls the provider. Per instance, best effort.
const WINDOW_MS = 5 * 60 * 1000;
const MAX = 30;
let readLimited = makeLimiter(WINDOW_MS, MAX);
// Adding a mailbox, per person: each press makes a login at the provider.
const ADD_MAX = 10;
let addLimited = makeLimiter(WINDOW_MS, ADD_MAX);

const NOT_AS_SOMEONE_ELSE = 'What exists at the mail provider is not shown while you are viewing as someone else. Sign in as yourself.';
const NOT_ADDED_AS_SOMEONE_ELSE = 'A mailbox cannot be added while you are viewing as someone else. Sign in as yourself.';

/** May this caller read the panel now? Sends the 4xx itself; true = refused. */
async function refused(req, res) {
  if (refusedViewAs(req, res, NOT_AS_SOMEONE_ELSE)) return true;
  if (!(await isSuperuser(req.db, req.auth.userId))) {
    res.status(403).json({ status: 'error', message: 'Superuser access required' });
    return true;
  }
  if (readLimited(tenantKey(req, `u${req.auth.userId}`))) {
    res.status(429).json({ status: 'error', message: 'Too many looks at the mail provider. Wait five minutes and try again.' });
    return true;
  }
  return false;
}

router.get('/api/mail-provider', jwtOrApiKey, requireJwt, async (req, res) => {
  try {
    if (await refused(req, res)) return;
    res.json({ status: 'success', ...(await view.overview(req.db) || { provider: null }) });
  } catch (err) {
    sendError(res, 'GET /api/mail-provider', err);
  }
});

router.get('/api/mail-provider/domains/:domain', jwtOrApiKey, requireJwt, async (req, res) => {
  try {
    if (await refused(req, res)) return;
    res.json({ status: 'success', ...(await view.domainView(req.db, req.params.domain)) });
  } catch (err) {
    sendError(res, 'GET /api/mail-provider/domains/:domain', err);
  }
});

router.post('/api/mail-provider/domains/:domain/mailboxes/:local/add', jwtOrApiKey, requireJwt, async (req, res) => {
  try {
    if (refusedViewAs(req, res, NOT_ADDED_AS_SOMEONE_ELSE)) return;
    const at = providerAddress(req.params);
    if (!(await isSuperuser(req.db, req.auth.userId))) {
      return res.status(403).json({ status: 'error', message: 'Superuser access required' });
    }
    if (!isElevated(req)) return rejectNoElevation(req, res);
    const body = req.body == null ? {} : req.body;
    if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
      return res.status(400).json({ status: 'error', message: 'this call takes no fields' });
    }
    if (addLimited(tenantKey(req, `u${req.auth.userId}`))) {
      return res.status(429).json({ status: 'error', message: 'Too many mailboxes added in a short time. Wait five minutes and try again.' });
    }
    res.json({ status: 'success', ...(await addProviderMailbox(req.db, at, reqMeta(req))) });
  } catch (err) {
    if (err && Array.isArray(err.done)) {   // a press that ran: what it did and did not do
      return res.status(err.status).json({ status: 'error', message: err.message, done: err.done, not_done: err.not_done });
    }
    sendError(res, 'POST /api/mail-provider/domains/:domain/mailboxes/:local/add', err);
  }
});

// Test hooks: a fresh window, so tests do not share one.
router._resetReadRateLimit = () => { readLimited = makeLimiter(WINDOW_MS, MAX); };
router._resetAddRateLimit = () => { addLimited = makeLimiter(WINDOW_MS, ADD_MAX); };

module.exports = router;
