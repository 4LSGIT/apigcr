#!/bin/bash
# bucket, iam, cors, verify, rollback: the happy path, a rerun of each (it must change nothing),
# and a fault at each failure point (fails / lands but the reply is lost / hangs past the limit).
# Outcomes are asserted on the stub's own state (what Google would hold), not only on the
# script's words.
. "$(dirname "$0")/h.sh"
[ -n "${S0_SHARED:-}" ] || { stub_up || exit 1; trap stub_down EXIT; }
full() { prep bucket $BN; prep iam $BN; prep cors $BN; }
F_CREATE='^POST api.localhost/storage/v1/b$'
F_BIAM="^PUT api.localhost/storage/v1/b/$BN/iam\$"
F_PATCH="^PATCH api.localhost/storage/v1/b/$BN\$"
F_DEL="^DELETE api.localhost/storage/v1/b/$BN\$"
F_OBJDEL="^DELETE api.localhost/storage/v1/b/$BN/o/"
F_UP="^POST api.localhost/upload/storage/v1/b/$BN/o\$"
fault() { faults "[{\"match\":\"$1\",\"mode\":\"$2\",\"code\":${4:-503},\"count\":$3,\"seconds\":30}]"; }

# ── bucket ──
scen "B1 bucket on a fresh project"
run bucket $BN
check "GO names iam, with the bucket" 'lastm "BUCKET OK — gs://$BN exists exactly as specified — GO\. Next: bash ~/d5_bucket.sh iam $BN\$"'
check "stub holds the bucket exactly as specified" 'bucket_ok'
check "created once" '[ "$(calls "POST api.localhost/storage/v1/b\?")" = 1 ]'
check "the only bucket" '[ "$(buckets)" = "[\"$BN\"]" ]'
check "no CORS, no grant yet" 'no_cors && ! grant_obj'
snap before; run bucket $BN
check "B1 rerun: GO" 'lastm "BUCKET OK"'; check "rerun creates nothing" '[ -z "$(mutations)" ]'; check "rerun changes nothing" same_state

scen "B2 bucket present but wrong (7-day soft delete): NO-GO, nothing changed, not fixed"
prep bucket $BN; spy "$(bk)['res']['softDeletePolicy']['retentionDurationSeconds']='604800'"
readonly_run bucket $BN
check "names the field" 'has "WRONG: soft delete (seconds)"'; check "NO-GO" 'lastm "IS NOT AS SPECIFIED — NO-GO"'

scen "B2b bucket present with versioning on: NO-GO, not fixed"
prep bucket $BN; spy "$(bk)['res']['versioning']={'enabled':True}"
readonly_run bucket $BN
check "names the field" 'has "WRONG: versioning"'; check "NO-GO" 'lastm "IS NOT AS SPECIFIED — NO-GO"'

scen "B3 name taken by another project: NO-GO, nothing created"
spy "s['taken_elsewhere']=['$BN']"; readonly_run bucket $BN
check "NO-GO" 'lastm NO-GO'; check "says so" 'has "belongs to another project"'

scen "B4 create keeps failing (503; gcloud's own retries do not help): NO-GO naming the rerun; rerun GO"
fault "$F_CREATE" error -1
run bucket $BN; check "NO-GO names the rerun" 'lastm "BUCKET NOT DONE — NO-GO\. Rerun: bash ~/d5_bucket.sh bucket $BN "'; check "no bucket" '[ "$(buckets)" = "[]" ]'
faults '[]'; run bucket $BN; check "rerun GO" 'lastm "BUCKET OK"'; check "bucket exact" bucket_ok

scen "B4b one transient 503 on create: gcloud retries by itself, GO"
fault "$F_CREATE" error 1
run bucket $BN; check "GO" 'lastm "BUCKET OK"'; check "two POSTs (the retry)" '[ "$(calls "POST api.localhost/storage/v1/b\?")" = 2 ]'

scen "B5 create succeeds but the answer is lost: same run notices and goes on"
fault "$F_CREATE" after 1
run bucket $BN; check "GO" 'lastm "BUCKET OK"'; check "bucket exact" bucket_ok

scen "B6 create hangs past its time limit: NO-GO; rerun GO"
fault "$F_CREATE" hang 1
run bucket $BN; check "NO-GO names the rerun" 'lastm "NO-GO\. Rerun: bash ~/d5_bucket.sh bucket $BN "'; check "time limit named" 'has "no answer within the time limit"'
run bucket $BN; check "rerun GO" 'lastm "BUCKET OK"'; check "bucket exact" bucket_ok

scen "B7 another tenant's bucket is there: a second bucket is created, the first is not touched"
other_tenant; OS=$(other_snap)
run bucket $BN
check "GO" 'lastm "BUCKET OK"'; check "both exist" '[ "$(buckets)" = "[\"$BN\", \"$BN2\"]" ]'; check "new one exact" bucket_ok
check "the other tenant's bucket is identical" '[ "$(other_snap)" = "$OS" ]'
check "no request names the other bucket" '! grep -q "/b/$BN2" "$WORK/calls.log"'

