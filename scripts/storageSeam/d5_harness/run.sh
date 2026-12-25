#!/bin/bash
# The one command a reviewer runs:  bash scripts/storageSeam/d5_harness/run.sh
# Starts the stub API, runs every suite of d5_bucket.sh through the REAL gcloud CLI, prints
# RESULT lines, and exits non-zero on any failed check. No credentials, no network: gcloud
# uses a dummy token and an isolated config; anything that tries to leave the machine hits a
# dead proxy.   Optional: run.sh names   (one suite: readonly | stages | names | interrupts)
RD=$(cd "$(dirname "$0")" && pwd)   # not HD: the comms-archive lib.sh sets that to its own directory
export S0_WORK=$(mktemp -d "${TMPDIR:-/tmp}/d5h.XXXXXX")
export D5_SCRIPT=${D5_SOURCE:-$RD/../d5_bucket.sh}   # the mutation runner points D5_SOURCE at a mutant
. "$RD/h.sh"
for t in gcloud jq curl python3 openssl; do command -v $t >/dev/null || { echo "missing: $t"; exit 2; }; done
# Cloud Shell runs bash 5; bash 3.2 (macOS /bin/bash) handles a trapped Ctrl-C around a waited
# child differently, so its interrupt results do not carry over. Put bash 5 first (S0_PATH_PREPEND).
bv=$(bash -c 'echo ${BASH_VERSINFO[0]}')
[ "$bv" -ge 5 ] || [ -n "${S0_ALLOW_OLD_BASH:-}" ] || { echo "bash on PATH is $bv.x; Cloud Shell runs 5.x. Put bash 5 first via S0_PATH_PREPEND (or S0_ALLOW_OLD_BASH=1 to run anyway)."; exit 2; }
echo "harness: $(gcloud version 2>/dev/null | head -1) · bash $(bash -c 'echo $BASH_VERSION') · timeout: $(command -v timeout) · script: $D5_SCRIPT"
bash -n "$D5_SCRIPT" || { echo "HARNESS: the script does not parse"; exit 2; }
stub_up || exit 1; trap 'stub_down; rm -rf "$WORK"' EXIT
export S0_SHARED=1
rc=0; ran=0
for s in ${1:-readonly stages names interrupts}; do
  f=$RD/suite_$s.sh; [ -f "$f" ] || { echo "HARNESS: no such suite: $s"; rc=1; continue; }
  bash "$f" || rc=1; ran=$((ran+1))
done
echo; [ $rc = 0 ] && [ $ran -gt 0 ] && echo "HARNESS: ALL SUITES PASSED" || { echo "HARNESS: FAILURES (see FAIL lines above)"; rc=1; }
exit $rc
