// server.js
const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
require("dotenv").config();
const { alert } = require("./lib/alerting");

const appBuild = require("./lib/appBuild");
const { processAlertMeta } = require("./lib/processAlertMeta");
// No pool is held here (tenancy T2). A request's database is asked for by its
// tenant (lib/tenantDb.js); application faults go to the platform sink
// (lib/platformDb.js); what boot runs against a database, startup/init.js runs
// per tenant — the storage-provider read that used to sit on this line too.
const tenant = require("./lib/tenant");
tenant.countNoAmbient(true);
// ^ the server counts config reads made outside any tenant (currentOrOnly's
// tally, one log line per new call site); scripts and tests never do.
const tenantDb = require("./lib/tenantDb");
const { platformDb, wiredDb } = require("./lib/platformDb");
// Fail fast: a main-pool module that throws when it is created must stop the
// boot HERE, as the require on this line used to, so the revision never goes
// ready — not let listen() run and every request answer 500. A bare call:
// the handle is not kept. The WIRED tenant's pool by name (wiredDb), not the
// alert sink's: this line is about the environment's database, whoever owns
// the sink.
wiredDb();

const app = express();
// exposedHeaders: lets a cross-origin caller read the build headers. Same-origin
// (the shell) can read them regardless, but a vanity-host page could not.
var corsOptions = {
  origin: "*",
  exposedHeaders: ["X-App-Build", "X-App-Min-Build"],
};
app.use(cors(corsOptions));
app.set('trust proxy', 1);//google cloud run

// The front door (lib/frontDoor.js): judges whether the request came through
// the firm's own proxy (the shared secret in x-yc-front-door) and deletes that
// header. Inert while front_door_mode is unset / 'off'. Position is
// load-bearing: after cors (a refusal is readable cross-origin) and trust
// proxy; BEFORE everything that reads the host (pageHostMiddleware), keys a
// limiter on the client IP, or records request headers (the /hooks receiver,
// the audit log) — the secret must be gone before any of them runs.
app.use(require("./lib/frontDoor").middleware());

// The tenant (lib/tenant.js): which tenant this request is for, decided once
// by the entry (lib/frontDoor.js tenantEntry — the registry's answer for the
// name the front door settled on, or a proven loopback call of the app to
// itself), kept on req.tenant, and entered as the ambient (tenant.current())
// for everything that runs after this line — handlers, and whatever a handler
// leaves running after it has answered. Directly after the front door: the
// host is not to be believed before it. The entry answers a request it will
// not enter (421, or 503 while a tenant's host list is still loading) and
// then never calls back: nothing below runs without a tenant, and there is no
// default one. req.db below, and everything else in this file that needs a
// database, is asked for from this tenant.
const frontDoor = require("./lib/frontDoor");
const enterTenant = frontDoor.tenantEntry();
app.use((req, res, next) => {
  enterTenant(req, res, (t) => {
    req.tenant = t;
    tenant.run(req.tenant, next);
  });
});

// Response compression. Nothing in front of app.4lsg.com compresses (requests
// hit Cloud Run's Google Frontend directly, and GFE passes bodies through
// as-is), so without this every byte ships identity-encoded — index.html alone
// is 267 KB where br gets it to ~75 KB. Mounted before everything that writes
// a body so it wraps res for static AND API responses.
//
// Scope is deliberately EVERYTHING compressible, JSON APIs included. The
// BREACH pattern needs ambient credentials (cookies) so an attacker can force
// a victim's browser to replay authenticated requests with varied reflected
// input; this app has no auth cookies at all (Bearer JWT / x-api-key headers
// only — see lib/auth.jwtOrApiKey.js), so that precondition is absent and
// excluding /api would just forfeit the biggest wins (list JSON compresses
// ~95%).
//
// The defaults do the right thing for the exceptions:
//   - content-type filter (mime-db "compressible") skips application/pdf,
//     image/*, application/octet-stream — so the raw-document and form-PDF
//     routes that set a manual Content-Length (routes/api.documents.js,
//     routes/api.forms.js) pass through byte-identical, headers intact;
//   - threshold: responses under 1 KB are left alone;
//   - Cache-Control: no-transform is honored;
//   - Accept-Encoding negotiation: br (quality 4) when offered, else gzip,
//     else identity, with Vary: Accept-Encoding set.
// Streaming responses opt out with `Cache-Control: no-transform`, which this
// middleware honors (never compresses, so never buffers): today that is Ask
// Casey's streamed turn (routes/api.casey.js, NDJSON). A new streaming
// route that forgets the header is buffered until it ends.
app.use(require("compression")());