# ── iam ──
scen "I1 iam after bucket, on a project that never signed before"
prep bucket $BN; PP=$(proj_pol)
run iam $BN
check "GO names cors, with the bucket and no origin" 'lastm "IAM OK.*GO\. Next: bash ~/d5_bucket.sh cors $BN\$"'
check "bucket: exactly objectUser for the SA" grant_obj
check "SA: exactly tokenCreator on itself" grant_tc
check "IAM Credentials API on" api_on
check "project policy untouched" '[ "$(proj_pol)" = "$PP" ]'
check "no project-level policy write" '[ "$(calls "POST api.localhost/v[13]/projects/lsg-api-425223:setIamPolicy")" = 0 ]'
snap before; run iam $BN
check "rerun GO" 'lastm "IAM OK"'; check "rerun changes nothing" '[ -z "$(mutations)" ] && same_state'

scen "I1p iam on production as it is: only the bucket grant is written"
prod_like; prep bucket $BN; SP=$(sa_pol); PP=$(proj_pol)
run iam $BN
check "GO" 'lastm "IAM OK — access to gs://$BN, self-signing and the IAM Credentials API \(already enabled\) in place — GO"'
check "bucket grant made" grant_obj
check "exactly one mutating request: the bucket policy" '[ "$(mutations | wc -l | tr -d " ")" = 1 ] && mutations | grep -q "PUT api.localhost/storage/v1/b/$BN/iam"'
check "service account policy identical" '[ "$(sa_pol)" = "$SP" ]'; check "project policy identical" '[ "$(proj_pol)" = "$PP" ]'

scen "I2 iam with no bucket: NO-GO, nothing changed"
readonly_run iam $BN; check "points at bucket" 'has "Run: bash ~/d5_bucket.sh bucket $BN"'; check "NO-GO" 'lastm NO-GO'

scen "I2b iam on a bucket that is not as specified: NO-GO, nothing changed"
prep bucket $BN; spy "$(bk)['res']['iamConfiguration']['publicAccessPrevention']='inherited'"
readonly_run iam $BN; check "points at bucket" 'has "is not as specified. Run: bash ~/d5_bucket.sh bucket $BN"'; check "NO-GO" 'lastm NO-GO'

scen "I3 the SA already holds objectAdmin on the bucket: NO-GO, nothing changed"
prep bucket $BN; spy "$(bk)['policy']['bindings'].append({'role':'roles/storage.objectAdmin','members':['serviceAccount:'+SA]})"
readonly_run iam $BN; check "names it" 'has "already holds other roles on the bucket: roles/storage.objectAdmin"'

scen "I3b the bucket grants a public member: NO-GO, nothing changed"
prep bucket $BN; spy "$(bk)['policy']['bindings'].append({'role':'roles/storage.objectViewer','members':['allUsers']})"
readonly_run iam $BN; check "names it" 'has "grants a public member (roles/storage.objectViewer)"'; check "NO-GO" 'lastm NO-GO'

scen "I4 SA policy write fails: NO-GO with the bucket grant kept; rerun adds only what is missing"
prep bucket $BN
fault "setIamPolicy" error -1
run iam $BN; check "NO-GO names the rerun" 'lastm "IAM NOT DONE — NO-GO\. Rerun: bash ~/d5_bucket.sh iam $BN "'; check "bucket grant made" grant_obj; check "no self grant" '! grant_tc'
faults '[]'; run iam $BN; check "rerun GO" 'lastm "IAM OK"'; check "self grant now" grant_tc
check "rerun did not touch the bucket policy" '[ "$(calls "PUT api.localhost/storage/v1/b/$BN/iam")" = 0 ]'

scen "I5 bucket policy write applied but answer lost: read back, GO"
prep bucket $BN
fault "$F_BIAM" after 1
run iam $BN; check "GO" 'lastm "IAM OK"'; check "grant there" grant_obj

scen "I5b bucket policy write keeps failing: NO-GO, nothing granted; rerun GO"
prep bucket $BN
fault "$F_BIAM" error -1
run iam $BN; check "NO-GO" 'lastm "IAM NOT DONE — NO-GO"'; check "no bucket grant" '! grant_obj'; check "stopped before the self grant" '! grant_tc'
faults '[]'; run iam $BN; check "rerun GO" 'lastm "IAM OK"'; check "grants there" 'grant_obj && grant_tc'

scen "I5c bucket policy write hangs past its time limit: NO-GO; rerun GO"
prep bucket $BN
fault "$F_BIAM" hang 1
run iam $BN; check "NO-GO" 'lastm "IAM NOT DONE — NO-GO"'; check "time limit named" 'has "no answer within the time limit"'
run iam $BN; check "rerun GO" 'lastm "IAM OK"'; check "grant there" grant_obj

scen "I6 API enable fails: NO-GO; rerun GO"
prep bucket $BN
fault ":enable\$" error -1 500
run iam $BN; check "NO-GO" 'lastm NO-GO'; check "API still off" '! api_on'
faults '[]'; run iam $BN; check "rerun GO" 'lastm "IAM OK"'; check "API on" api_on

