// lib/ssrfGuard.js
//
// Pre-flight URL validation for outbound requests the server makes on behalf
// of a user (currently: /admin/api-tester; future: any admin tool that lets
// a human point YC at an arbitrary URL).
//
// Validates protocol + hostname, resolves to all A/AAAA records, and rejects
// if any resolved IP falls in a blocked range:
//   • IPv4: loopback, RFC1918, link-local (incl. 169.254.169.254 GCP/AWS
//          metadata), CGNAT, multicast, reserved, broadcast
//   • IPv6: ::, ::1, link-local fe80::/10, ULA fc00::/7, multicast ff00::/8,
//          site-local fec0::/10, NAT64 for local use 64:ff9b:1::/48,
//          Teredo 2001::/32, and the forms that carry an IPv4 address
//          (IPv4-mapped, -compatible and -translated, NAT64 64:ff9b::/96,
//          6to4 2002::/16) — judged by the IPv4 ruleset
//
// KNOWN LIMITATION of assertSafeHostname / assertSafeUrl — they validate DNS
// at gate time, and the caller's fetch then does its own lookup, so the
// address checked is not necessarily the address connected. Acceptable for
// admin-only, audit-logged, rate-limited use. A send open to every staff
// login goes through lib/guardedFetch.js instead, which uses these range
// checks inside the connection's own lookup.

const dns = require('dns').promises;
const net = require('net');

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

const V4_BLOCKED_CIDRS = [
  '0.0.0.0/8',       // "this network" / unspecified
  '10.0.0.0/8',      // RFC1918 private
  '100.64.0.0/10',   // CGNAT — used inside cloud platforms
  '127.0.0.0/8',     // loopback
  '169.254.0.0/16',  // link-local — GCP/AWS instance metadata lives at .169.254
  '172.16.0.0/12',   // RFC1918 private
  '192.0.0.0/24',    // protocol assignments
  '192.168.0.0/16',  // RFC1918 private
  '198.18.0.0/15',   // benchmarking
  '224.0.0.0/4',     // multicast
  '240.0.0.0/4',     // reserved (incl. 255.255.255.255 broadcast)
];

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  return ((parts[0] * 0x1000000) + (parts[1] * 0x10000) + (parts[2] * 0x100) + parts[3]) >>> 0;
}

function inV4Cidr(ip, cidr) {
  const [base, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(base);
  const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isBlockedIpv4(ip) {
  return V4_BLOCKED_CIDRS.some(cidr => inV4Cidr(ip, cidr));
}

// An IPv6 address as its 8 hextets, or null when it is not one. Zone ids are
// dropped; `::` and a dotted tail are expanded, so every spelling of one
// address gives the same eight numbers.
function ipv6Hextets(addr) {
  let a = String(addr == null ? '' : addr).toLowerCase();
  const pct = a.indexOf('%');
  if (pct >= 0) a = a.slice(0, pct);
  if (!net.isIPv6(a)) return null;
  const lastColon = a.lastIndexOf(':');
  const tail = a.slice(lastColon + 1);
  if (tail.includes('.')) {
    const p = tail.split('.').map(Number);
    a = a.slice(0, lastColon + 1) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = a.split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  let parts = head;
  if (halves.length === 2) {
    const rest = halves[1] ? halves[1].split(':') : [];
    const fill = 8 - head.length - rest.length;
    if (fill < 0) return null;
    parts = [...head, ...new Array(fill).fill('0'), ...rest];
  }
  if (parts.length !== 8) return null;
  const out = parts.map((x) => parseInt(x, 16));
  return out.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? out : null;
}

const v4FromHextets = (high, low) => `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;

// IPv6 block check. Judged on the eight hextets, so a spelling cannot change
// the answer. Text that is not an IPv6 address is blocked (fail closed).
function isBlockedIpv6(addr) {
  const h = ipv6Hextets(addr);
  if (!h) return true;

  const zero = (from, to) => h.slice(from, to).every((n) => n === 0);

  // Forms that carry an IPv4 address are judged by the IPv4 ruleset:
  //   ::a.b.c.d          IPv4-compatible (covers :: and ::1)
  //   ::ffff:a.b.c.d     IPv4-mapped
  //   64:ff9b::a.b.c.d   NAT64 well-known prefix (RFC 6052)
  //   2002:AABB:CCDD::/48  6to4 (RFC 3056)
  if (zero(0, 6)) return isBlockedIpv4(v4FromHextets(h[6], h[7]));
  if (zero(0, 5) && h[5] === 0xffff) return isBlockedIpv4(v4FromHextets(h[6], h[7]));
  if (h[0] === 0x64 && h[1] === 0xff9b && zero(2, 6)) return isBlockedIpv4(v4FromHextets(h[6], h[7]));
  if (h[0] === 0x2002) return isBlockedIpv4(v4FromHextets(h[1], h[2]));
  //   ::ffff:0:a.b.c.d   IPv4-translated (RFC 2765)
  if (zero(0, 4) && h[4] === 0xffff && h[5] === 0) return isBlockedIpv4(v4FromHextets(h[6], h[7]));

  // Prefixes that stand for an address somewhere else, blocked whole:
  // NAT64 for local use 64:ff9b:1::/48 (RFC 8215), Teredo 2001::/32.
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) return true;
  if (h[0] === 0x2001 && h[1] === 0) return true;

  // Link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // Site-local fec0::/10 (deprecated, still private where it is routed)
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  // Unique-local fc00::/7
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
}

function isBlockedIp(address, family) {
  if (family === 6) return isBlockedIpv6(address);
  if (family === 4) return isBlockedIpv4(address);
  return true; // unknown family — fail closed
}

/**
 * Parse + validate URL syntax + protocol. Returns the parsed URL.
 * Throws on malformed / non-http(s) / missing hostname.
 */
function validateUrl(urlString) {
  if (typeof urlString !== 'string' || !urlString.trim()) {
    throw new Error('URL is required');
  }
  let url;
  try { url = new URL(urlString); }
  catch (e) { throw new Error(`Invalid URL: ${e.message}`); }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new Error(`Protocol not allowed: ${url.protocol} (only http and https)`);
  }
  if (!url.hostname) throw new Error('URL is missing a hostname');
  return url;
}

/**
 * Resolve hostname; reject if any returned IP is in a blocked range.
 * Uses dns.lookup (OS resolver / getaddrinfo) — same path fetch will use
 * moments later (modulo TOCTOU window noted at the top of the file).
 */
async function assertSafeHostname(hostname) {
  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true });
  } catch (e) {
    throw new Error(`Hostname could not be resolved: ${hostname} (${e.code || e.message})`);
  }
  if (!addresses || !addresses.length) {
    throw new Error(`Hostname resolved to no addresses: ${hostname}`);
  }
  for (const { address, family } of addresses) {
    if (isBlockedIp(address, family)) {
      throw new Error(`Blocked: ${hostname} resolves to ${address} (private/loopback/metadata range)`);
    }
  }
  return addresses;
}

/** Combined: validate URL, then assert hostname safe. */
async function assertSafeUrl(urlString) {
  const url = validateUrl(urlString);
  const addresses = await assertSafeHostname(url.hostname);
  return { url, addresses };
}

module.exports = {
  validateUrl,
  isBlockedIp,
  isBlockedIpv4,
  isBlockedIpv6,
  assertSafeHostname,
  assertSafeUrl,
};