// Stamp EVERY response (API and static) with the build this instance is running,
// plus the force-reload floor if one is set. The browser shell records the build
// it booted on and shows an "update available" banner when the two diverge — or
// force-reloads if its build is below the floor. See public/js/versionGuard.js.
//
// These headers are a HINT, not the source of truth. X-App-Min-Build is read from
// a 30s cache (a header middleware cannot await a DB round-trip), so it can lag
// reality by up to half a minute in either direction. That is fine and by design:
// the client never acts on the header — it only uses it to decide whether to go
// ask GET /api/version, which awaits the real value and is authoritative.
//
// refreshMinBuild is fire-and-forget and internally throttled to one DB read per
// 30s per instance, so calling it on every request (static assets included) is
// free. Mounted before express.static so static responses carry the headers too.
app.use((req, res, next) => {
  res.set("X-App-Build", appBuild.build);
  const floor = appBuild.minBuildCached();
  if (floor) res.set("X-App-Min-Build", String(floor));
  appBuild.refreshMinBuild();   // a platform value: it takes no handle (lib/appBuild.js)
  next();
});
console.log(`app build: ${appBuild.build} (mtime ${appBuild.mtime}, commit ${appBuild.commit || "unknown"})`);

// Maintenance gate — inert unless MAINTENANCE_MODE=1. When on, everything gets
// a 503 except POST /hooks/:slug, which still runs so webhooks can be captured
// to the spool instead of lost, and GET /api/healthz, which still answers
// whether the database does (a write freeze is not an outage). Position is load-bearing in both directions:
// after cors + the build stamp (the 503 is readable cross-origin and carries
// X-App-Build), before the body parsers, express.static and the 5xx observer
// (a maintenance 503 is not an application error and must not be recorded as
// one — into a database that is frozen). See lib/maintenance.js.
app.use(require("./lib/maintenance").gate());

// Capture raw body for webhook HMAC verification.
// rawBodyBuf alongside rawBody for the same reason /webhooks keeps both: a
// UTF-8 decode turns invalid byte sequences into U+FFFD, so re-encoding the
// string can differ from the bytes the sender signed.
app.use('/hooks', express.json({
  verify: (req, res, buf) => { req.rawBody = buf.toString(); req.rawBodyBuf = buf; }
}));
// multipart/form-data deliveries to /hooks/*. Neither parser above nor the
// global urlencoded one below understands multipart, and Express does not
// error on a content-type it can't parse — it leaves req.body = {} and the
// receiver stores an empty payload. Jotform posts submissions this way:
// hook_executions 24678 recorded `content-length: 19632` beside `"body": {}`.
// See lib/multipartBody.js for the shape decisions (and why file parts are
// summarized rather than stored).
app.use('/hooks', require('./lib/multipartBody').multipartBody());
// Form-encoded deliveries to /hooks/*. Without this the GLOBAL urlencoded
// parser below claims them — it has no verify hook, so req.rawBody stayed
// unset and per-hook HMAC auth could never verify a form-encoded sender
// (hookService.authenticateRequest signs the wire bytes). Same fix /webhooks
// already carries. Parsers short-circuit on req._body, so this scoped one wins
// for /hooks and the global one still serves everything else.
app.use('/hooks', express.urlencoded({
  extended: true,
  verify: (req, res, buf) => { req.rawBody = buf.toString(); req.rawBodyBuf = buf; }
}));
// Everything else: capture the bytes for content-types no parser above claims
// (text/plain, application/xml, JSON under a vendor content-type, no
// content-type at all) so HMAC works for EVERY sender rather than the three
// encodings we happen to parse. Leaves req.body untouched — see the module.
app.use('/hooks', require('./lib/rawBodyFallback').rawBodyFallback());
// Same treatment for /webhooks/* (e-sign providers). Two reasons, neither of
// which the generic parser below can serve:
//   1. Zoho Sign's webhook payload shape is undocumented, so slice 1C stores
//      each delivery VERBATIM against the signing request. Re-serializing the
//      parsed object would silently normalize key order, numeric precision and
//      unicode escaping — i.e. it would destroy the evidence we are collecting.
//   2. If a provider later signs its payloads, HMAC verification needs the
//      exact bytes. Retrofitting that after the fact means editing this file
//      under time pressure during an incident.
app.use('/webhooks', express.json({
  verify: (req, res, buf) => { req.rawBody = buf.toString(); req.rawBodyBuf = buf; }
}));
// Urlencoded deliveries to /webhooks/* get the same raw-body capture. Without
// this, a form-encoded webhook would be parsed by the GLOBAL urlencoded parser
// below (which has no verify hook), req.rawBody would stay unset, and HMAC
// verification over the wire bytes would be impossible for exactly that
// content-type. Parsers short-circuit on req._body, so this scoped one wins
// for /webhooks and the global one still serves everything else.
//
// rawBodyBuf: buf.toString() is a UTF-8 DECODE — an invalid UTF-8 sequence
// becomes U+FFFD, so re-encoding the string can differ from the wire bytes
// and an HMAC computed over it would falsely mismatch. The Buffer is kept
// alongside the string so signature verification uses exact bytes while every
// string consumer (payload capture, logging) keeps its existing shape.
app.use('/webhooks', express.urlencoded({
  extended: true,
  verify: (req, res, buf) => { req.rawBody = buf.toString(); req.rawBodyBuf = buf; }
}));
app.use(express.json({ limit: '10mb' }));//maybe limit to /upload?
app.use(express.urlencoded({ extended: true }));
// The tenant ambient, entered AGAIN — after every body parser above. A reader
// that calls next() from the request stream's own 'end' event continues in the
// connection's async context, not the one entered after the front door, and
// tenant.current() can be null from there on: lib/multipartBody.js and
// lib/rawBodyFallback.js do, depending on when the body arrived (measured,
// tests/tenantChain.test.js; express.json and express.urlencoded do not). So
// this entry is unconditional. A body reader added above this line is covered
// by it; one added below, or inside a route, re-enters itself.
app.use((req, res, next) => tenant.run(req.tenant, next));
// Landing pages: vanity-host middleware must run BEFORE express.static so a
// mapped domain's root doesn't fall into public/index.html.
// (It runs before req.db is attached below, so it asks lib/tenantDb itself.)
app.use(require("./routes/pageLanding").pageHostMiddleware());
// Load the public host list now, so the first request rarely has to wait for
// it (the middleware above holds a request until this first load finishes).
// Not awaited: listen() must not depend on the database. Never rejects.
// Per registry tenant, each named: there is no ambient at load.
for (const t of tenant.all()) require("./lib/publicHosts").prime(t);
// A tenant the registry adds later (lib/tenantRegistry.js — at boot for the
// tenants of its first load, afterwards on a refresh) is primed the same way:
// started, not awaited, so listen() can run before that tenant's list is in.
// With MASTER_DATABASE unset this keeps a function and nothing ever calls it.
const tenantRegistry = require("./lib/tenantRegistry");
tenantRegistry.onAdded((t) => require("./lib/publicHosts").prime(t));
// The two senders of a file of public/ — the static middleware here and the
// `/:page` route below — live in lib/shellFraming.js, with the headers they
// set: the shell and the AI-app consent pane may be framed only by this
// origin, decided by the file sent. This file sends no file itself
// (tests/shellFraming.test.js).
const publicFiles = require("./lib/shellFraming");
app.use(publicFiles.publicStatic());


