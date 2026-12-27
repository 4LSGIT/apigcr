// lib/codeRunSettings.js
//
// The settings the settings route refuses to a SEALED code run (snippet box; ref/MCP_OAUTH_DESIGN.md §13.4).
//
// A run changes an ordinary firm setting on its user's own authority, with no
// question (lib/codeRunRules.js kind `settings`). The settings here are the
// ones that guard AI connections, Casey and code, and the ones that decide
// where and whether IT is told. routes/api.appSettings.js asks refused(key)
// for every write a run makes there (PUT, restore, and the POST whose key is
// in the body) and answers 403. A request that is not a run is not looked at
// here; the route's own rules decide it, as before.
//
// What this is: a refusal by ONE route. It is not a statement that a run can
// never change these values. The database console writes any row; a run is
// asked before each console request and the console needs its user's
// password (ref/MCP_OAUTH_DESIGN.md §13.4).
//
// Most of these keys are refused to everyone by the settings route already
// (console posture, secrets, retired keys). They are listed all the same:
// this list is about a run, and it must hold if a key's posture changes.
//
// A key is judged in the spelling MySQL compares it in: app_settings.key is
// utf8mb4_general_ci PAD SPACE, so case and trailing spaces are ignored
// (lib/settingsRegistry.js registeredSpelling). Anything that is not text, or
// that is not a plain key after that folding, is refused: a spelling this
// module cannot read is never guessed at.
//
// Growing the list is a one-line change here and in tests/codeRunSettings.test.js,
// which pins both lists and walks the registry.
'use strict';

// Every key that starts with one of these, registered or not.
const PREFIXES = Object.freeze([
  'mcp_',          // AI connections: sign-in, return addresses, hosts, the sending address and recipients, the snippet switch
  'casey_',        // Casey: her models, web lookup and its rules, her read of filed code
  'front_door_',   // the front door's mode and secrets
  'custom_code_',  // where a workflow code step runs
  'alert_',        // who gets system alerts, from where, at what severity, how often
]);

// Single keys.
const KEYS = Object.freeze([
  'email_it',                        // where IT notices go
  'email_domains',                   // the firm's own domains: an AI connection may email any address on them
  'assistant_ai_monthly_cap_cents',  // Casey's monthly limit; at the limit she reads no filed code
  'operator_access',                 // the firm's consent to operator support access
  'sms_staff_from',                  // the line a critical alert is texted from
  'app_url',                         // this app's own address: every generated link and sign-in return
]);

// A registered key, and any key POST /api/app-settings would create, is in this alphabet once folded.
const PLAIN_RE = /^[a-z0-9][a-z0-9_-]{0,99}$/;

const MESSAGE = 'Code that is running cannot change this setting.';

/** The key as MySQL compares it, or null when it is not text or not a plain key. */
function fold(key) {
  if (typeof key !== 'string') return null;
  const k = key.toLowerCase().replace(/ +$/, '');
  return PLAIN_RE.test(k) ? k : null;
}

/** true = a sealed run may not write this key. Fails closed: not text, or not a plain key, is refused. */
function refused(key) {
  const k = fold(key);
  if (k === null) return true;
  return PREFIXES.some((p) => k.startsWith(p)) || KEYS.includes(k);
}

module.exports = { PREFIXES, KEYS, MESSAGE, fold, refused };
