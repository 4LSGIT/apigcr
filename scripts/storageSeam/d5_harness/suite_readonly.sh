#!/bin/bash
# precheck and status: read-only by effect (stub state identical before and after, no mutating
# request in the call log), every problem named, and the next command carries the bucket's name.
. "$(dirname "$0")/h.sh"
[ -n "${S0_SHARED:-}" ] || { stub_up || exit 1; trap stub_down EXIT; }

scen "P1 fresh project: precheck GO, next is bucket"
readonly_run precheck $BN
check "GO names bucket, with the bucket" 'lastm "PRECHECK OK.*GO\. Next: bash ~/d5_bucket.sh bucket $BN\$"'
check "iamcredentials reported off" 'has "iamcredentials.googleapis.com is off"'
check "editor role noted" 'has "holds roles/editor"'
check "header line names the stage and the bucket" 'sed -n 1p "$OUT" | grep -q "^d5_bucket.sh precheck $BN — "'

scen "P1p production as it is (self-signing and the API already there), another tenant's bucket and the comms archive present"
prod_like; other_tenant
spy "import copy; s['buckets']['lsg-yc-comms-archive']=copy.deepcopy(s['buckets']['$BN2'])"
readonly_run precheck $BN
check "GO names bucket" 'lastm "PRECHECK OK.*GO\. Next: bash ~/d5_bucket.sh bucket $BN\$"'
check "self-signing seen" 'has "ok: the service account may sign as itself"'
check "API seen" 'has "ok: iamcredentials.googleapis.com enabled"'
check "no request names any other bucket" '! grep "/storage/v1/b/" "$WORK/calls.log" | grep -qv "/storage/v1/b/$BN[/?]"'

scen "P2 bucket name taken by another project"
spy "s['taken_elsewhere']=['$BN']"
readonly_run precheck $BN
check "NO-GO" 'lastm "NO-GO"'; check "names it" 'has "taken by ANOTHER project"'; check "rc 1" '[ "$RC" = 1 ]'

scen "P3 bucket exists with 7-day soft delete (the GCS default)"
prep bucket $BN; spy "$(bk)['res']['softDeletePolicy']['retentionDurationSeconds']='604800'"
readonly_run precheck $BN
check "NO-GO" 'lastm "NO-GO"'; check "names soft delete" 'has "PROBLEM: exists but soft delete (seconds): is \"604800\", must be \"2592000\""'

scen "P4 bucket exists with PAP inherited, versioning on, a lifecycle rule, a retention policy, ARCHIVE class, uniform access off"
prep bucket $BN
spy "b=$(bk)['res']; b['iamConfiguration']['publicAccessPrevention']='inherited'; b['iamConfiguration']['uniformBucketLevelAccess']['enabled']=False; b['versioning']={'enabled':True}; b['lifecycle']={'rule':[{'action':{'type':'Delete'},'condition':{'age':365}}]}; b['retentionPolicy']={'retentionPeriod':'1'}; b['storageClass']='ARCHIVE'"
readonly_run precheck $BN
for f in "public access prevention" "uniform bucket-level access" "versioning" "lifecycle rules" "retention policy" "default storage class"; do check "names $f" "has \"exists but $f\""; done
check "counts six" 'has "PRECHECK: 6 problem(s)"'

scen "P4b bucket in another location"
prep bucket $BN; spy "$(bk)['res']['location']='US'; $(bk)['res']['locationType']='multi-region'"
readonly_run precheck $BN
check "location named" 'has "exists but location: is \"US\", must be \"US-EAST1\""'; check "NO-GO" 'lastm NO-GO'

scen "P5 service account disabled"
spy "s['sa']['disabled']=True"; readonly_run precheck $BN
check "named" 'has "the service account is DISABLED"'; check "NO-GO" 'lastm NO-GO'

scen "P6 project number differs"
spy "s['project']['projectNumber']='111'"; readonly_run precheck $BN
check "named" 'has "could not confirm project lsg-api-425223"'; check "NO-GO" 'lastm NO-GO'

scen "P7 a public member and an extra SA role on the bucket"
prep bucket $BN
spy "$(bk)['policy']['bindings'] += [{'role':'roles/storage.objectViewer','members':['allUsers']},{'role':'roles/storage.objectAdmin','members':['serviceAccount:'+SA]}]"
readonly_run precheck $BN
check "public named" 'has "public members on the bucket in: roles/storage.objectViewer"'
check "extra role named" 'has "holds other roles on the bucket: roles/storage.objectAdmin"'; check "NO-GO" 'lastm NO-GO'