const routesPath = path.join(__dirname, "routes");

// /name → public/name.html, when there is one; otherwise on to the routes.
app.get("/:page", publicFiles.publicPage);

// The request's database: its tenant's main pool. For the one implicit tenant
// that is the very pool this file used to hold. A request whose tenant has no
// database fails HERE: getDb throws and the request ends in the error
// middleware (a 500) — unless pageHostMiddleware above needed the database
// for it first, and answered.
app.use((req, res, next) => {
  req.db = tenantDb.getDb(req.tenant);
  next();
});

// 500-response observer — must mount BEFORE the route loop so every
// route's res is wrapped. Records ANY outgoing 5xx regardless of whether
// the route self-handled or called next(err). See lib/responseObserver.js.
app.use(require("./lib/responseObserver")());

// A sealed code run's requests (lib/codeRunGate.js): inert unless the request
// carries X-YC-Code-Run. Position is load-bearing: after req.db (it reads the
// run row) and BEFORE the route loop — a tagged request is judged here, so no
// route can be reached around it (tests/codeRunGate.test.js pins the order).
app.use(require("./lib/codeRunGate").middleware());

// Process-level guards — registered once. unhandledRejection is the ONLY
// thing that catches async route handlers without try/catch (Express 4
// never routes those rejections to error middleware).
//
// WHAT THE PLATFORM SINK IS TOLD (T8d-3, lib/platformDb.js about()): a guard
// runs in whatever tenant the fault surfaced in, or in none. ("The implicit
// tenant" in this note is the sink's owner — about() asks sinkOwner(), which
// answers the implicit tenant.) Met in the
// implicit tenant — or in none while the registry holds one tenant — the alert
// carries the stack, as it always did. Met in any other tenant, or in none
// while two exist, the sink gets a CODE and that tenant's id, in a group of
// its own, and the stack stays in the process log below (the two
// console.error lines): it can quote that firm's rows.
// Nothing is written to that tenant's own database from here: a guard's
// ambient can be another request's (lib/tenant.js, THE OTHER HAZARD). An
// exception is thrown from a callback — a timer, a socket, a child — and a
// rejection handler runs in the context where the promise was REJECTED, so a
// promise made for one tenant and rejected from another's callback names the
// wrong one (measured, node 24). The platform's alert is raised on the
// platform's handle whatever the ambient is, and lib/alerting.js delivers a
// critical as the handle's owner: an uncaught exception pages the operator
// with two tenants as with one.
if (!global.__ycProcessGuards) {
  global.__ycProcessGuards = true;
  const processMeta = processAlertMeta({ build: appBuild.build });
  const platformSink = require("./lib/platformDb");
  const codedFault = (kind, severity, what, fault, who) => ({
    source: "app", kind, severity,
    group_key: `${processMeta.groupKey(kind)}:t${who.tenantId === null ? "-" : who.tenantId}`,
    title: `[${processMeta.environment}] ${what} (${who.tenantId === null ? "no tenant in context" : `tenant ${who.tenantId}`})`,
    message: `code ${platformSink.codeOf(fault)}; ${who.tenantId === null ? "no tenant in context" : `tenant ${who.tenantId}`}. The text of the fault is in the process log, not here.`,
    context: { ...processMeta.context, code: platformSink.codeOf(fault), tenant_id: who.tenantId },
  });
  process.on("unhandledRejection", (reason) => {
    try {
      const who = platformSink.about(tenant.current());
      alert(platformDb(), who.full ? {
        source: "app", kind: "unhandled_rejection", severity: "error",
        group_key: processMeta.groupKey("unhandled_rejection"),
        title: `[${processMeta.environment}] Unhandled promise rejection`,
        message: reason?.stack || String(reason),
        context: processMeta.context,
      } : codedFault("unhandled_rejection", "error", "Unhandled promise rejection", reason, who));
    } catch (_) {}
    console.error("[unhandledRejection]", reason);
    // do NOT exit — the process is still coherent; the request just hangs.
  });
  process.on("uncaughtException", (err) => {
    try {
      const who = platformSink.about(tenant.current());
      alert(platformDb(), who.full ? {
        source: "app", kind: "uncaught_exception", severity: "critical",
        group_key: processMeta.groupKey("uncaught_exception"),
        title: `[${processMeta.environment}] Uncaught exception`,
        message: err?.stack || String(err),
        context: processMeta.context,
      } : codedFault("uncaught_exception", "critical", "Uncaught exception", err, who));
    } catch (_) {}
    console.error("[uncaughtException]", err);
    // Continuing after an uncaught exception is unsafe; Cloud Run restarts
    // the instance. 2s lets the alert insert / critical-path send flush.
    setTimeout(() => process.exit(1), 2000);
  });
}

