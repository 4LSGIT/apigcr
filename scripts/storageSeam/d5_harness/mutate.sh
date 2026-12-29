#!/bin/bash
# Mutation check: break d5_bucket.sh one guard at a time; the named scenarios must FAIL.
# A mutant is killed only by run.sh's EXIT CODE together with a failed scenario check; a mutant
# that survives means those scenarios do not really test that guard.
#   bash mutate.sh            all mutants      bash mutate.sh m_n1   one mutant
HD=$(cd "$(dirname "$0")" && pwd); SRC=$HD/../d5_bucket.sh
M=$(mktemp -d "${TMPDIR:-/tmp}/d5m.XXXXXX"); trap 'rm -rf "$M"' EXIT
KILLED=0; SURVIVED=0; BROKEN=0; N=0
# mutant NAME SUITE SCENARIO-REGEX OLD NEW   (OLD must occur exactly once in the script)
mutant() {
  [ -n "${ONLY:-}" ] && [ "$1" != "$ONLY" ] && return 0
  N=$((N+1))
  python3 - "$SRC" "$M/$1.sh" "$4" "$5" <<'PY' || { echo "   $1: anchor not found exactly once — mutant BROKEN"; BROKEN=$((BROKEN+1)); return 0; }
import sys
s = open(sys.argv[1]).read(); old, new = sys.argv[3], sys.argv[4]
if s.count(old) != 1 or old == new: sys.exit(1)
open(sys.argv[2], 'w').write(s.replace(old, new))
PY
  cmp -s "$SRC" "$M/$1.sh" && { echo "   $1: the mutant equals the script — BROKEN"; BROKEN=$((BROKEN+1)); return 0; }
  bash -n "$M/$1.sh" || { echo "   $1: mutant has a syntax error — BROKEN"; BROKEN=$((BROKEN+1)); return 0; }
  [ -n "${D5_ANCHORS:-}" ] && { echo "   anchor ok: $1"; return 0; }   # D5_ANCHORS=1: check every anchor, run nothing
  # S0_GATE: a machine-wide gate script; each mutant's run takes one cpu slot through it
  D5_SOURCE="$M/$1.sh" S0_ONLY="$3" ${S0_GATE:+bash "$S0_GATE" cpu "storage/D5: mutant $1" --} bash "$HD/run.sh" "$2" > "$M/$1.out" 2>&1; local rc=$?
  [ -n "${D5_MUTDIR:-}" ] && { mkdir -p "$D5_MUTDIR"; cp "$M/$1.out" "$D5_MUTDIR/$1.out"; }
  if ! grep -q '^## ' "$M/$1.out"; then   # no scenario ran: the regex matched nothing, or the harness failed
    BROKEN=$((BROKEN+1)); echo "   BROKEN:   $1 — no scenario ran ($2 / $3): $(grep -v '^$' "$M/$1.out" | tail -1 | cut -c1-150)"
  elif [ $rc = 0 ]; then
    SURVIVED=$((SURVIVED+1)); echo "   SURVIVED: $1 ($2 / $3)"
  elif grep -q 'FAIL \[' "$M/$1.out"; then
    KILLED=$((KILLED+1)); echo "   killed:   $1 (exit $rc) — $(grep -m1 'FAIL \[' "$M/$1.out" | sed 's/^ *//' | cut -c1-150)"
  else  # run.sh failed without a scenario failing: the harness, not the mutant
    BROKEN=$((BROKEN+1)); echo "   BROKEN:   $1 — the harness failed, not a scenario: $(grep -v '^$' "$M/$1.out" | tail -1 | cut -c1-150)"
  fi
}
ONLY=${1:-}
echo "### the arguments (suite names)"
mutant m_n1 names '^N0 ' 'case "$b" in "$PREFIX"?*) ;; *) echo "this script only touches buckets named $PREFIX<tenant>"; return;; esac' ':'
mutant m_n2 names '^N0 ' 'case "$b" in *[!abcdefghijklmnopqrstuvwxyz0123456789-]*) echo "a bucket name here holds only lowercase letters, digits and hyphens"; return;; esac' ':'
mutant m_n3 names '^N0 ' '[ ${#b} -ge 3 ] && [ ${#b} -le 63 ] || {' 'true || {'
mutant m_n4 names '^N0 ' 'case "$b" in *-) echo "a bucket name ends with a letter or a digit"; return;; esac' ':'
mutant m_n5 names '^N4 ' '[ -n "$b" ] || { echo "no bucket name was given"; return; }' ':'
mutant m_n6 names '^N0 ' '[ -z "$why" ] || refuse "BUCKET NAME' 'true || refuse "BUCKET NAME'
mutant m_n7 names '^N6 ' '  *) [ $# = 0 ] || refuse' '  *) true || refuse'
mutant m_n8 names '^N6 ' '      *) refuse "ROLLBACK — unknown part' '      *) PARTS="cors iam bucket"; true || refuse "ROLLBACK — unknown part'
mutant m_n9 names '^N6 ' '    [ $# -le 1 ] || refuse "ROLLBACK TAKES' '    true || refuse "ROLLBACK TAKES'
mutant m_n10 names '^N5 ' '  *) usage; echo; refuse "UNKNOWN COMMAND' '  *) usage; echo; CMD=status; true || refuse "UNKNOWN COMMAND'
mutant m_n11 names '^N4 ' 'refuse() { echo "$1 — NO-GO. Nothing was changed and nothing was called."; exit 2; }' 'refuse() { echo "$1 — NO-GO. Nothing was changed and nothing was called."; exit 1; }'
mutant m_o1 names '^O0 ' '    [ $# = 0 ] || refuse "CORS TAKES NO ORIGIN' '    true || refuse "CORS TAKES NO ORIGIN'
mutant m_o2 names '^O2 ' '    [ $# = 0 ] || refuse "CORS TAKES NO ORIGIN' '    true || refuse "CORS TAKES NO ORIGIN'
mutant m_o3 names '^O1 ' 'so none is named (got $# more word(s)). Run: bash ~/d5_bucket.sh cors $B (to remove CORS' 'so none is named (got $# more word(s)). Run: bash ~/d5_bucket.sh cors $B https://app.4lsg.com (to remove CORS'
mutant m_o4 names '^N5 ' "usage()  { sed -n '2,32p'" "usage()  { sed -n '2,33p'"
mutant m_o5 names '^N5 ' '#   bash ~/d5_bucket.sh cors     <bucket>   browser uploads' '#   bash ~/d5_bucket.sh cors     <bucket> <origin>   browser uploads'
echo "### precheck / status (suite readonly)"
mutant m_p1 readonly '^P3 ' '    chk("soft delete (seconds)"; ((.softDeletePolicy.retentionDurationSeconds // "0") | tostring); "2592000"),' ''
mutant m_p2 readonly '^P2 ' 'then BSTATE=taken' 'then BSTATE=absent'
mutant m_p3 readonly '^P2 ' 'else nogo ""; echo "PRECHECK: $FAILS problem(s) above — nothing was changed — NO-GO. Send this log to the manager."; exit 1; fi' 'else nogo ""; echo "PRECHECK: $FAILS problem(s) above — nothing was changed — NO-GO. Send this log to the manager."; fi'
mutant m_p4 readonly '^P1 ' '  say "APIs"' '  say "APIs"; g 60 services enable $API_IC'
mutant m_p5 readonly '^P11 ' 'timeout --foreground "$t" gcloud' 'gcloud'
mutant m_p6 readonly '^P4 ' '    chk("versioning"; (.versioning.enabled // false); false),' ''
mutant m_p7 readonly '^P4 ' '    chk("public access prevention"; (.iamConfiguration.publicAccessPrevention // "inherited"); "enforced"),' ''
mutant m_p8 readonly '^P4 ' '    chk("uniform bucket-level access"; (.iamConfiguration.uniformBucketLevelAccess.enabled // false); true),' ''
mutant m_p9 readonly '^P4 ' '    chk("default storage class"; .storageClass; "STANDARD"),' ''
mutant m_p10 readonly '^P4 ' '    chk("lifecycle rules"; ((.lifecycle.rule // []) | length); 0),' ''
mutant m_p11 readonly '^P4 ' '    chk("retention policy"; (.retentionPolicy // null); null),' ''
mutant m_p12 readonly '^P4b ' '    chk("location"; .location; "US-EAST1"),' ''
mutant m_p13 readonly '^P7 ' '      [ -z "$(public_members)" ] || bad "public members on the bucket in:' '      true || bad "public members on the bucket in:'
mutant m_p14 readonly '^P7b ' '. == "allUsers" or . == "allAuthenticatedUsers"' '. == "allUsers"'
mutant m_p15 readonly '^P7 ' '      [ -z "$(sa_other_roles)" ] || bad "the service account holds other roles' '      true || bad "the service account holds other roles'
mutant m_p16 readonly '^P9 ' 'elif ($c | length) != 1 then "CORS rules: there are \($c | length), must be one"' 'elif false then "CORS rules: there are \($c | length), must be one"'
mutant m_p17 readonly '^P9b ' '          (if ($r.origin // []) == [$o] then empty else' '          (if true then empty else'
mutant m_p18 readonly '^P9b ' '        | same("CORS methods"; ($r.method // []); ($m | split(" "))),' '        | empty,'
mutant m_p19 readonly '^P9b ' '          same("CORS response headers"; ($r.responseHeader // []); ($h | split(" "))),' ''
mutant m_p20 readonly '^P9b ' '          (if ($r.maxAgeSeconds // null) == $age then empty else' '          (if true then empty else'
mutant m_p21 readonly '^S5 ' 'else echo "STATUS — read-only, nothing was changed; $FAILS problem(s) above — NO-GO. Send this log to the manager."; exit 1; fi' 'else echo "STATUS — read-only, nothing was changed; $FAILS problem(s) above — NO-GO. Send this log to the manager."; fi'
mutant m_p22 readonly '^S3 ' 'elif [ $need_cors = 1 ]; then NEXT=cors;' 'elif false; then NEXT=cors;'
mutant m_p23 readonly '^S3b ' '    if [ $need_iam = 1 ]; then NEXT=iam; elif' '    if false; then NEXT=iam; elif'
mutant m_p24 readonly '^S2p ' '{ note "the service account has no $ROLE_OBJ on the bucket yet"; need_iam=1; }' '{ note "the service account has no $ROLE_OBJ on the bucket yet"; }'
mutant m_p25 readonly '^S1 ' 'cmdline() { echo "bash ~/d5_bucket.sh $1 $B"; }' 'cmdline() { echo "bash ~/d5_bucket.sh $1"; }'
mutant m_p28 readonly '^P9d ' '    elif cors_old; then note "CORS is the old rule' '    elif false; then note "CORS is the old rule'
mutant m_p29 readonly '^P9d ' 'the cors stage puts the any-origin rule in its place"; need_cors=1' 'the cors stage puts the any-origin rule in its place"'
mutant m_p30 readonly '^P9f ' '&& [ "$(cors_wrong | grep -c .)" = 1 ] && jq -e' '&& jq -e'
mutant m_p35 readonly '^P9 ' '  [ "$(cors_rules)" = 1 ] && [ "$(cors_wrong | grep -c .)" = 1 ]' '  [ "$(cors_wrong | grep -c .)" = 1 ]'
mutant m_p31 readonly '^P9e ' 'length > 0 and all(.[]; test("^https://' 'length > 0 and any(.[]; test("^https://'
mutant m_p32 readonly '^P9g ' 'length > 0 and all(.[]; test("^https://' 'length > 0 and all(.[]; test("^https?://'
mutant m_p33 readonly '^P9c ' 'CORS_ORIGIN="*"' 'CORS_ORIGIN="https://app.4lsg.com"'
mutant m_p34 readonly '^S4b ' '    elif cors_old; then note "CORS is the old rule' '    elif cors_old; then bad "CORS is the old rule'
mutant m_p26 readonly '^P5 ' '&& ok "exists and is enabled" || bad "the service account is DISABLED"' '&& ok "exists and is enabled" || note "the service account is DISABLED"'
mutant m_p27 readonly '^P8 ' '      grep -qx $t "$TMP/apis.txt" && ok "$t enabled" || bad "$t is not enabled"; done' '      grep -qx $t "$TMP/apis.txt" && ok "$t enabled" || note "$t is not enabled"; done'
echo "### bucket"
mutant m_b1 stages '^B1 ' ' --uniform-bucket-level-access --public-access-prevention --soft-delete-duration=30d' ' --uniform-bucket-level-access --soft-delete-duration=30d'
mutant m_b2 stages '^B1 ' ' --uniform-bucket-level-access --public-access-prevention --soft-delete-duration=30d' ' --uniform-bucket-level-access --public-access-prevention'
mutant m_b3 stages '^B1 ' '--default-storage-class=STANDARD \' '--default-storage-class=ARCHIVE \'
mutant m_b4 stages '^B1 ' ' --uniform-bucket-level-access --public-access-prevention --soft-delete-duration=30d' ' --public-access-prevention --soft-delete-duration=30d'
mutant m_b5 stages '^B1 ' '--project=$P --location=$R --default-storage-class' '--project=$P --location=US --default-storage-class'
mutant m_b6 stages '^B1 ' '      bucket_state
      [ "$BSTATE" = present ] || stop "the bucket was not created (see above)." ;;' '      g 60 storage buckets update "gs://$B" --versioning; bucket_state
      [ "$BSTATE" = present ] || stop "the bucket was not created (see above)." ;;'