scen "I7 another tenant's bucket: its policy is not touched"
other_tenant; OS=$(other_snap); prep bucket $BN
run iam $BN
check "GO" 'lastm "IAM OK"'; check "grant on this bucket" grant_obj; check "the other tenant's bucket is identical" '[ "$(other_snap)" = "$OS" ]'
check "no request names the other bucket" '! grep -q "/b/$BN2" "$WORK/calls.log"'

# ── cors ──
scen "C1 cors after iam: one rule, any origin"
prep bucket $BN; prep iam $BN
run cors $BN
check "GO says any origin and names verify" 'lastm "^CORS OK — gs://$BN allows browser uploads from any origin \(set; there was no CORS before\) — GO\. Next: bash ~/d5_bucket.sh verify $BN \(if this stage or a rollback hit a time limit earlier, run status in a minute first to confirm the rule\)\$"'
check "stub holds one rule: the wildcard origin, three methods, six headers, 3600" cors_any
check "read back, printed" 'has "  origins * · methods PUT GET HEAD · response headers Content-Type"'
check "one PATCH" '[ "$(calls "PATCH api.localhost/storage/v1/b/$BN\?")" = 1 ]'
check "bucket fields untouched" bucket_ok; check "grant untouched" grant_obj
snap before; run cors $BN
check "rerun GO, says no change" 'lastm "CORS OK — gs://$BN allows browser uploads from any origin \(no change\) — GO"'; check "rerun changes nothing" '[ -z "$(mutations)" ] && same_state'
check "rerun says there is nothing to set" 'has "3 nothing to set: the bucket already allows any origin"'

for olds in "$O1" "$O1 $O2" "$O1 $O2 $O3 https://a.example https://b.example"; do
scen "C2 a bucket holding the old rule ($(echo $olds | wc -w | tr -d ' ') exact origin(s)) gets the any-origin rule; the GO line says what it replaced"
prep bucket $BN; prep iam $BN; old_rule $olds
WAS=$(printf '%s\n' $olds | sort -u | tr '\n' ' '); WAS=${WAS% }
run cors $BN
check "recognised as the old rule" 'has "the old rule (exact origins) — it is replaced by the any-origin rule"'
check "GO says what it replaced" 'lastm "^CORS OK — gs://$BN allows browser uploads from any origin \(it replaced the old rule, which allowed exactly: $WAS\) — GO\. Next: bash ~/d5_bucket.sh verify $BN "'
check "stub holds exactly the any-origin rule" cors_any; check "one PATCH" '[ "$(calls "PATCH api.localhost/storage/v1/b/$BN\?")" = 1 ]'
snap before; run cors $BN
check "rerun: no change, nothing written" 'lastm "\(no change\) — GO" && [ -z "$(mutations)" ] && same_state'
done

scen "C3 cors with no bucket: NO-GO, nothing changed"
readonly_run cors $BN; check "points at bucket" 'has "Run: bash ~/d5_bucket.sh bucket $BN"'; check "NO-GO" 'lastm NO-GO'

scen "C3b cors on a bucket that is not as specified: NO-GO, nothing changed"
prep bucket $BN; spy "$(bk)['res']['storageClass']='ARCHIVE'"
readonly_run cors $BN; check "points at bucket" 'has "is not as specified. Run: bash ~/d5_bucket.sh bucket $BN"'; check "NO-GO" 'lastm NO-GO'

scen "C4 the CORS write keeps failing: NO-GO naming the rerun; rerun GO"
prep bucket $BN; prep iam $BN
fault "$F_PATCH" error -1
run cors $BN
check "NO-GO names the rerun, with no origin" 'lastm "^CORS NOT DONE — NO-GO\. Rerun: bash ~/d5_bucket.sh cors $BN \(it reads what is set and carries on\)\.\$"'; check "no CORS" no_cors
faults '[]'; run cors $BN; check "rerun GO" 'lastm "CORS OK"'; check "stub holds it" cors_any

scen "C4b the write that replaces the old rule keeps failing: NO-GO, the old rule is still there; rerun replaces it"
prep bucket $BN; prep iam $BN; old_rule $O1 $O2
fault "$F_PATCH" error -1
run cors $BN
check "NO-GO" 'lastm "CORS NOT DONE — NO-GO"'; check "says what the bucket holds" "has \"the bucket's CORS is not what was sent\""; check "the old rule is untouched" "cors_is $O1 $O2"
faults '[]'; run cors $BN; check "rerun GO, says what it replaced" 'lastm "it replaced the old rule, which allowed exactly: $O1 $O2\) — GO"'; check "stub holds it" cors_any

scen "C5 the CORS write lands but its answer is lost: read back, GO"
prep bucket $BN; prep iam $BN
fault "$F_PATCH" after 1
run cors $BN; check "GO" 'lastm "CORS OK"'; check "stub holds it" cors_any

scen "C6 the CORS write hangs past its time limit: NO-GO; rerun GO"
prep bucket $BN; prep iam $BN
fault "$F_PATCH" hang 1
run cors $BN; check "NO-GO" 'lastm "CORS NOT DONE — NO-GO"'; check "time limit named" 'has "no answer within the time limit"'; check "no CORS" no_cors
run cors $BN; check "rerun GO" 'lastm "CORS OK"'; check "stub holds it" cors_any

