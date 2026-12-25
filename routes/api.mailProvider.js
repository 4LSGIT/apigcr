// routes/api.mailProvider.js
//
/**
 * What exists at the mail provider — the read-only panel under Admin → Mailboxes.
 *
 *   GET /api/mail-provider                  → {status, provider: null}   none is set up
 *                                             {status, provider, domains}
 *   GET /api/mail-provider/domains/:domain  → {status, domain, checks, mailboxes, aliases, missing}
 * Shapes and rules: services/mailProviderViewService.js. Nothing here writes.
 *
 * SUPERUSER ONLY, read from the users row like the SU-only reads of
 * routes/api.mailboxes.js, whose gates this file borrows: a signed-in person
 * (an API key is refused), no step-up for a read, and not under View-as — the
 * panel shows every address on the account. Closed to Casey and to connected
 * AI apps for the same reason (lib/caseySensitivity.js NEVER_AUTO_GET).
 */
'use strict';

const express = require('express');
const router = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const { makeLimiter, tenantKey } = require('../lib/rateLimiter');
const { isSuperuser } = require('../services/mailboxService');
const view = require('../services/mailProviderViewService');
const { requireJwt, refusedViewAs, sendError } = require('./api.mailboxes').gates;

// Both reads together, per person: each one calls the provider. Per instance, best effort.
const WINDOW_MS = 5 * 60 * 1000;
const MAX = 30;
let readLimited = makeLimiter(WINDOW_MS, MAX);

const NOT_AS_SOMEONE_ELSE = 'What exists at the mail provider is not shown while you are viewing as someone else. Sign in as yourself.';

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

// Test hook: a fresh window, so tests do not share one.
router._resetReadRateLimit = () => { readLimited = makeLimiter(WINDOW_MS, MAX); };

module.exports = router;