mutant m_b7 stages '^B2 ' '    nogo "BUCKET EXISTS BUT IS NOT AS SPECIFIED — NO-GO. Nothing was changed; it is not fixed automatically. Send this log to the manager."
    exit 1' '    :'
mutant m_b8 stages '^B7 ' 'g 180 storage buckets create "gs://$B" --project=$P' 'g 180 storage buckets update "gs://lsg-yc-docs-other" --versioning; g 180 storage buckets create "gs://$B" --project=$P'
echo "### iam"
mutant m_i1 stages '^I1 ' 'ROLE_OBJ=roles/storage.objectUser;' 'ROLE_OBJ=roles/storage.objectAdmin;'
mutant m_i2 stages '^I1 ' 'g 120 storage buckets add-iam-policy-binding "gs://$B" --member="serviceAccount:$SA" --role=$ROLE_OBJ --format=none; rc=$?' 'g 120 projects add-iam-policy-binding $P --member="serviceAccount:$SA" --role=$ROLE_OBJ --condition=None --format=none; rc=$?'
mutant m_i3 stages '^I1 ' '  if has_binding "$TMP/sapol.json" $ROLE_TC "serviceAccount:$SA"; then echo "already granted"' '  if true; then echo "already granted"'
mutant m_i4 stages '^I1 ' '  if api_enabled $API_IC; then echo "already enabled"' '  if true; then echo "already enabled"'
mutant m_i5 stages '^I3 ' '  [ -z "$(sa_other_roles)" ] || stop "the service account already holds other roles' '  true || stop "the service account already holds other roles'
mutant m_i6 stages '^I3b ' '  [ -z "$(public_members)" ] || stop "the bucket grants a public member' '  true || stop "the bucket grants a public member'
mutant m_i7 stages '^I1p ' '  if has_binding "$TMP/sapol.json" $ROLE_TC "serviceAccount:$SA"; then echo "already granted"' '  if false; then echo "already granted"'
mutant m_i8 stages '^I2b ' '  [ -z "$(bucket_wrong)" ] || stop "gs://$B is not as specified. Run: $(cmdline bucket) (it names the field)"' '  true || stop "gs://$B is not as specified. Run: $(cmdline bucket) (it names the field)"'
mutant m_i9 stages '^I7 ' 'g 120 storage buckets add-iam-policy-binding "gs://$B" --member="serviceAccount:$SA" --role=$ROLE_OBJ --format=none; rc=$?' 'g 120 storage buckets add-iam-policy-binding "gs://lsg-yc-docs-other" --member="serviceAccount:$SA" --role=roles/storage.objectViewer --format=none; g 120 storage buckets add-iam-policy-binding "gs://$B" --member="serviceAccount:$SA" --role=$ROLE_OBJ --format=none; rc=$?'
mutant m_i10 stages '^I5b ' '    has_binding "$TMP/bpol.json" $ROLE_OBJ "serviceAccount:$SA" || stop "the grant is not in the bucket'"'"'s policy"' '    true || stop "the grant is not in the bucket'"'"'s policy"'
echo "### cors"
mutant m_c1 stages '^C1 ' 'CORS_METHODS="PUT GET HEAD"' 'CORS_METHODS="PUT GET"'
mutant m_c2 stages '^C1 ' 'x-goog-meta-yc-name x-goog-content-length-range ETag"' 'x-goog-meta-yc-name x-goog-content-length-range"'
mutant m_c14 stages '^V1 ' 'x-goog-meta-yc-path x-goog-meta-yc-name x-goog-content-length-range ETag"' 'x-goog-meta-yc-path x-goog-content-length-range ETag"'
mutant m_c15 stages '^C1 ' 'CORS_METHODS="PUT GET HEAD"' 'CORS_METHODS="PUT POST GET HEAD"'
mutant m_c3 stages '^C1 ' 'CORS_AGE=3600' 'CORS_AGE=60'
mutant m_c4 stages '^C1 ' '  if [ "$was" = ours ]; then' '  if false; then'
mutant m_c5 stages '^C2 ' '    elif cors_old; then was=old; change=' '    elif false; then was=old; change='
mutant m_c6 stages '^C7b ' '    if [ -z "$w" ]; then was=ours' '    if true; then was=ours'
mutant m_c7 stages '^C4 ' '    [ "$(cors_rules)" = 1 ] && [ -z "$(cors_wrong)" ] || stop' '    true || stop'
mutant m_c8 stages '^C3b ' '  [ -z "$(bucket_wrong)" ] || stop "gs://$B is not as specified. Run: $(cmdline bucket) (it names the field)"' '  true || stop "gs://$B is not as specified. Run: $(cmdline bucket) (it names the field)"'
mutant m_c9 stages '^C1 ' 'CORS_ORIGIN="*"' 'CORS_ORIGIN="https://app.4lsg.com"'
mutant m_c10 stages '^C1 ' '      '"'"'[{origin: [$o], method' '      '"'"'[{origin: [$o, "https://app.4lsg.com"], method'
mutant m_c11 stages '^C2 ' '          (if ($r.origin // []) == [$o] then empty else' '          (if true then empty else'
mutant m_c12 stages '^C4 ' '  nogo "CORS NOT DONE — NO-GO. Rerun: $(cmdline cors) (it reads' '  nogo "CORS NOT DONE — NO-GO. Rerun: $(cmdline verify) (it reads'
mutant m_c13 stages '^C9 ' '    g 120 storage buckets update "gs://$B" --cors-file="$TMP/cors.json"; rc=$?' '    g 120 storage buckets update "gs://lsg-yc-docs-other" --cors-file="$TMP/cors.json"; g 120 storage buckets update "gs://$B" --cors-file="$TMP/cors.json"; rc=$?'
mutant m_c16 stages '^C2 ' 'change="it replaced the old rule, which allowed exactly: $(cors_origins' 'change="it replaced the old rule, which allowed exactly: $(true'
mutant m_c17 stages '^C7d ' 'length > 0 and all(.[]; test("^https://' 'length > 0 and any(.[]; test("^https://'
mutant m_c18 stages '^C4b ' '    [ "$(cors_rules)" = 1 ] && [ -z "$(cors_wrong)" ] || stop' '    [ "$(cors_rules)" = 1 ] || stop'
mutant m_c20 stages '^C7c ' '  [ "$(cors_rules)" = 1 ] && [ "$(cors_wrong | grep -c .)" = 1 ]' '  [ "$(cors_wrong | grep -c .)" = 1 ]'
mutant m_c19 stages '^C1 ' '    [ "$was" != none ] || change="set; there was no CORS before "' '    :'
echo "### verify"
mutant m_v1 stages '^V4 ' '  case $c1 in 401|403) ok' '  case $c1 in 401|403|200) ok'
mutant m_v2 stages '^V4 ' '  case $c2 in 401|403) ok' '  case $c2 in 401|403|200) ok'
mutant m_v3 stages '^V9 ' '[ "$ts" != "$su" ] && [ "$ct" = 403 ] && ok' 'true && ok'
mutant m_v4 stages '^V7 ' 'NEED_PERMS="storage.objects.create storage.objects.get storage.objects.list storage.objects.delete"' 'NEED_PERMS="storage.objects.create storage.objects.get storage.objects.delete"'
mutant m_v5 stages '^V2 ' '[ "$(jq -r '"'"'.md5Hash'"'"' "$TMP/probe.json")" = "$md5" ] && ok "present, content as written"' 'true && ok "present, content as written"'
mutant m_v6 stages '^V2 ' '    nogo ""; echo "VERIFY: $FAILS problem(s) above — NO-GO. Send this log to the manager."; exit 1' '    nogo ""; echo "VERIFY: $FAILS problem(s) above — NO-GO. Send this log to the manager."'
mutant m_v7 stages '^V3 ' '    echo "  you cannot impersonate the service account — signing proof deferred' '    bad "you cannot impersonate"; echo "  you cannot impersonate the service account — signing proof deferred'
mutant m_v8 stages '^V10 ' '  if [ "$(cors_rules)" = 0 ]; then bad "no CORS on the bucket' '  if [ "$(cors_rules)" = 0 ]; then note "no CORS on the bucket'
mutant m_v9 stages '^V11 ' '  elif cors_old; then bad "the bucket holds the old CORS rule' '  elif cors_old; then note "the bucket holds the old CORS rule'
mutant m_v9b stages '^V13e ' '  elif [ -z "$cw" ]; then ok "one rule: ${CORS_METHODS} from any origin' '  elif true; then ok "one rule: ${CORS_METHODS} from any origin'
mutant m_v10 stages '^V12 ' '    pf_allows "$ANY_ORIGIN" && ok "preflight (PUT + upload headers) from $ANY_ORIGIN: HTTP $PF_CODE, allowed' '    true && ok "preflight (PUT + upload headers) from $ANY_ORIGIN: HTTP $PF_CODE, allowed'
mutant m_v11 stages '^V11 ' '    pf_allows "$ANY_ORIGIN" && ok "preflight (PUT + upload headers) from $ANY_ORIGIN: HTTP $PF_CODE, allowed' '    true && ok "preflight (PUT + upload headers) from $ANY_ORIGIN: HTTP $PF_CODE, allowed'
mutant m_v29 stages '^V1b ' '[ "$PF_ORIGIN" = "$1" ] || [ "$PF_ORIGIN" = "*" ] || return 1' '[ "$PF_ORIGIN" = "$1" ] || return 1'
mutant m_v30 stages '^V1 ' '[ "$PF_ORIGIN" = "$1" ] || [ "$PF_ORIGIN" = "*" ] || return 1' '[ "$PF_ORIGIN" = "*" ] || return 1'
mutant m_v31 stages '^V11 ' '      [ -z "$cw" ] || break   # the rule itself' '      :   # the rule itself'
mutant m_v32 stages '^V10 ' '  if [ "$(cors_rules)" != 0 ]; then
    local t1=$SECONDS' '  if true; then
    local t1=$SECONDS'