scen "C7 a CORS rule someone else wrote (any origin, but DELETE allowed, every header, max age 60) is replaced whole"
prep bucket $BN; prep iam $BN
spy "$(bk)['res']['cors']=[{'origin':['*'],'method':['GET','DELETE'],'responseHeader':['*'],'maxAgeSeconds':60}]"
run cors $BN
check "says it was not as written" 'has "not as this script writes it — CORS methods: are"'; check "not called the old rule" '! has "old rule"'
check "GO says replaced" 'lastm "from any origin \(the rule that was there was replaced whole\) — GO"'
check "stub holds exactly ours" cors_any

scen "C7b the any-origin rule under a wrong max age (60): rewritten, not called 'no change'"
prep bucket $BN; prep iam $BN; prep cors $BN
spy "$(bk)['res']['cors'][0]['maxAgeSeconds']=60"
run cors $BN
check "GO says replaced" 'lastm "replaced whole\) — GO"'; check "stub holds exactly ours" cors_any

scen "C7c two rules, the second one ours: both replaced by the one rule"
prep bucket $BN; prep iam $BN; prep cors $BN
spy "c=$(bk)['res']['cors']; c.insert(0, {'origin':['$O1'],'method':['GET'],'responseHeader':['Content-Type'],'maxAgeSeconds':3600})"
run cors $BN
check "said" 'has "not as this script writes it — CORS rules: there are 2, must be one"'; check "GO says replaced" 'lastm "replaced whole\) — GO"'; check "stub holds exactly ours" cors_any

scen "C7d exact origins beside a wildcard are not the old rule: replaced whole"
prep bucket $BN; prep iam $BN; old_rule $O1 '*'
run cors $BN
check "not called the old rule" '! has "old rule"'; check "GO says replaced" 'lastm "replaced whole\) — GO"'; check "stub holds exactly ours" cors_any

scen "C9 another tenant's bucket: its CORS is not touched"
other_tenant; OS=$(other_snap); prep bucket $BN; prep iam $BN
run cors $BN
check "GO" 'lastm "CORS OK"'; check "the other tenant's bucket is identical" '[ "$(other_snap)" = "$OS" ]'
check "no request names the other bucket" '! grep -q "/b/$BN2" "$WORK/calls.log"'

# ── verify ──
scen "V1 verify after everything"
full
run verify $BN
check "GO, with the bucket and the way to see it again" 'lastm "^VERIFY OK — gs://$BN: bucket, access, signing \(proven with your identity acting as the service account\) and browser uploads from any origin all as specified — GO\. Next: none in this script.* bash ~/d5_bucket.sh status $BN\$"'
check "the GO line counts no origins" '! lastm "origin\(s\)"'
check "the rule as configured: any origin" 'has "ok: one rule: PUT GET HEAD from any origin · max age 3600s"'
PT=$(sed -n "s/^PROBE_TEXT='\(.*\)'\$/\1/p" "$SCRIPT")
check "probe stored, exactly the script's PROBE_TEXT" '[ -n "$PT" ] && [ "$(st "__import__(\"base64\").b64decode($(bk)[\"objects\"][\"_d5/probe.txt\"][\"data\"]).decode()")" = "$PT" ]'
check "the probe says it is not client data" 'printf "%s" "$PT" | grep -q "Not client data"'
check "the probe is the only object" '[ "$(st "sorted($(bk)[\"objects\"])")" = "[\"_d5/probe.txt\"]" ]'
check "uploaded and read back" 'has "ok: uploaded and read back"'
check "anonymous refused (401)" 'has "anonymous GET of the probe: HTTP 401" && has "anonymous listing of the bucket: HTTP 401"'
check "signed 200 + tampered 403" 'has "HTTP 200, the probe" && has "one signature digit changed: HTTP 403"'
check "the signed URL and its tampered twin were fetched from the public host (gcloud signs the bucket-as-host form)" '[ "$(calls "GET $BN.gcs.localhost/_d5/probe.txt\?.*[Xx]-[Gg]oog-[Ss]ignature")" -ge 2 ]'
check "role definition covers create/get/list/delete" 'has "roles/storage.objectUser includes create, get, list and delete"'
check "effective permissions as the SA" 'has "as the service account, on gs://$BN: create, get, list, delete all allowed"'
check "preflight from an origin nobody named is allowed (the stub names the origin in its answer)" "has \"ok: preflight (PUT + upload headers) from \$ANY: HTTP 200, allowed (allow-origin '\$ANY')\""
check "no preflight is sent from any other origin, and none is expected to be refused" '! has "not-allowed.example" && ! grep -q "preflight: origin=" "$WORK/calls.log" || [ "$(grep "preflight: origin=" "$WORK/calls.log" | grep -vc "origin=$ANY ")" = 0 ]'
check "one preflight reached the public host" '[ "$(calls "OPTIONS gcs.localhost/$BN/_d5/probe.txt")" = 1 ]'
check "it came from that origin and asked for a PUT with the upload's five headers, as a browser writes them" '[ "$(calls "^    preflight: origin=$ANY method=PUT headers=content-type,x-goog-content-length-range,x-goog-if-generation-match,x-goog-meta-yc-name,x-goog-meta-yc-path\$")" = 1 ]'
check "nothing but the probe upload was written" '[ "$(mutations | wc -l | tr -d " ")" = 1 ] && mutations | grep -q "/upload/storage/v1/b/$BN/o"'
snap before; run verify $BN
check "rerun GO, probe not re-uploaded, never deleted, nothing changed" 'lastm "VERIFY OK" && [ -z "$(mutations)" ] && same_state'
check "rerun finds the probe as written" 'has "ok: present, content as written"'

