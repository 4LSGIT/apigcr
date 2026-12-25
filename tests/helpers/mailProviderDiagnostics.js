// tests/helpers/mailProviderDiagnostics.js
//
/**
 * The mail provider's answers to GET domains/<name>/diagnostics, beside
 * tests/fixtures/mailProviderPanel.capture.json (same keys, same {status, body}).
 *
 *   ok        REAL: the body captured 2026-12-25, given to every domain of the capture
 *   INVENTED  NOT real. A failing answer has never been seen; these are guesses at
 *             its shape, to pin that whatever is not 'ok' counts as failing, and that an
 *             answer without checks is no answer
 */
'use strict';

const CAPTURE = require('../fixtures/mailProviderPanel.capture.json');

const CHECKS = Object.freeze({ verify: 'ok', nameservers: 'ok', spf: 'ok', mx: 'ok', dkim: 'ok' });
const said = (body) => ({ status: 200, body });

module.exports = {
  ok: Object.fromEntries(CAPTURE.domains.body.domains.map((d) => [`domains/${d.name}/diagnostics`, said({ status: 'ok', checks: { ...CHECKS } })])),
  INVENTED: {
    failing: said({ status: 'error', checks: { ...CHECKS, spf: 'record not found' } }),
    noChecks: said({ status: 'ok' }),
    emptyChecks: said({ status: 'ok', checks: {} }),
    notAnObject: said('ok'),
  },
};
