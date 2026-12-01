# Base image carries node + chromium + fonts; see Dockerfile.base for why the
# chromium apt layer is NOT in this file (it was re-pushing ~800 MB per deploy)
# and why it lives in a separate Artifact Registry repo.
# Rebuild the base and bump this tag when node or chromium needs patching.
FROM us-east1-docker.pkg.dev/lsg-api-425223/svpcac-base/base:1
WORKDIR /app
# Registry stalls from the Cloud Build pool produced 5-min silent installs
# (2026-09-04 investigation). Retry harder and give up sooner per request.
ENV npm_config_fetch_retries=5
ENV npm_config_fetch_timeout=120000
COPY package*.json ./
# npm ci, not npm install: lockfile is committed as of 2026-09. Deterministic
# tree, skips resolution, and makes the docker layer cache key honest.
RUN npm ci --omit=dev
COPY . .
# The commit this image was built from. cloudbuild.yaml passes Cloud Build's
# $COMMIT_SHA as this build arg; lib/appBuild.js reads APP_COMMIT, so
# /api/version, the MCP whoami tool and the sidebar's "build ba5b2c8" name the
# exact commit that is live. ARG must precede the ENV that expands it, or the
# ENV expands to "". Empty on a build without the arg (a local docker build):
# the app then falls back to the build date.
ARG COMMIT_SHA=
ENV APP_COMMIT=$COMMIT_SHA
ENV NODE_ENV=production
EXPOSE 8080
# --enable-experimental-regexp-engine: CTA clicker-input patterns run on V8's
# linear-time engine (the 'l' flag) — services/ctaService.js also sets it at
# load for local/jest runs, and logs "[CTA] linear regexp engine: available".
CMD ["node", "--enable-experimental-regexp-engine", "server.js"]
