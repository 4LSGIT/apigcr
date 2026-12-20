// tests/jest.setup.js
//
// Central test-environment seeding — runs before every test file (see
// jest.config.js setupFiles). Purpose: several prod modules deliberately
// FAIL FAST at require() when critical env is missing (credentialCrypto).
// That's correct in prod — a misconfigured instance
// should crash at boot, loudly — but in tests it's noise: the suite verifies
// code, not Cloud Run's env. Dummies satisfy the load-time checks; nothing
// here performs network or crypto operations against real services.
//
// Individual test files may still seed these themselves (harmless
// redundancy that keeps them self-documenting); this file is the guarantee.
//
// If a NEW module adds a fail-fast env check, add its var here — the
// moduleLoad smoke suite will fail with a clear message until you do.

// The last-resort alert webhook (lib/alertLastResort.js) is a REAL third-party
// URL in a developer's .env, and some suites load server.js, whose
// dotenv.config() would copy it in. dotenv never overwrites a key that is
// already present, so an empty value here keeps every suite inert; a test of
// the webhook sets its own fake URL (tests/alertLastResort.test.js pins this).
process.env.ALERT_LAST_RESORT_URL = '';

if (!process.env.CREDENTIALS_ENCRYPTION_KEY) {
  process.env.CREDENTIALS_ENCRYPTION_KEY =
    require('crypto').randomBytes(32).toString('base64');
}
