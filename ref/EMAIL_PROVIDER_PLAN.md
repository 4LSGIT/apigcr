# EMAIL_PROVIDER_PLAN

Status: S0 and S1 are done — the SiteGround domains' mail moved to Migadu on 2026-12-23. S2 is built (the YC mailbox system). S3 (4lsg.com) is not started and stays gated. State verified 2026-12-27.
Scope: move firm email off SiteGround onto Migadu; 4lsg.com cutover gated separately.
Related: `ref/MAILBOX_SYSTEM_DESIGN.md` (YC mailbox subsystem — stage S2 here), DB→Cloud SQL plan (separate), sites→Cloudflare (separate, one site remaining).

## 1. Decision

Single provider target: **Migadu** (flat-rate, unlimited mailboxes/domains, admin API, IMAP/SMTP, wildcard send-as). Plan: **Mini, billed monthly** (Fred, 2026-10-14, confirmed 2026-11-18). §3's inbound figure was measured on the Workspace account, which is still on Google: measure again against Mini's caps before S3 puts that mail on Migadu.

Rejected: CloudWish/Mailbux (opaque operator, affiliate-farm reviews), Purelymail (too small for client-facing law mail), Zoho/M365/Fastmail (per-seat pricing defeats the many-mailbox goal; M365 is the fallback if we ever want native shared mailboxes with zero build), MXroute (credible budget rival, but no real provisioning API), keep-Workspace-per-seat (cost + the shared-single-seat model is the thing we're escaping).

Standing rules adopted:
- **Bulk rule:** any send over ~50 recipients goes through a transactional provider (SES, or revived MailerSend) on a subdomain — never through the mailbox host (Migadu ToS is anti-bulk; also true of Gmail).
- **Mailbox host ≠ send path.** Clients and YC can route outbound SMTP independently of where mail is stored. This is the escape hatch for the Microsoft risk (§5).

## 2. Current state (verified 2026-12-27: live `mailboxes` / `email_credentials` rows and public DNS)

- **Workspace:** ONE paid seat on 4lsg.com, shared by all staff via send-as aliases. Holds Google Calendar (CAL arc, `user_gcal_id`) and the OAuth credentials. 4lsg.com mail is still delivered to it (MX Google). The Apps Script ingest (`gmail-firm`) was retired 2026-11-06: YisraCase reads the account over IMAP (5 active `mailboxes` rows on `imap.gmail.com`).
- **Migadu:** mdbl, mdlit and lsg have their MX on Migadu since 2026-12-23. YisraCase reads 11 active mailboxes on `imap.migadu.com` (mdbl 3, mdlit 1, lsg 1, the test domain michtax.net 1, virtualmediationcenter.com 5) and sends through 11 `smtp.migadu.com` credentials. It signs in to a box with its own Migadu login, not the person's password (`POST /api/mailboxes/:id/provider-login`). Running the provider from YisraCase is `ref/MAILBOX_SYSTEM_DESIGN.md` S5 (scratch `fred/migadu_native_state`).
- **SiteGround:** no domain's mail is delivered there. Every box was copied to Migadu with imapsync (finished 2026-12-25; dead accounts into `archive@`). The account is the fallback copy and is not cancelled before late January 2027 (scratch `fred/siteground_exit_state`). One inactive `mailboxes` row still names `gcam1191.siteground.biz`. The Exim pipe ingest (source `siteground-php`) has been dead since 2026-05-27.
- **email_credentials:** 10 rows `provider='gmail'` (aliases of the one Workspace account), 11 `smtp` → Migadu, 2 `smtp` → SES (the bulk rule's transport).
- **DNS** (all four zones at Cloudflare):
  - 4lsg.com: MX Google; SPF `include:_spf.google.com include:_spf.mailersend.net ~all` (mailersend = dead test, still to be removed); Google DKIM; DMARC `p=none; rua=mailto:it@4lsg.com` at `_dmarc.4lsg.com`.
  - mdbl: MX Migadu; SPF `include:spf.migadu.com` plus SiteGround's relay include, `~all` — SiteGround's is kept on purpose until the last mail client stops sending through it; DMARC `p=quarantine pct=25`.
  - mdlit, lsg: MX Migadu; SPF `include:spf.migadu.com -all`; DMARC `p=none`.

## 3. Measured baselines (don't re-derive)

- Outbound via YC: ~12/day avg, **45/day peak**, 16/hr peak (9am workflow burst). Gmail-UI sends invisible to log; assume <100/day firm-wide worst case.
- Inbound via the Workspace account (90d to 2026-10-08, deduped `email_ingest_executions`): **~99 distinct msgs/day avg, peak 294/day, 2 days >200** — before counting SG boxes not forwarded into it. This is why Standard was first proposed: Mini's 200 in/day cap defers over-cap mail to the next day, on exactly the busy days. The firm runs Mini (§1) while this mail stays on Google.
- Campaigns: 72 email campaigns ever, 124 total recipients, **max 12 recipients** — mail-merge usage, not bulk. No ToS conflict at this profile.
- Recipient mix (180d, 2,054 addrs): **61% Google** (clients on gmail), **15% Microsoft** (det13ksc, det13, eymgroup, woodkull, cohenlerner, mercierlegal, paletzlaw, rcrfirm, michigan.gov, hotmail — i.e. trustees + local bar), 24% other/own-MX (uscourts.gov, usdoj.gov, yahoo, icloud).
- Migadu caps: Mini 100 out/day, 200 in/day account-wide; incoming over cap deferred to next day, outgoing refused at submission, **every attempt counted**; `smtp.js` logs FAILED and rethrows (no retry loop, no resume queue).

## 4. Microsoft deliverability risk (gate for S3)

MS junk-folders/silently drops mail from small-provider shared IPs regardless of content tests; worst for first contact, mildest for established bidirectional correspondents. Our MS-hosted 15% is exactly the trustees and opposing counsel — highest-stakes mail. Mitigation: S1 doubles as a live trial; S3 does not proceed until the first-contact test passes OR we adopt the split send path (store on Migadu, send via Google relay/SES for humans or for MS-bound recipients).

## 5. Stages

### S0 — prep (done)
The `_dmarc.4lsg.com` record resolves; mdlit's nameservers are at Cloudflare; the SiteGround inventory is in scratch `fred/mailbox_arc` (`sg_inventory_2026_10_14`). Left:
- [ ] Drop the mailersend SPF include on 4lsg.com.
- [ ] mdbl DMARC: do NOT go to `p=reject` on the old report basis — the reports before 2026-12-23 describe SiteGround's relay IPs. Watch reports on Migadu's infrastructure first.

### S1 — Migadu, SiteGround domains (ran 2026-12-23)
The record of the run is scratch `fred/siteground_exit_state`; the rehearsal on michtax.net (2026-11-19/20), Fred's rulings and the lessons are `fred/migadu_cutover_state`. As it ran: mailboxes for active users only, one `archive@` box for dead accounts, a catch-all on each domain into ONE shared box, kept permanently (Fred, 2026-11-18). Automations read a Migadu box directly over IMAP, never through a forward to Gmail: Gmail put forwarded copies in Spam, and the same message read both ways was logged twice until the dedup fix. Left:
- [ ] **MS first-contact test** (Fred's): fresh outlook.com box + one friendly O365 counterparty; send from migrated mdbl addresses; record inbox vs junk vs vanish. Never run. This result gates S3.
- [ ] Real passwords for the boxes whose temporary one went out by email; Stuart's forward confirmations.
- [ ] Tighten mdbl SPF to `include:spf.migadu.com -all` once no client sends through SiteGround.
- [ ] Decide whether a Migadu box's Sent folder emits to the rules (a send from a mail client reaching the case log). Sent copies are saved for send-as boxes; emission was never decided.
- [ ] Cancel SiteGround — not before late January 2027, and only after the database and the last site are off it.

### S2 — YC mailbox system
See `ref/MAILBOX_SYSTEM_DESIGN.md`. Includes IMAP ingest worker (eventual Apps Script replacement), grants/views, send guardrails (per-credential daily budget, `bulk_ok` flag).

### S3 — 4lsg.com cutover (GATED)
Gates: (a) MS test passed or split-path accepted; (b) IMAP ingest worker live — met: the Apps Script is retired and YisraCase reads every box over IMAP; (c) calendar dependency resolved — keep the one Workspace seat for Google Calendar + OAuth (it keeps sending/calendar even with MX elsewhere).
- [ ] Personal Migadu mailboxes for all staff; 9 gmail credential rows collapse toward wildcard identities.
- [ ] 4lsg SPF/DKIM: dual-sender (Google + Migadu) during transition; prune after.
- [ ] MX flip + delta imapsync of the shared account (via Gmail IMAP) if history should move.
- [ ] Carried from the 2026-10-13 cutover checklist (scratch `fred/migadu_cutover_checklist`; not re-verified since): verify `mail_sent_case_link` against copies Migadu stores by APPEND (its probe was built on Gmail's provider id); audit any row logged through another source before the move for the same `log_id` bridge the Gmail 57 needed; and AT this cutover, unify the two sender systems — `email_credentials` = transport (few rows, SU), `mailboxes` = identity (the one send-as picker for interactive surfaces; automations keep raw credential ids). Not before: the gmail alias credential rows it would consolidate go away here.
Rollback: MX flips are reversible at 300s TTL; imapsync re-runs are idempotent.

## 6. Cost

Migadu Mini, billed monthly. It replaces the SiteGround email portion ($360–540/yr) once SiteGround is cancelled. Workspace stays 1 seat (~$84/yr) for calendar/OAuth. Transactional (bulk rule): SES ~$0.10/1k as needed.

## 7. Open questions

1. Long-term: keep the Workspace seat indefinitely for Calendar, or plan a calendar exit too (separate arc)?
2. Does Mini hold 4lsg.com's inbound (§3: ~99 msgs/day, peak 294, against a 200/day cap)? Measure before S3.

Answered: who gets a real mailbox, the catch-all target and the archive policy (Fred, 2026-11-18 — §5 S1); the MS test is Fred's; the bulk rule's transport is SES (`ref/YISRAMAIL_DESIGN.md`).