scen "V1b storage answers an any-origin rule with allow-origin * (not the origin's name): allowed all the same, GO"
full; spy "s['flags']['cors_public']='first'"
run verify $BN
check "allowed, with what came back" "has \"ok: preflight (PUT + upload headers) from \$ANY: HTTP 200, allowed (allow-origin '*')\""; check "GO" 'lastm "VERIFY OK .* browser uploads from any origin all as specified — GO"'

scen "V2 the probe was changed by someone: NO-GO"
full; prep verify $BN
spy "o=$(bk)['objects']['_d5/probe.txt']; o['data']='eA=='; o['meta']['md5Hash']='AAAA'"
run verify $BN; check "named" 'has "present but its content changed"'; check "NO-GO" 'lastm NO-GO'; check "rc 1" '[ "$RC" = 1 ]'
check "the signed URL's bytes are compared too" 'has "PROBLEM: signed URL answered HTTP 200 (must be 200 with the probe"'

scen "V3 you cannot impersonate the SA: its own line, GO that says signing is NOT proven"
full; spy "s['caller_can_impersonate']=False"
run verify $BN
check "distinct line" 'has "you cannot impersonate the service account — signing proof deferred"'
check "GO says so" 'lastm "VERIFY OK.*signing \(NOT proven here: you cannot impersonate the service account"'
check "effective check deferred on its own line" 'has "its effective-permission check is deferred"'
check "the preflight still runs" 'has "ok: preflight (PUT + upload headers) from $ANY"'

scen "V4 bucket opened to the public (PAP off + allUsers): NO-GO"
full
spy "$(bk)['res']['iamConfiguration']['publicAccessPrevention']='inherited'; $(bk)['policy']['bindings'].append({'role':'roles/storage.objectViewer','members':['allUsers']})"
run verify $BN
check "PAP named" 'has "public access prevention"'; check "public member named" 'has "public members in"'
check "anonymous 200 named" 'has "anonymous GET of the probe answered HTTP 200"'; check "NO-GO" 'lastm NO-GO'
check "anonymous listing named" 'has "anonymous listing answered HTTP 200"'

scen "V4b a public member in the policy while public access prevention still holds: the one problem"
full; spy "$(bk)['policy']['bindings'].append({'role':'roles/storage.objectViewer','members':['allAuthenticatedUsers']})"
run verify $BN
check "named" 'has "PROBLEM: public members in: roles/storage.objectViewer"'; check "the only problem" 'lastm "VERIFY: 1 problem\(s\) above — NO-GO"'

scen "V5 the bucket grant was removed: the signed URL fails"
full
spy "$(bk)['policy']['bindings']=[b for b in $(bk)['policy']['bindings'] if b['role']!='roles/storage.objectUser']"
run verify $BN; check "grant named" 'has "has no roles/storage.objectUser"'; check "signed URL named" 'has "signed URL answered HTTP 403"'; check "NO-GO" 'lastm NO-GO'

scen "V6 iamcredentials off: NO-GO naming it"
full; spy "s['services_enabled'].remove('iamcredentials.googleapis.com')"
run verify $BN; check "API named" 'has "iamcredentials.googleapis.com is not enabled"'; check "NO-GO" 'lastm NO-GO'

scen "V6b the self-signing grant is gone: NO-GO naming it"
full; spy "s['sa']['policy'].pop('bindings', None)"
run verify $BN; check "named" 'has "no roles/iam.serviceAccountTokenCreator for the service account on itself"'; check "NO-GO" 'lastm NO-GO'

scen "V7 Google's objectUser no longer includes list: NO-GO naming it"
full
spy "s['flags']['role_override']={'roles/storage.objectUser':['storage.objects.create','storage.objects.get','storage.objects.delete','storage.objects.update']}"
run verify $BN; check "role gap named" 'has "roles/storage.objectUser lacks: storage.objects.list"'; check "effective gap named" 'has "NOT allowed: storage.objects.list"'; check "NO-GO" 'lastm NO-GO'

scen "V8 the SA was given objectCreator instead of objectUser: NO-GO naming get, list, delete"
full
spy "[b.update(role='roles/storage.objectCreator') for b in $(bk)['policy']['bindings'] if b['role']=='roles/storage.objectUser']"
run verify $BN; check "named" 'has "NOT allowed: storage.objects.get storage.objects.list storage.objects.delete"'; check "NO-GO" 'lastm NO-GO'

scen "V9 storage would accept a tampered signature: NO-GO"
full; spy "s['flags']['accept_any_signature']=True"
run verify $BN; check "named" 'has "tampered signed URL answered HTTP 200"'; check "NO-GO" 'lastm NO-GO'

