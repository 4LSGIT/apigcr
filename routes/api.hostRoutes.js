// routes/api.hostRoutes.js
//
/**
 * Addresses API — CRUD for `host_routes` (hosts-routes S2).
 *
 * An address binds host + path on one of the firm's public hosts to a page,
 * a booking view, a form or a short link. The rules a row must meet, and the
 * serving, are services/hostRouteService.js and routes/pageLanding.js.
 *
 * Gate: jwtOrApiKey — the same as /api/pages (Fred, 2026-12-07).
 *
 *   GET    /api/host-routes        → { routes, hosts, host_rows }   hosts = the registered
 *                                    public hosts, primary first (for a picker)
 *   POST   /api/host-routes        { host, path?, kind, target, mode?, src_tag?, is_site?, active? }
 *   PATCH  /api/host-routes/:id    any subset
 *   DELETE /api/host-routes/:id
 *
 * 400 = a rule refused the row (message says which); 409 = the address
 * (host + path) is already taken. Error shape: { status:'error', message }.
 *
 * Sync bus: host_routes is not a bus-watched entity — no matcher.
 * Auto-mounts via the routes/ scan in server.js.
 */
'use strict';

const express = require('express');
const router = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const hostRouteService = require('../services/hostRouteService');

const errBody = (message) => ({ status: 'error', message });
const userId = (req) => (req.auth && req.auth.userId != null ? req.auth.userId : null);
const ID_RE = /^[1-9][0-9]{0,9}$/;

function fail(res, err, what) {
  if (err.code === 'ER_DUP_ENTRY') return res.status(409).json(errBody('That address is already in use'));
  if (err.status === 400) return res.status(400).json(errBody(err.message));
  console.error(`${what} error:`, err);
  return res.status(500).json(errBody('Failed to save the address'));
}

router.get('/api/host-routes', jwtOrApiKey, async (req, res) => {
  try {
    const routes = await hostRouteService.list(req.db);
    res.json({ status: 'success', routes, hosts: hostRouteService.publicHosts(), host_rows: hostRouteService.publicHostRows() });
  } catch (err) {
    console.error('GET /api/host-routes error:', err);
    res.status(500).json(errBody('Failed to list addresses'));
  }
});

router.post('/api/host-routes', jwtOrApiKey, async (req, res) => {
  try {
    const route = await hostRouteService.create(req.db, req.body || {}, userId(req));
    res.json({ status: 'success', route });
  } catch (err) {
    fail(res, err, 'POST /api/host-routes');
  }
});

router.patch('/api/host-routes/:id', jwtOrApiKey, async (req, res) => {
  try {
    if (!ID_RE.test(req.params.id)) return res.status(404).json(errBody('Address not found'));
    const route = await hostRouteService.update(req.db, Number(req.params.id), req.body || {}, userId(req));
    if (!route) return res.status(404).json(errBody('Address not found'));
    res.json({ status: 'success', route });
  } catch (err) {
    fail(res, err, 'PATCH /api/host-routes/:id');
  }
});

router.delete('/api/host-routes/:id', jwtOrApiKey, async (req, res) => {
  try {
    if (!ID_RE.test(req.params.id)) return res.status(404).json(errBody('Address not found'));
    const ok = await hostRouteService.remove(req.db, Number(req.params.id));
    if (!ok) return res.status(404).json(errBody('Address not found'));
    res.json({ status: 'success' });
  } catch (err) {
    console.error('DELETE /api/host-routes/:id error:', err);
    res.status(500).json(errBody('Failed to delete the address'));
  }
});

module.exports = router;
