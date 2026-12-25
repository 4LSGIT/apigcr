#!/bin/bash
# Ctrl-C and a lost terminal in the middle of each stage, on a real pseudo-terminal; then the
# rerun finishes the job. Plus the whole sequence once on a pty with the REAL waits and time limits.
. "$(dirname "$0")/h.sh"
[ -n "${S0_SHARED:-}" ] || { stub_up || exit 1; trap stub_down EXIT; }
# pty MODE TRIGGER STAGE BUCKET [ARG…]: the stage on a terminal, interrupted at TRIGGER
pty() {
  [ "$SKIP" = 1 ] && return 0
  : > "$WORK/calls.log"; PSTAGE=$3
  ( cd "$HOME" && python3 "$S0H/ptyrun.py" "$OUT" "$1" "$2" 120 -- bash "$SCRIPT" "${@:3}" ); RC=$?
  LAST=$(grep . "$OUT" | tail -1 | tr -d '\r')
}
intr() { [ "$SKIP" = 1 ] && return 0; [ -n "${S0_SHOW:-}" ] && { echo "----- out:"; cat "$OUT"; echo "----- log file:"; tail -5 "$HOME/d5_$PSTAGE.log"; echo "----- end"; }
         check "interrupted, says so" 'has "--- interrupted"'; check "ends NO-GO naming the bucket" 'lastm "NO-GO" && lastm "$BN"'; check "exit 130" '[ "$RC" = 130 ]'
         check "the log file ends on the same NO-GO line" '[ "$(grep . "$HOME/d5_$PSTAGE.log" | tail -1)" = "$LAST" ]'; }
# ptyf MODE CALL-REGEX STAGE BUCKET [ARG…]: the interrupt comes while the request matching CALL-REGEX
# is IN FLIGHT: the trigger is its line in the stub's call log, written when the request arrives
# (a trigger on the stage's output fires while gcloud is still starting, before anything is sent).
ptyf() { PTY_TRIGGER_FILE=$WORK/calls.log pty "$@"; }
# slow MATCH MODE [SECONDS]: hang = the request waits and never lands; after_hang = it lands at once
# and its answer waits (the stub holds its lock meanwhile: `settle` before the rerun).
slow() { SLOW=${3:-20}; faults "[{\"match\":\"$1\",\"mode\":\"$2\",\"seconds\":$SLOW,\"count\":1}]"; }
settle() { [ "$SKIP" = 1 ] && return 0; sleep "$SLOW"; faults '[]'; }

scen "K0 the whole sequence on a terminal, real waits and time limits"
[ "$SKIP" = 1 ] || ( unset D5_POLL D5_SIGN_WAIT D5_CORS_WAIT D5_TIMEOUT_DIV
  for x in "precheck $BN" "bucket $BN" "iam $BN" "cors $BN $O1 $O2" "verify $BN" "status $BN" "rollback $BN" "status $BN"; do
    pty none x $x; [ "$RC" = 0 ] || { echo "  FAIL [K0] $x rc=$RC: $LAST"; exit 1; }
    printf '%s' "$LAST" | grep -q " — GO" || { echo "  FAIL [K0] $x: $LAST"; exit 1; }
  done ); K0RC=$?; [ "$SKIP" = 1 ] && K0RC=0; check "every stage GO on a pty with the real settings" '[ $K0RC = 0 ]'
check "and the bucket is gone again after its rollback" '[ "$(buckets)" = "[]" ]'

scen "K1 Ctrl-C while the bucket create is in flight (it lands): rerun GO, creates nothing"
slow '^POST api.localhost/storage/v1/b$' after_hang 5
ptyf int 'POST api.localhost/storage/v1/b\?' bucket $BN; intr
check "the create had landed" bucket_ok
settle; run bucket $BN; check "rerun GO" 'lastm "BUCKET OK"'; check "bucket exact" bucket_ok; check "rerun created nothing" '[ -z "$(mutations)" ]'

scen "K2 Ctrl-C while the bucket grant is in flight (it does not land): rerun GO"
prep bucket $BN; slow "^PUT api.localhost/storage/v1/b/$BN/iam\$" hang
ptyf int "PUT api.localhost/storage/v1/b/$BN/iam" iam $BN; intr
check "no grant yet" '! grant_obj'
faults '[]'; run iam $BN; check "rerun GO" 'lastm "IAM OK"'; check "grant there" grant_obj

scen "K2b Ctrl-C while the self-signing grant is in flight (it does not land): rerun GO"
prep bucket $BN; slow "setIamPolicy" hang
ptyf int "setIamPolicy" iam $BN; intr
check "the bucket grant stays, no self grant yet" 'grant_obj && ! grant_tc'
faults '[]'; run iam $BN; check "rerun GO" 'lastm "IAM OK"'; check "both grants" 'grant_obj && grant_tc'

scen "K3 Ctrl-C while the CORS write is in flight (it lands): rerun GO with nothing left to write"
prep bucket $BN; prep iam $BN; slow "^PATCH api.localhost/storage/v1/b/$BN\$" after_hang 5
ptyf int "PATCH api.localhost/storage/v1/b/$BN\?" cors $BN $O1 $O2; intr
check "the NO-GO line names the rerun with its origins" 'lastm "Rerun: bash ~/d5_bucket.sh cors $BN $O1 $O2 "'
check "the write had landed" "cors_is $O1 $O2"
settle; run cors $BN $O1 $O2; check "rerun GO, no change" 'lastm "CORS OK.*\(no change\) — GO"'; check "stub holds it" "cors_is $O1 $O2"; check "rerun wrote nothing" '[ -z "$(mutations)" ]'

scen "K4 Ctrl-C while signing in verify: rerun GO"
prep bucket $BN; prep iam $BN; prep cors $BN $O1; slow ":signBlob" hang
ptyf int ":signBlob" verify $BN; intr
faults '[]'; run verify $BN; check "rerun GO" 'lastm "VERIFY OK"'

scen "K5 Ctrl-C while the rollback's bucket delete is in flight (it lands): rerun GO"
prep bucket $BN; prep iam $BN; prep cors $BN $O1; slow "^DELETE api.localhost/storage/v1/b/$BN\$" after_hang 5
ptyf int "DELETE api.localhost/storage/v1/b/$BN\?" rollback $BN; intr
check "the delete had landed" '[ "$(buckets)" = "[]" ]'
settle; run rollback $BN; check "rerun GO" 'lastm "ROLLED BACK"'; check "rerun wrote nothing" '[ -z "$(mutations)" ]'

scen "K6 terminal lost while the CORS write is in flight (it lands): rerun GO"
prep bucket $BN; prep iam $BN; slow "^PATCH api.localhost/storage/v1/b/$BN\$" after_hang 5
ptyf hup "PATCH api.localhost/storage/v1/b/$BN\?" cors $BN $O1
check "stopped (not finished)" '[ "$RC" != 0 ]'
settle; run cors $BN $O1; check "rerun GO, no change" 'lastm "CORS OK.*\(no change\) — GO"'; check "stub holds it" "cors_is $O1"

scen "K7 Ctrl-C in precheck, during a read whose output is redirected: nothing changed"
slow 'serviceAccounts/[^:]*$' hang
snap before; ptyf int 'GET api.localhost/v1/projects/[^ ]*/serviceAccounts/[^: ]*\?' precheck $BN; intr; check "nothing changed" same_state
summary interrupts
[ $FAILN = 0 ]