scen "V10 no CORS on the bucket: NO-GO naming the cors command"
prep bucket $BN; prep iam $BN
run verify $BN
check "named, with the command and no origin" 'grep -qxF "  PROBLEM: no CORS on the bucket: a browser cannot upload to it. Run: bash ~/d5_bucket.sh cors $BN" "$OUT"'
check "no preflight is sent" 'has "skipped: the bucket has no CORS (3 above)" && [ "$(calls "OPTIONS ")" = 0 ]'; check "the one problem, NO-GO" 'lastm "VERIFY: 1 problem\(s\) above — NO-GO"'

scen "V11 the bucket still holds the old rule (exact origins): a problem naming the cors command, and the preflight from elsewhere is refused"
full; old_rule $O1 $O2
run verify $BN
check "rule named, with the origins and the command" 'grep -qxF "  PROBLEM: the bucket holds the old CORS rule, which allows exactly: $O1 $O2 — a page on any other origin cannot upload. Run: bash ~/d5_bucket.sh cors $BN" "$OUT"'
check "preflight named" "has \"PROBLEM: preflight from \$ANY is NOT allowed (HTTP 200, allow-origin ''\""
check "no waiting for a rule that is not there" '! has "waiting for the setting to reach storage"'; check "two problems, NO-GO" 'lastm "VERIFY: 2 problem\(s\) above — NO-GO"'
check "every other proof still ran" 'has "anonymous GET of the probe: HTTP 401 (refused)" && has "anonymous listing of the bucket: HTTP 401 (refused)" && has "HTTP 200, the probe" && has "one signature digit changed: HTTP 403" && has "create, get, list, delete all allowed"'

scen "V11b storage answers the preflight with an origin that is not the one that asked: not allowed, named with what came back"
full; old_rule $O1; spy "s['flags']['cors_public']='first'"
run verify $BN
check "named" "has \"PROBLEM: preflight from \$ANY is NOT allowed (HTTP 200, allow-origin '\$O1'\""; check "NO-GO" 'lastm "VERIFY: 2 problem\(s\) above — NO-GO"'

scen "V12 storage does not honour the rule (the preflight is refused although the rule is right): NO-GO naming it"
full; spy "s['flags']['cors_public']='off'"
run verify $BN
check "named" "has \"PROBLEM: preflight from \$ANY is NOT allowed (HTTP 200, allow-origin '', allow-methods '', allow-headers ''\""
check "it waited first" 'has "preflight from $ANY: HTTP 200, not allowed yet — waiting for the setting to reach storage"'; check "the one problem, NO-GO" 'lastm "VERIFY: 1 problem\(s\) above — NO-GO"'
check "every other proof still passed" 'has "ok: one rule: PUT GET HEAD from any origin" && has "anonymous GET of the probe: HTTP 401 (refused)" && has "HTTP 200, the probe"'

scen "V12b the public host gives no answer to the preflight: NO-GO"
full; faults "[{\"match\":\"^OPTIONS \",\"mode\":\"error\",\"code\":503,\"count\":-1}]"
run verify $BN
check "named" "has \"PROBLEM: preflight from \$ANY is NOT allowed (HTTP 503\""; check "NO-GO" 'lastm "VERIFY: 1 problem\(s\) above — NO-GO"'

scen "V13b the rule allows only GET and HEAD: the rule and the preflight are named"
full; spy "$(bk)['res']['cors'][0]['method']=['GET','HEAD']"
run verify $BN
check "rule named" 'has "PROBLEM: CORS methods: are"'; check "preflight named" 'has "PROBLEM: preflight from $ANY is NOT allowed"'; check "NO-GO" 'lastm "VERIFY: 2 problem\(s\) above — NO-GO"'

scen "V13d storage names the origin in its answer but PUT is not among the methods it allows: NO-GO"
full; spy "$(bk)['res']['cors'][0]['method']=['GET','HEAD']; s['flags']['cors_public']='lax'"
run verify $BN
check "preflight named with the methods that came back" "has \"PROBLEM: preflight from \$ANY is NOT allowed (HTTP 200, allow-origin '\$ANY', allow-methods 'GET,HEAD', allow-headers 'content-type,x-goog-if-generation-match,x-goog-meta-yc-path,x-goog-meta-yc-name,x-goog-content-length-range,etag'; asked for PUT with content-type,x-goog-content-length-range,x-goog-if-generation-match,x-goog-meta-yc-name,x-goog-meta-yc-path)\""; check "NO-GO" 'lastm NO-GO'

scen "V13e the rule lacks one header the upload sends (x-goog-meta-yc-name): the rule and the preflight are named, NO-GO"
full; spy "$(bk)['res']['cors'][0]['responseHeader'].remove('x-goog-meta-yc-name')"
run verify $BN
check "rule named" 'has "PROBLEM: CORS response headers: are"'; check "preflight named" 'has "PROBLEM: preflight from $ANY is NOT allowed"'
check "two problems" 'lastm "VERIFY: 2 problem\(s\) above — NO-GO"'