scen "P7b allAuthenticatedUsers counts as public"
prep bucket $BN
spy "$(bk)['policy']['bindings'] += [{'role':'roles/storage.objectUser','members':['allAuthenticatedUsers']}]"
readonly_run precheck $BN
check "public named" 'has "public members on the bucket in: roles/storage.objectUser"'; check "NO-GO" 'lastm NO-GO'

scen "P8 Cloud Storage API disabled"
spy "s['services_enabled'].remove('storage.googleapis.com')"; readonly_run precheck $BN
check "named" 'has "storage.googleapis.com is not enabled"'; check "NO-GO" 'lastm NO-GO'

scen "P9 CORS set by someone else: two rules"
prep bucket $BN
spy "$(bk)['res']['cors']=[{'origin':['$O1'],'method':['GET'],'responseHeader':['Content-Type'],'maxAgeSeconds':3600},{'origin':['$O2'],'method':['PUT'],'responseHeader':['Content-Type'],'maxAgeSeconds':3600}]"
readonly_run precheck $BN
check "named" 'has "PROBLEM: CORS rules: there are 2, must be one"'; check "NO-GO" 'lastm NO-GO'

scen "P9b CORS with exact origins beside a wildcard, DELETE allowed, a short max age and a missing header"
prep bucket $BN
spy "$(bk)['res']['cors']=[{'origin':['*','http://app.4lsg.com','$O1'],'method':['PUT','POST','GET','HEAD','OPTIONS','DELETE'],'responseHeader':['Content-Type','x-goog-resumable','Location'],'maxAgeSeconds':60}]"
readonly_run precheck $BN
check "origins named" 'has "PROBLEM: CORS origins: are [\"*\",\"http://app.4lsg.com\",\"$O1\"], must be [\"*\"]"'
check "methods named" 'has "PROBLEM: CORS methods: are"'
check "headers named" 'has "PROBLEM: CORS response headers: are"'
check "max age named" 'has "PROBLEM: CORS max age (seconds): is 60, must be 3600"'
check "counts four" 'has "PRECHECK: 4 problem(s)"'

scen "P9c CORS exactly as the cors stage writes it (any origin): no problem"
prep bucket $BN; prep iam $BN; prep cors $BN
readonly_run precheck $BN
check "said" 'has "ok: CORS: browser uploads allowed from any origin"'; check "and the stub holds the wildcard rule" cors_any; check "GO names verify" 'lastm "GO\. Next: bash ~/d5_bucket.sh verify $BN\$"'

scen "P9d the old rule (exact origins, right in everything else): a note, GO, next is cors with no origin"
prep bucket $BN; prep iam $BN; old_rule $O1 $O2
readonly_run precheck $BN
check "noted, with the origins it lists" 'has "  note: CORS is the old rule, which allows exactly: $O1 $O2 — the cors stage puts the any-origin rule in its place"'
check "not a problem" '! has "PROBLEM"'
check "GO names cors, the bucket and nothing more" 'lastm "PRECHECK OK — nothing was changed — GO\. Next: bash ~/d5_bucket.sh cors $BN\$"'

scen "P9e exact origins and a wildcard in one list are not the old rule: a problem, NO-GO"
prep bucket $BN; prep iam $BN; old_rule $O1 '*'
readonly_run precheck $BN
check "named" 'has "PROBLEM: CORS origins: are [\"$O1\",\"*\"], must be [\"*\"]"'; check "not called the old rule" '! has "old rule"'; check "NO-GO" 'lastm "PRECHECK: 1 problem\(s\) above .* NO-GO"'

scen "P9f exact origins under a wrong max age are not the old rule: two problems, NO-GO"
prep bucket $BN; prep iam $BN; old_rule $O1; spy "$(bk)['res']['cors'][0]['maxAgeSeconds']=60"
readonly_run precheck $BN
check "origins named" 'has "PROBLEM: CORS origins: are [\"$O1\"], must be [\"*\"]"'; check "max age named" 'has "PROBLEM: CORS max age (seconds): is 60, must be 3600"'
check "not called the old rule" '! has "old rule"'; check "NO-GO" 'lastm "PRECHECK: 2 problem\(s\) above .* NO-GO"'