mutant m_v33 stages '^V1 ' 'ANY_ORIGIN=https://any-origin.example' 'ANY_ORIGIN=https://app.4lsg.com'
mutant m_v35 stages '^V1 ' 'and browser uploads from any origin all as specified — GO.' 'and browser uploads from 1 origin(s) all as specified — GO.'
mutant m_v36 stages '^V12 ' '      [ $((SECONDS - t1)) -ge "$CORS_WAIT" ] && break
      echo "  preflight from $ANY_ORIGIN' '      break
      echo "  preflight from $ANY_ORIGIN'
mutant m_v12 stages '^V13d ' 'case ",$PF_METHODS," in *,PUT,*) return 0;; esac; return 1; }' 'return 0; }'
mutant m_v13 stages '^V11b ' '[ "$PF_ORIGIN" = "$1" ] || [ "$PF_ORIGIN" = "*" ] || return 1' 'true'
mutant m_v25 stages '^V13f ' 'case ",$PF_HEADERS," in *",$h,"*) ;; *) return 1;; esac; done' 'case ",$PF_HEADERS," in *",$h,"*) ;; *) ;; esac; done'
mutant m_v26 stages '^V1 ' '-H "Access-Control-Request-Headers: ${UPLOAD_HEADERS// /,}"' '-H "Access-Control-Request-Headers: content-type"'
mutant m_v27 stages '^V13e ' 'UPLOAD_HEADERS="content-type x-goog-content-length-range x-goog-if-generation-match x-goog-meta-yc-name x-goog-meta-yc-path"' 'UPLOAD_HEADERS="content-type x-goog-if-generation-match x-goog-meta-yc-path"'
mutant m_v28 stages '^V13g ' "| tail -1 | tr -d ' ' | tr 'A-Z' 'a-z')" "| tail -1 | tr -d ' ')"
mutant m_v14 stages '^V1 ' '-X OPTIONS -H "Origin: $1" \' '-X OPTIONS -H "Origin: https://app.4lsg.com" \'
mutant m_v15 stages '^V5 ' '    [ "$cs" = 200 ] && cmp -s "$TMP/signed.out" "$TMP/probe.txt" && ok' '    true && ok'
mutant m_v16 stages '^V2 ' '    [ "$cs" = 200 ] && cmp -s "$TMP/signed.out" "$TMP/probe.txt" && ok' '    [ "$cs" = 200 ] && ok'
mutant m_v17 stages '^V6b ' '&& ok "the service account may sign as itself" || bad "no $ROLE_TC' '&& ok "the service account may sign as itself" || note "no $ROLE_TC'
mutant m_v18 stages '^V4b ' '&& ok "no public member in the bucket policy" || bad' '&& ok "no public member in the bucket policy" || note'
mutant m_v19 stages '^V8 ' '      [ -z "$miss" ] && ok "as the service account, on gs://$B: create, get, list, delete all allowed" || bad' '      true && ok "as the service account, on gs://$B: create, get, list, delete all allowed" || bad'
mutant m_v20 stages '^V6 ' 'api_enabled $API_IC && { ok "$API_IC enabled"; apiok=1; } || bad "$API_IC is not enabled"' 'api_enabled $API_IC && { ok "$API_IC enabled"; apiok=1; } || note "$API_IC is not enabled"'
mutant m_v21 stages '^V1 ' "PROBE_TEXT='YisraCase document storage D5 probe object. Not client data. " "PROBE_TEXT='YisraCase document storage D5 probe object. "
mutant m_v22 stages '^V1 ' '--impersonate-service-account="$SA" --duration=5m --format='"'"'value(signed_url)'"'"' > "$TMP/signed.txt"; then' '--duration=5m --format='"'"'value(signed_url)'"'"' > "$TMP/signed.txt"; then'
mutant m_v23 stages '^V16 ' '    local rc; g 120 storage cp "$TMP/probe.txt" "gs://$B/$PROBE" --content-type=text/plain; rc=$?; timedout $rc' '    local rc; g 120 storage cp "$TMP/probe.txt" "gs://lsg-yc-docs-other/_d5/probe2.txt" --content-type=text/plain; g 120 storage cp "$TMP/probe.txt" "gs://$B/$PROBE" --content-type=text/plain; rc=$?; timedout $rc'
mutant m_v24 stages '^V5 ' '    has_binding "$TMP/bpol.json" $ROLE_OBJ "serviceAccount:$SA" && ok "$ROLE_OBJ on gs://$B for the service account" || bad' '    true && ok "$ROLE_OBJ on gs://$B for the service account" || bad'
echo "### rollback"
mutant m_r12 stages '^R3d ' '          g 120 storage buckets update "gs://$B" --clear-cors || showerr' '          true'
mutant m_r1 stages '^R2' '      if grep -vqx "$PROBE" "$TMP/objs.txt"; then' '      if false; then'
mutant m_r2 stages '^R1 ' '        echo "  the self-signing grant and $API_IC are left as they are' '        g 120 iam service-accounts remove-iam-policy-binding "$SA" --member="serviceAccount:$SA" --role=$ROLE_TC --condition=None --format=none; echo "  the self-signing grant and $API_IC are left as they are'
mutant m_r3 stages '^R1 ' '"") PARTS="cors iam bucket";;' '"") PARTS="bucket iam cors";;'
mutant m_r4 stages '^R3 ' '          g 120 storage buckets update "gs://$B" --clear-cors || showerr' '          true'
mutant m_r5 stages '^R3b ' '          g 120 storage buckets remove-iam-policy-binding "gs://$B" --member="serviceAccount:$SA" --role=$ROLE_OBJ --format=none || showerr' '          true'
mutant m_r6 stages '^R3c ' '          [ "$BSTATE" = absent ] || g 300 storage buckets delete "gs://$B" || showerr' '          true'
mutant m_r7 stages '^R6 ' '          [ "$BSTATE" = absent ] || g 300 storage buckets delete "gs://$B" || showerr' '          g 300 storage buckets update "gs://lsg-yc-docs-other" --clear-cors; [ "$BSTATE" = absent ] || g 300 storage buckets delete "gs://$B" || showerr'
mutant m_r8 stages '^R3 ' '    case "${1:-}" in "") PARTS="cors iam bucket";; cors|iam|bucket) PARTS=$1;;' '    case "${1:-}" in "") PARTS="cors iam bucket";; cors|iam|bucket) PARTS="cors iam";;'
mutant m_r9 stages '^R4c ' '          [ "$BSTATE" = absent ] || g 300 storage buckets delete "gs://$B" || showerr' '          g 300 storage buckets delete "gs://$B" || { showerr; stop "could not delete the bucket"; }'
mutant m_r10 stages '^R4d ' '            g 120 storage rm "gs://$B/$PROBE" || showerr' '            g 120 storage rm "gs://$B/$PROBE" || { showerr; stop "could not delete the probe object"; }'
mutant m_r11 stages '^R4e ' '              [ -s "$TMP/objs.txt" ] && stop "the bucket still holds objects' '              false && stop "the bucket still holds objects'
echo "### interrupts"
mutant m_k1 interrupts '^K1 ' "  trap 'echo >&3; echo \"--- interrupted\" >&3; exit 130' INT" "  :"
mutant m_k2 interrupts '^K7 ' "  trap 'echo >&3; echo \"--- interrupted\" >&3; exit 130' INT" "  trap 'echo; echo \"--- interrupted\"; exit 130' INT"
mutant m_k3 interrupts '^K3 ' "  trap 'rc=\$?; rm -rf \"\$TMP\"; if [ \$rc -ne 0 ] && [ -n \"\$NOGO\" ]; then echo >&3; echo \"\$NOGO\" >&3; fi' EXIT" "  trap 'rm -rf \"\$TMP\"' EXIT"
echo "### a timed-out gcloud must not hang the stage"
mutant m_g1 stages '^(B6|C6|I5c) ' '            timeout --foreground "$t" gcloud "${@:2}" </dev/null >"$TMP/gout" 2>"$ERR"; rc=$?
            cat "$TMP/gout"; return $rc; }' '            timeout --foreground "$t" gcloud "${@:2}" </dev/null 2>"$ERR"; }'
echo; echo "RESULT MUTATIONS: mutants=$N killed=$KILLED survived=$SURVIVED broken=$BROKEN"
[ $SURVIVED = 0 ] && [ $BROKEN = 0 ] && [ $KILLED = $N ]
