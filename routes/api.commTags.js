// routes/api.commTags.js
//
/**
 * The firm's shared list of conversation tags (services/commTagService.js).
 *
 *   GET  /api/comm-tags    {tags: [{id, name, colour}], colours: [key…]}
 *   POST /api/comm-tags    {name, colour} → 201 {tag}. 400 a name that is not 1–30
 *                          characters of plain text or a colour not in the palette;
 *                          409 the name is there (any letter case), or the list is full;
 *                          429 too many from this person
 *
 * Any signed-in staff member; an x-api-key caller gets 403. Nothing renames or
 * removes a tag yet (ref/plans.md). Putting a tag ON a conversation belongs to
 * the conversation: /api/mail/messages/:id/tags in routes/api.mail.js.
 */
'use strict';

const express = require('express');
const router = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const { makeLimiter, tenantKey } = require('../lib/rateLimiter');
const tags = require('../services/commTagService');

const CREATE_WINDOW_MS = 10 * 60 * 1000;
const CREATE_MAX = 20;
let createLimited = makeLimiter(CREATE_WINDOW_MS, CREATE_MAX);

function sendError(res, label, err) {
  const status = Number.isInteger(err && err.status) ? err.status : 500;
  if (status >= 500) console.error(`[commTags] ${label} error:`, err && err.code ? err.code : '', err && err.message);
  res.status(status).json({ status: 'error', message: status < 500 ? err.message : 'Tag request failed' });
}

function requireJwt(req, res, next) {
  if (!req.auth || req.auth.type !== 'jwt' || req.auth.userId == null) {
    return res.status(403).json({ status: 'error', message: 'Tags require a signed-in user' });
  }
  next();
}
const guard = [jwtOrApiKey, requireJwt];

router.get('/api/comm-tags', ...guard, async (req, res) => {
  try {
    res.json({ status: 'success', tags: await tags.listTags(req.db), colours: tags.PALETTE });
  } catch (err) { sendError(res, 'GET /api/comm-tags', err); }
});

router.post('/api/comm-tags', ...guard, async (req, res) => {
  try {
    if (createLimited(tenantKey(req, `u${req.auth.userId}`))) {
      return res.status(429).json({ status: 'error', message: 'Too many new tags in a short time. Try again in a few minutes.' });
    }
    res.status(201).json({ status: 'success', tag: await tags.createTag(req.db, req.auth.userId, req.body) });
  } catch (err) { sendError(res, 'POST /api/comm-tags', err); }
});

module.exports = router;
module.exports._resetCreateLimit = () => { createLimited = makeLimiter(CREATE_WINDOW_MS, CREATE_MAX); };