scen "V13f storage names the origin and PUT in its answer but not one of the upload's headers: NO-GO naming what came back"
full; spy "$(bk)['res']['cors'][0]['responseHeader'].remove('x-goog-if-generation-match'); s['flags']['cors_public']='lax'"
run verify $BN
check "preflight named with the headers that came back" "has \"PROBLEM: preflight from \$ANY is NOT allowed (HTTP 200, allow-origin '\$ANY', allow-methods 'PUT,GET,HEAD', allow-headers 'content-type,x-goog-meta-yc-path,x-goog-meta-yc-name,x-goog-content-length-range,etag'\""; check "NO-GO" 'lastm NO-GO'

scen "V13g the rule spells its headers in another case: a preflight is still allowed (header names compare without case)"
full; spy "r=$(bk)['res']['cors'][0]; r['responseHeader']=[x.upper() for x in r['responseHeader']]"
run verify $BN
check "preflight allowed" 'has "ok: preflight (PUT + upload headers) from $ANY: HTTP 200, allowed"'; check "the rule itself is named (not as written)" 'has "PROBLEM: CORS response headers: are"'

scen "V14 the probe upload keeps failing: NO-GO; rerun GO"
full
fault "$F_UP" error -1
run verify $BN; check "named" 'has "PROBLEM: could not upload the probe object"'; check "NO-GO" 'lastm NO-GO'; check "no probe" '[ "$(st "sorted($(bk)[\"objects\"])")" = "[]" ]'
faults '[]'; run verify $BN; check "rerun GO" 'lastm "VERIFY OK"'

scen "V15 verify with no bucket: NO-GO pointing at bucket, nothing changed"
readonly_run verify $BN; check "points at bucket" 'has "Run: bash ~/d5_bucket.sh bucket $BN"'; check "NO-GO names the rerun" 'lastm "NO-GO.*Rerun: bash ~/d5_bucket.sh verify $BN\$"'

scen "V16 another tenant's bucket: verify reads and writes only its own"
other_tenant; OS=$(other_snap); full
run verify $BN
check "GO" 'lastm "VERIFY OK"'; check "the other tenant's bucket is identical" '[ "$(other_snap)" = "$OS" ]'
check "no request names the other bucket" '! grep -q "/$BN2" "$WORK/calls.log"'

# ── rollback ──
scen "R1 rollback everything: cors, then iam, then bucket"
full; prep verify $BN; SP=$(sa_pol); PP=$(proj_pol)
run rollback $BN
check "GO, says what stays" 'lastm "ROLLED BACK \(cors iam bucket\) for gs://$BN — GO\. The self-signing grant and iamcredentials.googleapis.com are left on purpose \(shared\)\. Next: bash ~/d5_bucket.sh status $BN\$"'
check "bucket gone" '[ "$(buckets)" = "[]" ]'
check "self-signing grant kept, identical" 'grant_tc && [ "$(sa_pol)" = "$SP" ]'; check "API still on" api_on; check "project policy identical" '[ "$(proj_pol)" = "$PP" ]'
A=$(line_of "PATCH api.localhost/storage/v1/b/$BN\?"); Bq=$(line_of "PUT api.localhost/storage/v1/b/$BN/iam"); C=$(line_of "DELETE api.localhost/storage/v1/b/$BN/o/"); D=$(line_of "DELETE api.localhost/storage/v1/b/$BN\?")
check "newest first: CORS cleared, grant removed, probe deleted, bucket deleted" '[ -n "$A" ] && [ -n "$Bq" ] && [ -n "$C" ] && [ -n "$D" ] && [ "$A" -lt "$Bq" ] && [ "$Bq" -lt "$C" ] && [ "$C" -lt "$D" ]'
check "no service-account policy write" '[ "$(calls "setIamPolicy")" = 0 ]'
snap before; run rollback $BN
check "rerun: GO, nothing to do" 'lastm "ROLLED BACK" && [ -z "$(mutations)" ] && same_state'

for part in "" cors iam bucket; do
scen "R2${part:+-$part} the bucket holds a file (rollback ${part:-all}): refused, nothing changed"
full; prep verify $BN
spy "$(bk)['objects']['tenant/cases/12/intake.pdf']={'meta':{'name':'tenant/cases/12/intake.pdf','contentType':'application/pdf','md5Hash':'x','generation':'1'},'data':''}"
readonly_run rollback $BN $part
check "refused" 'lastm "ROLLBACK REFUSED — gs://$BN holds objects — NO-GO\. Nothing was changed\.\$"'; check "names one" 'has "tenant/cases/12/intake.pdf"'
done

scen "R3 rollback cors only"
full
run rollback $BN cors
check "GO" 'lastm "ROLLED BACK \(cors\) for gs://$BN — GO"'; check "no CORS" no_cors; check "bucket and grants stay" 'bucket_ok && grant_obj && grant_tc'
check "one mutating request" '[ "$(mutations | wc -l | tr -d " ")" = 1 ]'

scen "R3d rollback cors clears the old exact-origin rule too"
full; old_rule $O1 $O2
run rollback $BN cors
check "GO" 'lastm "ROLLED BACK \(cors\) for gs://$BN — GO"'; check "no CORS" no_cors; check "bucket and grants stay" 'bucket_ok && grant_obj && grant_tc'
run cors $BN; check "and cors sets the any-origin rule again" 'lastm "\(set; there was no CORS before\) — GO" && cors_any'

