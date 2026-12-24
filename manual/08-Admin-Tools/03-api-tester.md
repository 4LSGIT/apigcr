# API Tester (SU)

Sends arbitrary HTTP requests **from the YisraCase server** and shows you the
response. Because the request originates server-side, it can use the firm's
stored credentials and reach systems that only trust our server.

**Where:** Admin → **API Tester**. SU only.

## What it's for

- **Bootstrapping external integrations** — e.g. registering a Clio or
  RingCentral webhook subscription.
- **Debugging YisraHook outbound deliveries** — replay a delivery from the
  delivery logs and watch the response.
- **Ad-hoc admin calls** against external systems using a stored credential.

## Using it

1. Pick the **method**, **URL**, **headers**, and **body**.
2. Optionally attach a **credential** from Connections — its `Authorization`
   header is injected server-side. Credential-supplied headers **override** any
   header of the same name you typed, and the real secret never appears in the
   request you author.
3. Send. You get back the status, headers, and body (capped at 5 MB).
4. **History** keeps your past requests for re-running.

## Guardrails

This tool can make the server talk to arbitrary URLs, so it's heavily fenced:

- **SU only**, 30 requests/min/user.
- **SSRF protection** — blocks requests to loopback, private/RFC1918,
  link-local (including the cloud metadata address `169.254.169.254`),
  multicast, and IPv6 ULA ranges. The address you type is always checked. A
  redirect followed for you is checked too when the request carries a
  credential; **without a credential a followed redirect is not checked** —
  untick Follow redirects when the target is not one you trust.
- **Redirects.** The **Follow redirects** box is ticked by default in the
  tester and on saved requests (the raw API defaults to off). Unticked, a 3xx
  comes back with its `Location` so you can re-run deliberately. Ticked:
  - with a credential on the request, a GET is followed only to an address
    inside that credential's Allowed URLs. Any other redirect — another
    method, another host — comes back as the 3xx with its `Location`, so a
    stored secret is never carried to another host;
  - without a credential, redirects are followed wherever they point, POST
    included. A secret you typed into a header yourself (rather than picking a
    credential) travels with it — prefer a credential.
- **Credential scope is enforced** — if a credential has an `allowed_urls`
  scope and your URL isn't in it, the request is hard-rejected (not silently
  sent without auth), so you're never confused about why auth "didn't take."
- **Everything is audited** to `admin_audit_log` (`tool='api_tester'`). Request
  and response bodies are stored only if you choose **save full**; `Authorization`,
  `Cookie`, and `x-api-key` headers are always redacted before storage.

## Note

Credentials come from the same store as everything else —
[Integrations → Connections](../04-Integrations/01-connections.md). Add or
authorize a credential there first, then select it here.
