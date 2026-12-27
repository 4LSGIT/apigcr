// lib/caseTypeVocab.js
//
/**
 * The firm's case types, read on the server: the names in the `fe-case_types`
 * setting ({ Type: [Subtype, ...] }, edited in YisraCase Config, Types &
 * Subtypes). It is the same row every create dialog and the booking-view
 * editor's picker are built from (public/scripts.js getCaseTypeMap), so a
 * server check against it agrees with what the page offered.
 *
 *   names(db)            the type names, in the setting's order; [] when the
 *                        row is absent, blank or not a JSON object
 *   canonical(db, raw)   the stored spelling of the type `raw` names (trimmed,
 *                        letter case ignored), or null when the firm has none
 *
 * No copy is kept: one indexed read per call, at a view save and at a booking
 * of a view that asks for a case. A read that fails throws — the caller
 * decides what a type it could not check means, and both callers refuse.
 *
 * The pages fall back to a built-in list when the row is absent
 * (CASE_TYPE_MAP_DEFAULT); this does not: an absent row is "no types", and a
 * view naming one is refused with that reason.
 */
'use strict';

const { getSetting } = require('../services/settingsService');

const KEY = 'fe-case_types';

async function names(db) {
  const raw = await getSetting(db, KEY);
  if (raw == null || String(raw).trim() === '') return [];
  let map;
  try { map = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return []; }
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.keys(map).map((k) => String(k).trim()).filter(Boolean);
}

async function canonical(db, raw) {
  if (typeof raw !== 'string') return null;
  const want = raw.trim().toLowerCase();
  if (!want) return null;
  const all = await names(db);
  return all.find((n) => n.toLowerCase() === want) || null;
}

module.exports = { names, canonical, KEY };
