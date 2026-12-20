// lib/actionShell.js
//
/**
 * Whose name an action page carries. The /c/ (CTA) and /d/ (decision) pages
 * are one shell — an indigo header line and a grey footer line — that used to
 * say "YisraCase", the product. Most links go to staff, but a CTA can be
 * shared with anyone, and a person outside the office should see who is
 * asking: the firm, or the brand whose address the link is on (Fred,
 * 2026-12-21).
 *
 * ownerName(req) → the name, unescaped: the serving host's brand's
 * (lib/pageBrand — neither link carries a brand of its own), else the firm's
 * (`firm_name`); '' when neither can be read, and the page then keeps the
 * product's name. Never throws.
 *
 * shellName({ head, foot }) → a middleware for the router's own path. The
 * routes build their pages in a dozen synchronous places, none of which holds
 * the request, so the name goes in where every page leaves: res.send. `head`
 * and `foot` are the two exact pieces of the shell that hold the word; the
 * first `head` and the LAST `foot` in an HTML document are the shell's own
 * (anything a prompt or context_html holds sits between them). A JSON answer,
 * or a page without the marker, passes untouched.
 */
'use strict';

const PRODUCT = 'YisraCase';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

async function ownerName(req) {
  try {
    const { pageBrand, identity } = require('./pageBrand');
    const brand = await pageBrand(req, req.db);
    if (brand) return identity(brand).name;
    const name = require('./complianceFooter').firmValues().name;   // lazy require (convention)
    return name ? String(name).trim() : '';
  } catch (_) {
    return '';
  }
}

function applyName(html, name, { head, foot }) {
  if (!name || typeof html !== 'string' || !html.startsWith('<!DOCTYPE html>')) return html;
  const put = (s, marker, at) => (at < 0 ? s : s.slice(0, at) + marker.replace(PRODUCT, () => esc(name)) + s.slice(at + marker.length));
  let out = put(html, head, html.indexOf(head));
  out = put(out, foot, out.lastIndexOf(foot));
  return out;
}

function shellName(markers) {
  for (const m of [markers.head, markers.foot]) {
    if (typeof m !== 'string' || m.split(PRODUCT).length !== 2) throw new Error('actionShell: a marker holds the product name exactly once');
  }
  return async function actionShellName(req, res, next) {
    const name = await ownerName(req);
    if (name) {
      const send = res.send.bind(res);
      res.send = (body, ...rest) => send(applyName(body, name, markers), ...rest);
    }
    next();
  };
}

module.exports = { ownerName, applyName, shellName, PRODUCT };
