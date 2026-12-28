// routes/auth.login.js
//
const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const tokenTenant = require("../lib/tokenTenant");
const { personWithHash } = require("../lib/userSecrets");
const userKind = require("../lib/userKind");
const rateLimit = require("express-rate-limit");
const router = express.Router();

// 10 attempts per IP per 15 minutes — brute-force protection
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,//for now very large, change to 10 in production
  message: { error: "Too many login attempts. Please try again in 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});


/*
POST /login
Body: { username, password }

Returns:
{ token }
*/
router.post("/login", loginLimiter, async (req, res) => {
  const { username, password } = req.body;

  // TEXT only: mysql2 writes an array parameter as a bare list, so `[0]` would
  // be compared to the username column as the number 0 (routes/auth.password.js).
  if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
    return res.status(400).json({ error: "Missing credentials" });
  }

  try {
    // Fetch user by username, with their hash (lib/userSecrets.js)
    const user = await personWithHash(req.db, { username }, ["user", "username", "user_type", "user_auth", "roles", "password_version"]);

    if (!user) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    // An AI user never signs in (lib/userKind.js): asked here by kind, and
    // personWithHash hands back no hash for one whatever is stored.
    if (userKind.isAi(user) || !user.password_hash) {
      return res.status(403).json({ error: "Account not enabled for login" });
    }

    // Check password
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok || !user.user_auth.startsWith("authorized")) {
      return res.status(401).json({ error: "Invalid credentials" });
    }

    // Issue 24-hour JWT
    const token = jwt.sign(
      tokenTenant.stamp({
        sub: user.user,           // primary key
        username: user.username,
        user_type: user.user_type,
        user_auth: user.user_auth,
        // Portal Slice 1: staff audience + roles. Portal tokens carry
        // aud:"contact" and NO user_auth — the two token families are
        // mutually rejectable. users.roles is a SET column; mysql2 returns
        // it as a comma-joined string.
        aud: "staff",
        roles: (user.roles || "").split(",").filter(Boolean),
        ver: parseInt(process.env.JWT_VERSION || 1), // optional global logout
        // Which password this sign-in was checked against: users.password_version, read in the
        // SAME statement as the hash above. The AI-app consent requires it to be the current one
        // (services/mcpOauthTokens.approveRequest) — a time would not do: this token is signed
        // after the compare, so a sign-in racing a password change would carry a later time.
        pwv: Number(user.password_version) || 0
      }, tokenTenant.ofRequest(req)),   // T6: the tenant this login belongs to
      process.env.JWT_SECRET,
      { expiresIn: "24h" }
      //{ expiresIn: "1m" }
    );

    res.json({ token });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ error: "Login failed" });
  }
});

module.exports = router;
