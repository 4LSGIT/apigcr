/** Reads ref/migrations/2026-12-23_payment_failed.console.js: its definition, and a runner for the script itself. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '../../ref/migrations/2026-12-23_payment_failed.console.js'), 'utf8');
const cut = (a, b) => {
  const i = SRC.indexOf(a), j = SRC.indexOf(b);
  if (i < 0 || j < i) throw new Error('definition markers moved');
  return SRC.slice(i, j);
};
const definition = () => new Function(`${cut('// ── DEFINITION', '// ── END DEFINITION')}\nreturn { NAME, CODE, CONTACT_CODE, buildSteps };`)();

/** An invented Clio failure email: placeholder name, id and amounts (this repo is public). */
const email = ({ name = 'Dana Q. Sample', clioId = '9000000001', amount = '$1,098.00', date = 'Dec 21, 2026 12:06pm EST', result = 'failed' } = {}) => ({
  subject: result === 'failed' ? `[Attention] Payment plan installment for ${name} failed` : `Payment plan installment submitted for ${name}`,
  text: `Payment failed\r\n\r\nWe were unable to process this installment.\r\n\r\n====\r\n\r\nPayment information\r\n\r\nName ${name}\r\nBalance before payment $2,535.00\r\nMethod Visa ending in 0000\r\nDate ${date}\r\n\r\n====\r\n\r\nTotal failed payment: ${amount}\r\n\r\n`,
  html: `<table><tr><td><a target="_blank" href="https://app.clio.com/nc#/contacts/${clioId}">${name}</a></td></tr></table>`,
});

/** Runs the real script against `apiSend`; edits are [from, to] pairs, each anchored exactly once. */
async function runScript({ apiSend, edits }) {
  let src = SRC;
  for (const [from, to] of edits) {
    if (src.split(from).length !== 2) throw new Error('anchor not found exactly once: ' + from);
    src = src.replace(from, () => to);
  }
  const lines = [];
  const log = (...x) => lines.push(x.map((y) => (typeof y === 'string' ? y : JSON.stringify(y))).join(' '));
  try {
    await vm.runInNewContext(src.slice(src.indexOf('(async () =>')).trim().replace(/;$/, ''), { apiSend, console: { log, error: log }, Date, Intl });
  } catch (e) { lines.push('threw ' + e.message); }
  return lines;
}
module.exports = { SRC, definition, email, runScript };
