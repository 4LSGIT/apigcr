// routes/api.billing.js
//
/**
 * routes/api.billing.js — what a case's billing says (billing arc, B1c).
 *
 * GET /api/cases/:id/billing — { status:'success', billing: { case_id, totals,
 *                              invoices, charges, payments, imported } }
 *                              (services/billing/reader.js). Read-only.
 *
 * GET /api/billing/receivables?case_field=&contact_field= — TEMPORARY: every case
 *                              and payer with billing and what is owed, most owed
 *                              first ({ rows, totals, imported }).
 *
 * Auto-mounted from routes/. jwtOrApiKey, as every sibling case read. A case
 * that does not exist is 404; one with no billing is 200 with empty lists.
 */

'use strict';

const express = require('express');
const router = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const reader = require('../services/billing/reader');

router.get('/api/cases/:id/billing', jwtOrApiKey, async (req, res) => {
  try {
    res.json({ status: 'success', billing: await reader.caseBilling(req.db, req.params.id) });
  } catch (err) {
    if (err && err.status === 404) return res.status(404).json({ status: 'error', message: err.message });
    console.error('[api.billing] caseBilling error:', err);
    res.status(500).json({ status: 'error', message: 'Billing is unavailable' });
  }
});

// TEMPORARY (ref/plans.md, billing arc): who owes, across cases — for the page
// public/billingTemp.html, until the real billing pages exist. `case_field` /
// `contact_field` name a custom field to show beside each row.
router.get('/api/billing/receivables', jwtOrApiKey, async (req, res) => {
  try {
    const one = (v) => (v === undefined || v === '' ? null : v);   // a repeated parameter arrives as an array: the reader refuses it
    const out = await reader.receivables(req.db, { caseField: one(req.query.case_field), contactField: one(req.query.contact_field) });
    res.json({ status: 'success', ...out });
  } catch (err) {
    if (err && err.status === 400) return res.status(400).json({ status: 'error', message: err.message });
    console.error('[api.billing] receivables error:', err);
    res.status(500).json({ status: 'error', message: 'Billing is unavailable' });
  }
});

module.exports = router;
