// routes/api.intake.petition.js
//
// POST /api/intake/petition — the HTTP door to services/petitionIntakeService.js
// (input, outcomes and matching rules are documented there). The "Court:
// Voluntary Petition" workflow reaches the same service through the
// intake_petition function.

const express = require("express");
const router = express.Router();
const jwtOrApiKey = require("../lib/auth.jwtOrApiKey");
const { processPetition } = require("../services/petitionIntakeService");

router.post("/api/intake/petition", jwtOrApiKey, async (req, res) => {
  try {
    const { httpStatus, body } = await processPetition(req.db, req.body || {});
    res.status(httpStatus).json(body);
  } catch (err) {
    console.error("POST /api/intake/petition error:", err);
    res.status(500).json({ status: "error", message: "Failed to process petition" });
  }
});

module.exports = router;