fs.readdirSync(routesPath).forEach((file) => {
  if (file.endsWith(".js")) {
    const route = require(`./routes/${file}`);
    app.use(route);
  }
});

// Error middleware — must mount AFTER all route mounts so next(err) from
// any route/middleware lands here. See lib/errorMiddleware.js for the
// coverage limitation note (most routes self-handle 500s and never reach it).
app.use(require("./lib/errorMiddleware")());

require("./startup/init")();
console.log("db ready");


// function listRoutes(app) {
//   function walk(stack, prefix = '') {
//     stack.forEach(layer => {
//       if (layer.route) {
//         const methods = Object.keys(layer.route.methods)
//           .map(m => m.toUpperCase())
//           .join(', ');
//         console.log(`${methods.padEnd(10)} ${prefix}${layer.route.path}`);
//       } 
//       else if (layer.name === 'router' && layer.handle.stack) {
//         walk(layer.handle.stack, prefix);
//       }
//     });
//   }
//   walk(app._router.stack);
// }
// if (process.env.ENVIRONMENT == "development") {
//   listRoutes(app);
// }

// Set port and start the server
const PORT = process.env.PORT || 8080;
function listen() {
  app.listen(PORT, () => {
    console.log('Node runtime:', process.version);
    console.log(`Server is running on port ${PORT}.`);
    if (process.env.ENVIRONMENT == "development") {
      console.log(`visit http://localhost:${PORT}/`);
    }
  });
}
// The tenant registry (lib/tenantRegistry.js). MASTER_DATABASE unset: the one
// implicit tenant, and listen() runs here and now, as it always did. Set: the
// registry is read from the control-plane database FIRST and the process
// listens only once a load is installed — a boot that cannot read it, or whose
// load is refused, exits non-zero and never serves as one tenant while the
// registry says otherwise. On a deploy Cloud Run then keeps the old revision;
// on a cold start of the serving revision there is nothing older to keep, and
// the instance does not come up until the registry loads. The line below
// prints codes and a tenant id only (boot() builds the message from them).
if (!tenantRegistry.enabled()) {
  listen();
} else {
  tenantRegistry.boot().then(listen, (err) => {
    console.error('[boot] tenant registry not loaded — exiting:', err && err.message);
    process.exit(1);
  });
}