scen "R3b rollback iam only: the bucket grant goes, self-signing stays"
full
run rollback $BN iam
check "GO" 'lastm "ROLLED BACK \(iam\) for gs://$BN — GO"'; check "bucket grant gone" '[ "$(st "[b[\"role\"] for b in $(bk)[\"policy\"].get(\"bindings\",[]) if \"serviceAccount:\"+SA in b[\"members\"]]")" = "[]" ]'
check "self-signing stays, API stays, CORS stays, bucket stays" "grant_tc && api_on && cors_any && bucket_ok"
check "says what stays" 'has "the self-signing grant and iamcredentials.googleapis.com are left as they are"'

scen "R3c rollback bucket only"
full; prep verify $BN
run rollback $BN bucket
check "GO" 'lastm "ROLLED BACK \(bucket\) for gs://$BN — GO"'; check "bucket gone" '[ "$(buckets)" = "[]" ]'; check "self-signing stays" grant_tc

scen "R4 bucket delete keeps failing (gcloud retries one 503 by itself): NO-GO naming the rerun; rerun finishes"
full; prep verify $BN
fault "$F_DEL" error -1
run rollback $BN; check "NO-GO names the rerun" 'lastm "ROLLBACK NOT DONE — NO-GO\. Rerun: bash ~/d5_bucket.sh rollback $BN "'; check "bucket still there" '[ "$(buckets)" = "[\"$BN\"]" ]'
faults '[]'; run rollback $BN; check "rerun GO" 'lastm "ROLLED BACK"'; check "bucket gone" '[ "$(buckets)" = "[]" ]'

scen "R4c the bucket delete lands but its answer is lost (gcloud retries, gets 404, reports failure): GO in that one run, by read-back"
full; prep verify $BN
fault "$F_DEL" after 1
run rollback $BN; check "GO" 'lastm "ROLLED BACK"'; check "bucket gone" '[ "$(buckets)" = "[]" ]'; check "the delete was sent" '[ "$(calls "DELETE api.localhost/storage/v1/b/$BN.alt=")" -ge 1 ]'

scen "R4d the probe delete lands but its answer is lost: GO in that one run, by read-back"
full; prep verify $BN
fault "$F_OBJDEL" after 1
run rollback $BN; check "GO" 'lastm "ROLLED BACK"'; check "says the probe went" 'has "probe deleted"'; check "bucket gone" '[ "$(buckets)" = "[]" ]'

scen "R4e the probe delete keeps failing: NO-GO naming what is still in the bucket, bucket delete never sent"
full; prep verify $BN
fault "$F_OBJDEL" error -1
run rollback $BN bucket; check "NO-GO names the rerun" 'lastm "NO-GO\. Rerun: bash ~/d5_bucket.sh rollback $BN bucket "'; check "says what is left" 'has "the bucket still holds objects (_d5/probe.txt"'
check "bucket still there" '[ "$(buckets)" = "[\"$BN\"]" ]'; check "no bucket delete was sent" '[ "$(calls "DELETE api.localhost/storage/v1/b/$BN.alt=")" = 0 ]'

scen "R4b rollback of one part that fails names the rerun with the part"
full
fault "$F_BIAM" error -1
run rollback $BN iam; check "NO-GO names the rerun with its part" 'lastm "NO-GO\. Rerun: bash ~/d5_bucket.sh rollback $BN iam "'; check "grant still there" grant_obj

scen "R5 clearing CORS keeps failing: NO-GO before the grant and the bucket are touched; rerun finishes"
full; prep verify $BN
fault "$F_PATCH" error -1
run rollback $BN; check "NO-GO" 'lastm "ROLLBACK NOT DONE — NO-GO"'; check "CORS, grant and bucket all still there" "cors_any && grant_obj && bucket_ok"
faults '[]'; run rollback $BN; check "rerun GO" 'lastm "ROLLED BACK"'; check "bucket gone" '[ "$(buckets)" = "[]" ]'

scen "R5b clearing CORS lands but its answer is lost: NO-GO or GO, and a rerun ends GO with the bucket gone"
full; prep verify $BN
fault "$F_PATCH" after 1
run rollback $BN; run rollback $BN; check "GO in the end" 'lastm "ROLLED BACK"'; check "bucket gone" '[ "$(buckets)" = "[]" ]'

scen "R6 another tenant's bucket survives a full rollback of this one"
other_tenant; OS=$(other_snap); full; prep verify $BN
run rollback $BN
check "GO" 'lastm "ROLLED BACK"'; check "only the other bucket is left" '[ "$(buckets)" = "[\"$BN2\"]" ]'
check "it is identical" '[ "$(other_snap)" = "$OS" ]'; check "no request names it" '! grep -q "/b/$BN2" "$WORK/calls.log"'

scen "R7 the name belongs to another project: rollback refuses, nothing changed"
spy "s['taken_elsewhere']=['$BN']"; readonly_run rollback $BN
check "NO-GO" 'lastm "ROLLBACK NOT DONE — NO-GO"'; check "says why" 'has "could not read the bucket (taken)"'
summary stages
[ $FAILN = 0 ]