scen "P9g an http origin in an otherwise right rule is not the old rule: a problem"
prep bucket $BN; prep iam $BN; old_rule http://app.4lsg.com
readonly_run precheck $BN
check "named" 'has "PROBLEM: CORS origins: are [\"http://app.4lsg.com\"], must be [\"*\"]"'; check "NO-GO" 'lastm NO-GO'

scen "P10 every read fails with 503"
faults '[{"match":"^(GET|POST) ","mode":"error","code":503,"count":-1}]'
readonly_run precheck $BN
check "NO-GO" 'lastm NO-GO'; check "reports unreadable bucket" 'has "could not read the bucket"'; check "reports unreadable service account policy" "has \"could not read the service account's IAM policy\""

scen "P11 the bucket read hangs: time limit turns it into a reported problem"
faults "[{\"match\":\"GET api.localhost/storage/v1/b/$BN\$\",\"mode\":\"hang\",\"seconds\":60,\"count\":-1}]"
t0=$SECONDS; readonly_run precheck $BN
check "finished within the scaled limits" '[ $((SECONDS-t0)) -lt 45 ]'
check "named as unreadable" 'has "could not read the bucket"'; check "time limit said so" 'has "no answer within the time limit"'

scen "S1 status on a fresh project: GO, next bucket"
readonly_run status $BN
check "GO names bucket" 'lastm "no problems — GO\. Next: bash ~/d5_bucket.sh bucket $BN\$"'

scen "S2 status after bucket: next iam"
prep bucket $BN; readonly_run status $BN
check "GO names iam" 'lastm "GO\. Next: bash ~/d5_bucket.sh iam $BN\$"'

scen "S2p status after bucket on production as it is: the bucket grant is still missing, next iam"
prod_like; prep bucket $BN; readonly_run status $BN
check "GO names iam" 'lastm "GO\. Next: bash ~/d5_bucket.sh iam $BN\$"'; check "says why" 'has "has no roles/storage.objectUser on the bucket yet"'

scen "S3 status after bucket and iam: next cors, with the bucket and no origin"
prep bucket $BN; prep iam $BN; readonly_run status $BN
check "GO names cors" 'lastm "GO\. Next: bash ~/d5_bucket.sh cors $BN\$"'; check "says why" 'has "no CORS on the bucket yet"'

scen "S3b status with CORS set but no grant yet: iam comes first"
prep bucket $BN; prep cors $BN; readonly_run status $BN
check "GO names iam" 'lastm "GO\. Next: bash ~/d5_bucket.sh iam $BN\$"'

scen "S4 status after everything: next is verify; then after verify the probe is seen"
prep bucket $BN; prep iam $BN; prep cors $BN
readonly_run status $BN
check "GO names verify" 'lastm "GO\. Next: bash ~/d5_bucket.sh verify $BN\$"'; check "no probe yet" 'has "no probe object yet"'
prep verify $BN; readonly_run status $BN
check "probe seen" 'has "ok: probe object _d5/probe.txt present"'; check "GO" 'lastm "no problems — GO"'

scen "S4b status on a finished bucket that still holds the old rule (five origins): a note, GO, next is cors"
prep bucket $BN; prep iam $BN; old_rule $O1 $O2 $O3 https://a.example https://b.example; prep verify $BN
readonly_run status $BN
check "noted" 'has "note: CORS is the old rule, which allows exactly: https://a.example $O1 https://b.example $O2 $O3 —"'
check "GO names cors" 'lastm "STATUS — read-only, nothing was changed; no problems — GO\. Next: bash ~/d5_bucket.sh cors $BN\$"'

scen "S4c the old rule and no grant yet: iam still comes first"
prep bucket $BN; old_rule $O1; readonly_run status $BN
check "GO names iam" 'lastm "GO\. Next: bash ~/d5_bucket.sh iam $BN\$"'

scen "S5 status with a problem: NO-GO, exit 1"
prep bucket $BN; spy "$(bk)['res']['versioning']={'enabled':True}"
readonly_run status $BN
check "NO-GO" 'lastm "1 problem\(s\) above — NO-GO"'; check "rc 1" '[ "$RC" = 1 ]'

scen "S6 status when nothing can be read: NO-GO"
faults '[{"match":"^(GET|POST) ","mode":"error","code":503,"count":-1}]'
readonly_run status $BN
check "NO-GO" 'lastm NO-GO'; check "rc 1" '[ "$RC" = 1 ]'
summary readonly
[ $FAILN = 0 ]
