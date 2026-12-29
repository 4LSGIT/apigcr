# Sourced by the d5 suites. Reuses the comms-archive harness as it stands (its lib.sh starts the
# stub API and points the REAL gcloud at it through an isolated config and a dead proxy; its
# t.sh holds the assertions) and adds only what differs for d5_bucket.sh: the script under
# test, its seam names, its log files and its bucket argument.
D5H=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
S0H=$D5H/../../commsArchive/s0_harness
export S0_SCRIPT=${D5_SCRIPT:-$D5H/../d5_bucket.sh}
export S0_PORT=${S0_PORT:-18610}          # not the s0 harness's default, so a stale stub of one never answers the other
. "$S0H/lib.sh"; . "$S0H/t.sh"
# the script's seams, from the values lib.sh and t.sh set for s0_infra.sh
export D5_GCS_PUBLIC=$S0_GCS_PUBLIC D5_POLL=$S0_POLL D5_SIGN_WAIT=$S0_SIGN_WAIT D5_CORS_WAIT=${D5_CORS_WAIT:-3} D5_TIMEOUT_DIV=$S0_TIMEOUT_DIV

BN=lsg-yc-docs-acme; BN2=lsg-yc-docs-other
# exact origins: what the OLD rule listed (old_rule below). ANY is the origin verify's preflight is sent from.
O1=https://app.4lsg.com; O2=https://docs.acme-law.example; O3=https://portal.acme-law.example
ANY=https://any-origin.example

# run STAGE BUCKET [ARG…]: t.sh's run, with this script's log name. Asserts the house rule on
# EVERY run: the last line is one GO or NO-GO line that agrees with the exit code.
run() {
  [ "$SKIP" = 1 ] && return 0
  : > "$WORK/calls.log"
  ( cd "$HOME" && timeout "${S0_RUN_LIMIT:-300}" bash "$SCRIPT" "$@" ) > "$OUT" 2>&1; RC=$?
  reap
  [ "$RC" = 124 ] && echo "HARNESS: the stage did not finish within ${S0_RUN_LIMIT:-300}s" >> "$OUT"
  LAST=$(grep . "$OUT" | tail -1)
  if [ $RC = 0 ]; then check "rc 0 ends with a GO line" 'case "$LAST" in *" — GO"*|*" — GO."*) ! printf "%s" "$LAST" | grep -q "NO-GO";; *) false;; esac'
  else check "rc $RC ends with a NO-GO line" 'printf "%s" "$LAST" | grep -q "NO-GO"'; fi
  RSTAGE=$1; check "log file written, ending on the same line" '[ -s "$HOME/d5_$RSTAGE.log" ] && [ "$(grep . "$HOME/d5_$RSTAGE.log" | tail -1)" = "$LAST" ]'
}
# `gcloud storage` does its work in worker processes. When the script's time limit stops gcloud,
# they live on (parent 1) and keep retrying the request: under a fault that fails for ever they
# would send it again the moment the next scenario clears the faults, into that scenario's fresh
# state (seen: R4's delete removed R4c's bucket). So every run ends by stopping the workers IT left
# behind, found by this harness's own process group: the suites stay deterministic, and the case
# itself (a write that lands after the script was told it failed) is scenario R4c.
REAPED=0
reap() {
  local pg pids
  pg=$(ps -o pgid= -p $$ | tr -d ' ')
  pids=$(ps -axo pid=,ppid=,pgid=,command= | awk -v pg="$pg" '$2 == 1 && $3 == pg && /multiprocessing/ { print $1 }')
  [ -z "$pids" ] && return 0
  kill $pids 2>/dev/null; sleep 0.3; kill -9 $pids 2>/dev/null
  REAPED=$((REAPED + $(printf '%s\n' "$pids" | grep -c .)))
  return 0
}
eval "$(declare -f scen | sed '1s/^scen/s0_scen/')"
scen() { reap; s0_scen "$@"; }
# refused STAGE [ARG…]: the arguments are refused before anything is called, by effect:
# exit 2, one NO-GO line, not one request reached the stub, its state is identical.
refused() {
  [ "$SKIP" = 1 ] && return 0
  snap before; : > "$WORK/calls.log"
  ( cd "$HOME" && timeout 60 bash "$SCRIPT" "$@" ) > "$OUT" 2>&1; RC=$?
  LAST=$(grep . "$OUT" | tail -1)
  check "refused with exit 2: $*" '[ "$RC" = 2 ]'
  check "one NO-GO line saying nothing was called: $*" 'printf "%s" "$LAST" | grep -q "NO-GO. Nothing was changed and nothing was called.$"'
  check "no request reached the stub: $*" '[ ! -s "$WORK/calls.log" ]'
  check "state unchanged: $*" same_state
}
# the stub's own view of the bucket (what Google would hold), independent of the script's read-back
bk() { printf "s['buckets']['%s']" "${1:-$BN}"; }
bucket_ok() { [ "$(st "b=$(bk ${1:-})['res']; ic=b['iamConfiguration']; out=(b['location'],b['storageClass'],ic['uniformBucketLevelAccess']['enabled'],ic['publicAccessPrevention'],b['softDeletePolicy']['retentionDurationSeconds'],'retentionPolicy' in b,'lifecycle' in b,b.get('versioning',{}).get('enabled',False),'encryption' in b)")" = '["US-EAST1", "STANDARD", true, "enforced", "2592000", false, false, false, false]' ]; }
buckets()   { st "sorted(s['buckets'])"; }
grant_obj() { [ "$(st "[b['role'] for b in $(bk ${1:-})['policy'].get('bindings',[]) if 'serviceAccount:'+SA in b['members']]")" = '["roles/storage.objectUser"]' ]; }
grant_tc()  { [ "$(st "[b['role'] for b in s['sa']['policy'].get('bindings',[]) if 'serviceAccount:'+SA in b['members']]")" = '["roles/iam.serviceAccountTokenCreator"]' ]; }
api_on()    { [ "$(st "'iamcredentials.googleapis.com' in s['services_enabled']")" = true ]; }
proj_pol()  { st "s['project_policy']['bindings']"; }
sa_pol()    { st "s['sa']['policy']"; }
# cors_is ORIGIN…: the bucket holds exactly ONE rule: these origins in this order, the three methods, the six headers, 3600
cors_is()   { local want; want=$(python3 -c 'import sys,json; print(json.dumps([{"maxAgeSeconds":3600,"method":["PUT","GET","HEAD"],"origin":sys.argv[1:],"responseHeader":["Content-Type","x-goog-if-generation-match","x-goog-meta-yc-path","x-goog-meta-yc-name","x-goog-content-length-range","ETag"]}], sort_keys=True))' "$@")
              [ "$(st "__import__('json').dumps($(bk)['res'].get('cors'), sort_keys=True)")" = "$want" ]; }
