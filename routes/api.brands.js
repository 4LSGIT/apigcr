// routes/api.brands.js
//
/**
 * Brands — staff API over services/brandService (ref/BRANDS_DESIGN.md).
 *
 *   GET   /api/brands       — every brand, active first (any staff: the
 *                             booking-view editor's brand picker reads it)
 *   GET   /api/brands/:id   — one brand (any staff)
 *   POST  /api/brands       — create            (firm.settings)
 *   PATCH /api/brands/:id   — partial update    (firm.settings)
 *
 * Writes need firm.settings — the capability that edits the firm identity and
 * senders a brand overrides (YisraCase Config → Firm). There is no DELETE: a
 * brand is retired with PATCH {active:0} (brandService header).
 *
 * `brands` is not a sync-bus entity — no yc-sync matcher.
 *
 * Auto-mounts via the routes/ scan in server.js.
 */

'use strict';

const express = require('express');
const router  = express.Router();

const requireAuth  = require('../lib/auth.requireAuth');
const brandService = require('../services/brandService');

const staff        = requireAuth({ audience: 'staff' });
const firmSettings = requireAuth({ audience: 'staff', can: 'firm.settings' });

function fail(res, label, err) {
  if (err && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ status: 'error', message: err.message });
  }
  console.error(`${label} error:`, err);
  return res.status(500).json({ status: 'error', message: 'Could not complete the request.' });
}

router.get('/api/brands', staff, async (req, res) => {
  try {
    res.json({ status: 'success', brands: await brandService.list(req.db) });
  } catch (err) { fail(res, 'GET /api/brands', err); }
});

router.get('/api/brands/:id', staff, async (req, res) => {
  try {
    const brand = await brandService.get(req.db, req.params.id);
    if (!brand) return res.status(404).json({ status: 'error', message: 'Brand not found.' });
    res.json({ status: 'success', brand });
  } catch (err) { fail(res, 'GET /api/brands/:id', err); }
});

router.post('/api/brands', firmSettings, async (req, res) => {
  try {
    const brand = await brandService.create(req.db, req.body, req.auth && req.auth.userId);
    res.json({ status: 'success', brand });
  } catch (err) { fail(res, 'POST /api/brands', err); }
});

router.patch('/api/brands/:id', firmSettings, async (req, res) => {
  try {
    const brand = await brandService.update(req.db, req.params.id, req.body, req.auth && req.auth.userId);
    res.json({ status: 'success', brand });
  } catch (err) { fail(res, 'PATCH /api/brands/:id', err); }
});

module.exports = router;
