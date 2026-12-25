// services/mcpOauthSweep.js
//
// MCP OAuth P1a-4 — the daily cleanup of dead token rows
// (ref/MCP_OAUTH_DESIGN.md §12). Run by the recurring job "MCP OAuth Sweep"
// (internal function mcp_oauth_sweep, seeded by scripts/mcpOauthP1a4Migrate.js).
//
// WHAT MAY GO, and nothing else:
//   1. ciphertext past its use: the pair kept on a spent refresh row is usable
//      for 60 seconds; a client that never came back left it at rest. Cleared
//      (the row stays) an hour after its window.
//   2. access tokens a day past their expiry. One thing changes: /oauth/revoke
//      does not look at expiry, so a client disconnecting with ONLY an expired
//      access token ends its grant before the sweep and nothing after (it is
//      then an unknown token; the answer is 200 either way). Clients revoke
//      with the refresh token; accepted (§12).
//   3. codes never exchanged, a day past their expiry — the same.
//   4. every token of a grant revoked more than 30 days ago.
//   5. declined sign-in requests a day old (unanswered ones are pruned by
//      /oauth/authorize itself; an APPROVED one is the record of where its
//      grant was started and stays).
//
// WHAT MUST STAY: a SPENT code or refresh token while its grant is alive.
// Presenting one again is the theft signal — it revokes the grant — and a
// deleted row would turn that into a plain "unknown token". So nothing here
// deletes by `expires_at` alone except the two kinds that carry no signal
// (2, 3), and a long-lived grant keeps its chain of spent refresh rows
// (one per refresh; ref/plans.md has the count).
//
// Grants, their levels and the call log are records and are not touched.
//
// HOW: each rule reads a batch of ids WITHOUT a lock, then acts on those ids
// by primary key with the rule's condition restated — so the act locks only
// the rows it changes. (A plain `UPDATE … WHERE successor_enc IS NOT NULL`
// has no index to use, scans the table and locks every row it passes; it
// deadlocked with an ordinary refresh in review.) A deadlock all the same
// re-runs that statement once. Every statement is idempotent and bounded
// (BATCH ids, a few rounds), so two runs at once, or a run cut short, are
// harmless. All times are MySQL's (UTC_TIMESTAMP()). A failure THROWS — the
// job runner alerts on a failed job, never on a returned {success:false}.
//
// THE SAME JOB, A SECOND STEP (P1c-3b): warnDevExpiry — the email a week
// before a connection's developer level runs out (§5). It deletes nothing.
// For each level that ends within 7 days and has had no warning for that
// date (services/mcpOauthTokens.js devExpiring):
//   1. CLAIM it — one conditional UPDATE sets expiry_warned_at; of two runs
//      at once (two instances) exactly one gets the row, the other skips it;
//   2. SEND, awaited (services/mcpOauthNotice.js sendDevExpiryWarning);
//   3. a send that failed, or could not be made, gives the claim BACK, so
//      the next day's run tries again. A row is left marked only when the
//      mail was handed over.
// A run killed between 1 and 2 leaves a mark and no mail: that one warning
// is lost (the connections page still shows the date). The other order would
// mail twice from two instances. One failed mail never fails the job or the
// other rows; the counts go to the job's output and the log.
'use strict';

const { retryOnDeadlock } = require('../lib/withTransaction');

const BATCH = 2000;
const ROUNDS = 10;
const REVOKED_KEEP_DAYS = 30;

/** Rows of `table` matching `where` (alias t), acted on by id in bounded rounds. → rows changed. */
async function byId(db, { table, from = `${table} t`, where, params = [], act }) {
  let total = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const [rows] = await db.query(`SELECT t.id FROM ${from} WHERE ${where} LIMIT ${BATCH}`, params);
    if (!rows.length) break;
    const ids = rows.map((r) => r.id);
    const [r] = await retryOnDeadlock(() => db.query(act, [ids]));
    total += r.affectedRows;
    if (rows.length < BATCH) break;
  }
  return total;
}

/** sweep(db) → { ciphertext_cleared, access_deleted, codes_deleted, revoked_grant_tokens_deleted, requests_deleted } */
async function sweep(db) {
  const out = {};
  out.ciphertext_cleared = await byId(db, {
    table: 'mcp_tokens',
    where: 't.successor_enc IS NOT NULL AND t.successor_until < UTC_TIMESTAMP() - INTERVAL 1 HOUR',
    act: `UPDATE mcp_tokens SET successor_enc = NULL
           WHERE id IN (?) AND successor_enc IS NOT NULL AND successor_until < UTC_TIMESTAMP() - INTERVAL 1 HOUR`,
  });
  out.access_deleted = await byId(db, {
    table: 'mcp_tokens',
    where: "t.kind = 'access' AND t.expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY",
    act: `DELETE FROM mcp_tokens WHERE id IN (?) AND kind = 'access' AND expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY`,
  });
  out.codes_deleted = await byId(db, {
    table: 'mcp_tokens',
    where: "t.kind = 'code' AND t.spent_at IS NULL AND t.expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY",
    act: `DELETE FROM mcp_tokens WHERE id IN (?) AND kind = 'code' AND spent_at IS NULL AND expires_at < UTC_TIMESTAMP() - INTERVAL 1 DAY`,
  });
  // A revoked grant never comes back to life, so the ids read stay right.
  out.revoked_grant_tokens_deleted = await byId(db, {
    table: 'mcp_tokens',
    from: 'mcp_tokens t JOIN mcp_grants g ON g.id = t.grant_id',
    where: 'g.revoked_at IS NOT NULL AND g.revoked_at < UTC_TIMESTAMP() - INTERVAL ? DAY',
    params: [REVOKED_KEEP_DAYS],
    act: `DELETE FROM mcp_tokens WHERE id IN (?)`,
  });
  out.requests_deleted = await byId(db, {
    table: 'mcp_auth_requests',
    where: "t.outcome = 'declined' AND t.used_at < UTC_TIMESTAMP() - INTERVAL 1 DAY",
    act: `DELETE FROM mcp_auth_requests WHERE id IN (?) AND outcome = 'declined' AND used_at < UTC_TIMESTAMP() - INTERVAL 1 DAY`,
  });
  return out;
}

/**
 * warnDevExpiry(db) → { dev_expiry_warned, dev_expiry_not_mailed }
 * warned: mailed (or held for the firm's opening hours) and marked.
 * not_mailed: no address or no sender, or the send failed — left unmarked.
 * Rows another run claimed first are in neither count.
 */
async function warnDevExpiry(db) {
  const tokens = require('./mcpOauthTokens');   // lazy require (convention)
  const notice = require('./mcpOauthNotice');   // lazy require (convention)
  const out = { dev_expiry_warned: 0, dev_expiry_not_mailed: 0 };
  for (const w of await tokens.devExpiring(db)) {
    if (!(await tokens.claimDevWarning(db, w.levelId))) continue;
    let sent = false;
    try {
      sent = (await notice.sendDevExpiryWarning(db, w)) === true;
    } catch (err) {
      console.error(`[MCP OAUTH SWEEP] the developer level's warning for connection ${w.grantId} was not sent:`, err && err.message);
    }
    if (sent) { out.dev_expiry_warned += 1; continue; }
    out.dev_expiry_not_mailed += 1;
    await tokens.releaseDevWarning(db, w.levelId, w.expiresKey);
  }
  return out;
}

module.exports = { sweep, warnDevExpiry, BATCH, ROUNDS, REVOKED_KEEP_DAYS };