cors_any()  { cors_is '*'; }   # the rule the cors stage writes: its one origin is the wildcard
# old_rule ORIGIN…: the bucket holds the rule this script wrote before the any-origin decision (right in
# everything, with a list of exact origins). Two real buckets do: one origin on one, five on the other.
old_rule()  { [ "$SKIP" = 1 ] && return 0; spy "$(bk)['res']['cors']=[{'origin':$(python3 -c 'import sys,json; print(json.dumps(sys.argv[1:]))' "$@"),'method':['PUT','GET','HEAD'],'responseHeader':['Content-Type','x-goog-if-generation-match','x-goog-meta-yc-path','x-goog-meta-yc-name','x-goog-content-length-range','ETag'],'maxAgeSeconds':3600}]"; }
no_cors()   { [ "$(st "'cors' in $(bk ${1:-})['res']")" = false ]; }
# production as it is today: the comms archive stage already gave the service account the right
# to sign as itself and enabled the IAM Credentials API
prod_like() { spy "s['sa']['policy']['bindings']=[{'role':'roles/iam.serviceAccountTokenCreator','members':['serviceAccount:'+SA]}]; s['services_enabled'].append('iamcredentials.googleapis.com')"; }
# another tenant's finished bucket, to prove a stage on \$BN leaves it alone
other_tenant() { [ "$SKIP" = 1 ] && return 0; prep bucket $BN2; prep iam $BN2; prep cors $BN2; prep verify $BN2; }
other_snap()   { st "__import__('json').dumps($(bk $BN2), sort_keys=True)"; }
calls()     { grep -cE -- "$1" "$WORK/calls.log"; }
line_of()   { grep -nE -- "$1" "$WORK/calls.log" | head -1 | cut -d: -f1; }
