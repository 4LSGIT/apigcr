// cloudflare/front-door/src/index.mjs
//
// The module-Worker entry. All logic is in handler.js (CommonJS, so jest can
// require it); wrangler's bundler (esbuild) gives a CommonJS file's
// `module.exports` as the default import. No test executes THIS file — the
// first `wrangler deploy` / `wrangler dev` is what proves it (S4b2).
import handler from './handler.js';

export default {
  fetch(request, env) {
    return handler.handle(request, env);
  },
};
