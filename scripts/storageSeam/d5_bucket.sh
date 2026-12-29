#!/bin/bash
# d5_bucket.sh — ONE tenant's document-storage bucket, run by hand in Cloud Shell.
# Design: ref/DOCUMENTS_V3_DESIGN.md (the app-owned storage provider). Runbook: ref/INFRA_GCP.md §6.
# Modelled on scripts/commsArchive/s0_infra.sh; dry-run harness: scripts/storageSeam/d5_harness/.
#
# One bucket per tenant (firm). The bucket is named on every command; this script touches no
# other bucket, and refuses any name that does not start with lsg-yc-docs-.
# Upload this file to Cloud Shell, then run one stage at a time. Each stage ends with ONE
# line that says GO or NO-GO and names the next command. Every stage can be run again:
# it reads what already exists and carries on from there (also after Ctrl-C).
#
#   bash ~/d5_bucket.sh precheck <bucket>   read-only: lists every problem, changes nothing
#   bash ~/d5_bucket.sh bucket   <bucket>   creates gs://<bucket> exactly as specified
#   bash ~/d5_bucket.sh iam      <bucket>   object access for the app's service account on THAT
#                                           bucket only; it may sign URLs as itself; IAM
#                                           Credentials API on
#   bash ~/d5_bucket.sh cors     <bucket> <origin> [<origin>…]
#                                           browser uploads from exactly these https origins
#                                           (run again with another list: the list is replaced)
#   bash ~/d5_bucket.sh verify   <bucket>   checks all of the above by effect; keeps a probe object
#   bash ~/d5_bucket.sh status   <bucket>   read-only: where everything stands, and the next command
#
#   bash ~/d5_bucket.sh rollback <bucket> [cors|iam|bucket]   undo, newest first (no word = all
#                                           three). Refuses if the bucket holds anything but
#                                           the probe object.
#
# <bucket>: lsg-yc-docs-<tenant> — lowercase letters, digits and hyphens, 3 to 63 characters.
# <origin>: https://host — no path, no port, no trailing slash, no wildcard.
# This script changes nothing on Cloud Run and does not tell the app about the bucket: the name
# is recorded for the tenant separately.
#
# Each run writes its output to ~/d5_<stage>.log and appends it to ~/d5_all.log.
# Nothing in here is secret: every name below is already in ref/INFRA_GCP.md.

set -u
P=lsg-api-425223; PN=618099140949; R=us-east1
SA=$PN-compute@developer.gserviceaccount.com
PREFIX=lsg-yc-docs-
ROLE_OBJ=roles/storage.objectUser; NEED_PERMS="storage.objects.create storage.objects.get storage.objects.list storage.objects.delete"; ROLE_TC=roles/iam.serviceAccountTokenCreator; API_IC=iamcredentials.googleapis.com
PROBE=_d5/probe.txt
PROBE_TEXT='YisraCase document storage D5 probe object. Not client data. Kept on purpose: the verify stage of scripts/storageSeam/d5_bucket.sh reads it. See ref/INFRA_GCP.md.'
# The CORS rule is what the app's browser upload needs (services/gcsDocumentProvider.js directUpload:
# one PUT to a V4 signed URL carrying UPLOAD_HEADERS); tests/storageD5BucketCors.test.js fails when
# the two drift. x-goog-content-length-range is for an upload size cap the provider does not send yet.
CORS_METHODS="PUT GET HEAD"; CORS_HEADERS="Content-Type x-goog-if-generation-match x-goog-meta-yc-path x-goog-meta-yc-name x-goog-content-length-range ETag"; CORS_AGE=3600
# what a browser's preflight for that PUT asks for: the request's header names, lowercase, sorted
UPLOAD_HEADERS="content-type x-goog-content-length-range x-goog-if-generation-match x-goog-meta-yc-name x-goog-meta-yc-path"
APP_ORIGIN=https://app.4lsg.com; DENIED_ORIGIN=https://not-allowed.example
CMD=${1:-}; B=${2:-}; if [ $# -ge 2 ]; then shift 2; else shift $#; fi
# Harness seams (unset in Cloud Shell): where anonymous / signed-URL requests go, and wait lengths.
GCS_PUBLIC=${D5_GCS_PUBLIC:-}; POLL=${D5_POLL:-15}; SIGN_WAIT=${D5_SIGN_WAIT:-180}; CORS_WAIT=${D5_CORS_WAIT:-60}; TDIV=${D5_TIMEOUT_DIV:-1}

# ── the arguments, judged before anything is called ───────────────────────────
# Each prints why its argument is refused (empty output = accepted).
name_problem() {
  local LC_ALL=C b=$1
  [ -n "$b" ] || { echo "no bucket name was given"; return; }
  case "$b" in *[!abcdefghijklmnopqrstuvwxyz0123456789-]*) echo "a bucket name here holds only lowercase letters, digits and hyphens"; return;; esac
  [ ${#b} -ge 3 ] && [ ${#b} -le 63 ] || { echo "a bucket name is 3 to 63 characters long (this one is ${#b})"; return; }
  case "$b" in "$PREFIX"?*) ;; *) echo "this script only touches buckets named $PREFIX<tenant>"; return;; esac
  case "$b" in *-) echo "a bucket name ends with a letter or a digit"; return;; esac
}
origin_problem() {
  local LC_ALL=C o=$1 h
  case "$o" in *\**) echo "a wildcard is not allowed: name each origin"; return;; esac
  case "$o" in http://*) echo "http:// is not allowed (https only)"; return;; https://*) ;; *) echo "an origin starts with https://"; return;; esac
  h=${o#https://}
  case "$h" in */) echo "no trailing slash"; return;; */*) echo "no path: the origin is https://host and nothing more"; return;; *:*) echo "no port"; return;; esac
  [[ "$h" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || { echo "that is not a host name (lowercase letters, digits, dots and hyphens)"; return; }
  [ "$o" != "$DENIED_ORIGIN" ] || { echo "that is the origin the verify stage expects to be refused"; return; }
}
usage()  { sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; }
refuse() { echo "$1 — NO-GO. Nothing was changed and nothing was called."; exit 2; }

case "$CMD" in
  precheck|status|bucket|iam|cors|verify|rollback) ;;
  *) usage; echo; refuse "UNKNOWN COMMAND '$CMD'" ;;
esac
why=$(name_problem "$B")
[ -z "$why" ] || refuse "BUCKET NAME $(printf '%q' "$B") REFUSED: $why"
ORIGINS=(); PARTS=""
case "$CMD" in
  cors)
    [ $# -ge 1 ] || refuse "CORS NEEDS AT LEAST ONE ORIGIN (bash ~/d5_bucket.sh cors $B https://host …; to remove CORS: bash ~/d5_bucket.sh rollback $B cors)"
    for o in "$@"; do
      why=$(origin_problem "$o"); [ -z "$why" ] || refuse "ORIGIN $(printf '%q' "$o") REFUSED: $why"
      case " ${ORIGINS[*]:-} " in *" $o "*) ;; *) ORIGINS+=("$o");; esac   # a repeated origin counts once
    done ;;
  rollback)
    [ $# -le 1 ] || refuse "ROLLBACK TAKES ONE PART AT MOST (bash ~/d5_bucket.sh rollback $B [cors|iam|bucket])"
    case "${1:-}" in "") PARTS="cors iam bucket";; cors|iam|bucket) PARTS=$1;;
      *) refuse "ROLLBACK — unknown part $(printf '%q' "$1") (bash ~/d5_bucket.sh rollback $B [cors|iam|bucket])";; esac ;;
  *) [ $# = 0 ] || refuse "'$CMD' TAKES THE BUCKET NAME AND NOTHING ELSE (got $# more word(s))" ;;
esac
ARGS="$*"

export CLOUDSDK_CORE_PROJECT=$P CLOUDSDK_CORE_DISABLE_PROMPTS=1
TMP=$(mktemp -d); ERR=$TMP/err
nogo() { NOGO=$1; }   # the line printed if the stage stops early
nogo ""

# gcloud with a time limit, stdin closed; its stderr kept in $ERR (shown with `showerr`).
# Its stdout goes to a file too, printed once it ends: when the limit kills gcloud, its
# `gcloud storage` worker processes outlive it, and any pipe they inherited (the log tee, a
# $(…)) would then never close — the stage would print NO-GO and hang. Files they may keep.
g()       { local t=$(( $1 / TDIV )) rc; [ $t -ge 1 ] || t=1
            timeout --foreground "$t" gcloud "${@:2}" </dev/null >"$TMP/gout" 2>"$ERR"; rc=$?
            cat "$TMP/gout"; return $rc; }
showerr() { [ -s "$ERR" ] && sed 's/^/    | /' "$ERR" | tail -15; return 0; }
timedout(){ [ "$1" = 124 ] && echo "    (no answer within the time limit)"; return 0; }
say()     { echo; echo "--- $*"; }
stop()    { echo; echo "STOP: $*"; exit 1; }
FAILS=0
bad()     { echo "  PROBLEM: $*"; FAILS=$((FAILS+1)); }
ok()      { echo "  ok: $*"; }
note()    { echo "  note: $*"; }
pub()     {  # the public URL for a storage URL (identity in Cloud Shell)
  local u=$1; [ -z "$GCS_PUBLIC" ] && { printf '%s' "$u"; return; }
  local h=${GCS_PUBLIC#*://}
  u=$(printf '%s' "$u" | sed -E "s#^https://([a-z0-9._-]+)\.storage\.googleapis\.com/#${GCS_PUBLIC%%://*}://\1.$h/#; s#^https://storage\.googleapis\.com/#$GCS_PUBLIC/#")
  printf '%s' "$u"
}
# the command a GO / NO-GO line names (cors needs its origins: the app's own is offered)
cmdline() { case $1 in
  cors) echo "bash ~/d5_bucket.sh cors $B $APP_ORIGIN   (add every other https origin this firm's pages are served on)" ;;
  *)    echo "bash ~/d5_bucket.sh $1 $B" ;; esac; }

# ── reading the live state ────────────────────────────────────────────────────
# bucket_state → BSTATE = present | absent | taken | unknown ; $TMP/bucket.json when present
bucket_state() {
  local rc; g 60 storage buckets describe "gs://$B" --raw --format=json > "$TMP/bucket.json"; rc=$?
  if [ $rc = 0 ] && jq -e '.name' "$TMP/bucket.json" >/dev/null 2>&1; then BSTATE=present
  elif grep -qE 'not found: 404|NotFoundException|404' "$ERR"; then BSTATE=absent
  elif grep -qE '403|does not have storage.buckets.get|AccessDenied|Forbidden' "$ERR"; then BSTATE=taken
  else BSTATE=unknown; timedout $rc; fi
}

# Prints one line per field that is not as specified (empty output = correct).
bucket_wrong() {
  jq -r '
    def chk(f; got; want): if got == want then empty else "\(f): is \(got|tojson), must be \(want|tojson)" end;
    chk("location"; .location; "US-EAST1"),
    chk("locationType"; .locationType; "region"),
    chk("default storage class"; .storageClass; "STANDARD"),
    chk("uniform bucket-level access"; (.iamConfiguration.uniformBucketLevelAccess.enabled // false); true),
    chk("public access prevention"; (.iamConfiguration.publicAccessPrevention // "inherited"); "enforced"),
    chk("soft delete (seconds)"; ((.softDeletePolicy.retentionDurationSeconds // "0") | tostring); "2592000"),
    chk("retention policy"; (.retentionPolicy // null); null),
    chk("object retention"; (.objectRetention.mode // null); null),
    chk("lifecycle rules"; ((.lifecycle.rule // []) | length); 0),
    chk("versioning"; (.versioning.enabled // false); false),
    chk("encryption key (CMEK)"; (.encryption.defaultKmsKey // null); null),
    chk("autoclass"; (.autoclass.enabled // false); false),
    chk("requester pays"; (.billing.requesterPays // false); false)
  ' "$TMP/bucket.json"
}

# CORS, read from $TMP/bucket.json. One rule, written whole by the cors stage.
cors_rules()   { jq -r '(.cors // []) | length' "$TMP/bucket.json"; }
cors_origins() { jq -r '(.cors // [])[] | (.origin // [])[]' "$TMP/bucket.json" | sort -u; }
# Prints one line per thing that is not as the cors stage writes it (empty = as written, or no CORS).
cors_wrong() {
  jq -r --arg m "$CORS_METHODS" --arg h "$CORS_HEADERS" --argjson age "$CORS_AGE" '
    def same(f; got; want): if (got | sort) == (want | sort) then empty else "\(f): are \(got|tojson), must be \(want|tojson)" end;
    (.cors // []) as $c
    | if ($c | length) == 0 then empty
      elif ($c | length) != 1 then "CORS rules: there are \($c | length), must be one"
      else $c[0] as $r
        | same("CORS methods"; ($r.method // []); ($m | split(" "))),
          same("CORS response headers"; ($r.responseHeader // []); ($h | split(" "))),
          (if ($r.maxAgeSeconds // null) == $age then empty else "CORS max age (seconds): is \($r.maxAgeSeconds // null | tojson), must be \($age)" end),
          (if (($r.origin // []) | length) == 0 then "CORS origins: there are none" else empty end),
          (($r.origin // [])[] | select(test("^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$") | not)
            | "CORS origin \(tojson): must be a plain https://host")
      end' "$TMP/bucket.json"
}

# stops the stage unless the bucket is there with every field as specified
need_bucket() {
  bucket_state; [ "$BSTATE" = present ] || stop "gs://$B is not there ($BSTATE). Run: $(cmdline bucket)"
  [ -z "$(bucket_wrong)" ] || stop "gs://$B is not as specified. Run: $(cmdline bucket) (it names the field)"
}
bucket_policy() { g 60 storage buckets get-iam-policy "gs://$B" --format=json > "$TMP/bpol.json" && jq -e . "$TMP/bpol.json" >/dev/null 2>&1; }
sa_policy()     { g 60 iam service-accounts get-iam-policy "$SA" --format=json > "$TMP/sapol.json" && jq -e . "$TMP/sapol.json" >/dev/null 2>&1; }
# has_binding FILE ROLE MEMBER → unconditional binding present
has_binding()   { jq -e --arg r "$2" --arg m "$3" 'any(.bindings[]?; .role == $r and (.condition == null) and any(.members[]; . == $m))' "$1" >/dev/null; }
public_members(){ jq -r '[.bindings[]? | select(any(.members[]; . == "allUsers" or . == "allAuthenticatedUsers")) | .role] | join(", ")' "$TMP/bpol.json"; }
sa_other_roles(){ jq -r --arg m "serviceAccount:$SA" --arg r "$ROLE_OBJ" '[.bindings[]? | select(.role != $r and any(.members[]; . == $m)) | .role] | join(", ")' "$TMP/bpol.json"; }
api_enabled()   { g 120 services list --enabled --format='value(config.name)' > "$TMP/apis.txt" && grep -qx "$1" "$TMP/apis.txt"; }

# ── precheck / status ─────────────────────────────────────────────────────────
survey() {  # read-only; sets NEXT; counts FAILS
  NEXT=""; local need_iam=0 need_cors=0
  say "tools and identity"
  local t; for t in gcloud jq curl timeout openssl; do command -v $t >/dev/null 2>&1 && ok "$t" || bad "$t is not installed"; done
  note "$(timeout 30 gcloud version 2>/dev/null </dev/null | head -1)"
  local acct; acct=$(timeout 30 gcloud config get-value account 2>/dev/null </dev/null)
  [ -n "$acct" ] && ok "signed in as $acct" || bad "no active gcloud account (gcloud auth login)"
  local pn; pn=$(g 60 projects describe $P --format='value(projectNumber)')
  [ "$pn" = "$PN" ] && ok "project $P is number $PN" || { bad "could not confirm project $P (got '${pn}')"; showerr; }
  if g 60 projects get-iam-policy $P --format=json > "$TMP/ppol.json"; then
    jq -e --arg m "user:$acct" 'any(.bindings[]?; .role == "roles/owner" and any(.members[]; . == $m))' "$TMP/ppol.json" >/dev/null \
      && ok "$acct is a project Owner" || note "$acct is not a project Owner: the iam stage needs setIamPolicy on the bucket (and on the service account, if it cannot sign as itself yet)"
    jq -e --arg m "serviceAccount:$SA" 'any(.bindings[]?; .role == "roles/editor" and any(.members[]; . == $m))' "$TMP/ppol.json" >/dev/null \
      && note "the service account holds roles/editor on the project (so it can already reach every bucket); the bucket grant below is what remains if that is ever removed"
  else bad "could not read the project IAM policy"; showerr; fi

  say "APIs"
  if g 120 services list --enabled --format='value(config.name)' > "$TMP/apis.txt"; then
    for t in storage.googleapis.com iam.googleapis.com; do
      grep -qx $t "$TMP/apis.txt" && ok "$t enabled" || bad "$t is not enabled"; done
    grep -qx $API_IC "$TMP/apis.txt" && ok "$API_IC enabled" || note "$API_IC is off — the iam stage enables it"
  else bad "could not list the enabled APIs"; showerr; fi

  say "service account $SA"
  if g 60 iam service-accounts describe "$SA" --format=json > "$TMP/sa.json"; then
    [ "$(jq -r '.disabled // false' "$TMP/sa.json")" = false ] && ok "exists and is enabled" || bad "the service account is DISABLED"
  else bad "the service account does not exist or cannot be read"; showerr; fi

  say "bucket gs://$B"
  bucket_state; local bwrong=""
  case $BSTATE in
    absent)  ok "does not exist yet — the bucket stage creates it"; NEXT=bucket ;;
    taken)   bad "the name is taken by ANOTHER project (describe answers 403). Stop and choose a new name with the manager"; showerr ;;
    unknown) bad "could not read the bucket"; showerr ;;
    present)
      bwrong=$(bucket_wrong)
      if [ -z "$bwrong" ]; then ok "exists, every field as specified"
      else printf '%s\n' "$bwrong" | while IFS= read -r l; do echo "  PROBLEM: exists but $l"; done; FAILS=$((FAILS + $(printf '%s\n' "$bwrong" | grep -c .))); fi ;;
  esac
  if [ "$BSTATE" = present ]; then
    if bucket_policy; then
      has_binding "$TMP/bpol.json" $ROLE_OBJ "serviceAccount:$SA" && ok "$ROLE_OBJ granted to the service account" || { note "the service account has no $ROLE_OBJ on the bucket yet"; need_iam=1; }
      [ -z "$(public_members)" ] || bad "public members on the bucket in: $(public_members)"
      [ -z "$(sa_other_roles)" ] || bad "the service account holds other roles on the bucket: $(sa_other_roles) (only $ROLE_OBJ is specified)"
    else bad "could not read the bucket IAM policy"; showerr; fi
    local cwrong; cwrong=$(cors_wrong)
    if [ "$(cors_rules)" = 0 ]; then note "no CORS on the bucket yet — the cors stage sets it"; need_cors=1
    elif [ -z "$cwrong" ]; then ok "CORS: browser uploads allowed from $(cors_origins | tr '\n' ' ')"
    else printf '%s\n' "$cwrong" | while IFS= read -r l; do echo "  PROBLEM: $l"; done; FAILS=$((FAILS + $(printf '%s\n' "$cwrong" | grep -c .))); fi
    g 60 storage objects describe "gs://$B/$PROBE" --format='value(name)' >/dev/null && ok "probe object $PROBE present" || note "no probe object yet — verify uploads it"
  fi

  say "signing"
  if sa_policy; then
    has_binding "$TMP/sapol.json" $ROLE_TC "serviceAccount:$SA" && ok "the service account may sign as itself ($ROLE_TC on itself)" || { note "the service account cannot sign as itself yet"; need_iam=1; }
  else bad "could not read the service account's IAM policy"; showerr; fi
  grep -qx $API_IC "$TMP/apis.txt" 2>/dev/null || need_iam=1
  if [ -z "$NEXT" ]; then
    if [ $need_iam = 1 ]; then NEXT=iam; elif [ $need_cors = 1 ]; then NEXT=cors; else NEXT=verify; fi
  fi
}

precheck() {
  nogo "PRECHECK — could not finish — NO-GO. Nothing was changed. Rerun: $(cmdline precheck)"
  survey
  echo
  if [ "$FAILS" = 0 ]; then nogo ""; echo "PRECHECK OK — nothing was changed — GO. Next: $(cmdline $NEXT)"
  else nogo ""; echo "PRECHECK: $FAILS problem(s) above — nothing was changed — NO-GO. Send this log to the manager."; exit 1; fi
}

status() {
  nogo "STATUS — could not finish (read-only, nothing was changed) — NO-GO. Rerun: $(cmdline status)"
  survey; nogo ""
  echo
  if [ "$FAILS" = 0 ]; then echo "STATUS — read-only, nothing was changed; no problems — GO. Next: $(cmdline $NEXT)"
  else echo "STATUS — read-only, nothing was changed; $FAILS problem(s) above — NO-GO. Send this log to the manager."; exit 1; fi
}

# ── bucket ────────────────────────────────────────────────────────────────────
bucket() {
  nogo "BUCKET NOT DONE — NO-GO. Rerun: $(cmdline bucket) (it picks up from what exists)."
  say "1 is gs://$B there already?"
  bucket_state
  case $BSTATE in
    taken)   showerr; stop "the name gs://$B belongs to another project. Nothing was changed." ;;
    unknown) showerr; stop "could not read the bucket. Nothing was changed." ;;
    absent)
      say "2 create it: us-east1, Standard class, uniform access, public access prevented, soft delete 30 days"
      local rc
      g 180 storage buckets create "gs://$B" --project=$P --location=$R --default-storage-class=STANDARD \
        --uniform-bucket-level-access --public-access-prevention --soft-delete-duration=30d; rc=$?
      showerr; timedout $rc
      bucket_state
      [ "$BSTATE" = present ] || stop "the bucket was not created (see above)." ;;
    present) echo "it exists; checking it rather than creating it" ;;
  esac
  say "3 every field, read back"
  local w; w=$(bucket_wrong)
  if [ -n "$w" ]; then
    printf '%s\n' "$w" | sed 's/^/  WRONG: /'
    nogo "BUCKET EXISTS BUT IS NOT AS SPECIFIED — NO-GO. Nothing was changed; it is not fixed automatically. Send this log to the manager."
    exit 1
  fi
  jq -r '"  location \(.location) · class \(.storageClass) · uniform access \(.iamConfiguration.uniformBucketLevelAccess.enabled) · public access prevention \(.iamConfiguration.publicAccessPrevention) · soft delete \(.softDeletePolicy.retentionDurationSeconds)s · no retention policy, no lifecycle, versioning off, Google-managed key"' "$TMP/bucket.json"
  nogo ""; echo; echo "BUCKET OK — gs://$B exists exactly as specified — GO. Next: $(cmdline iam)"
}

# ── iam ───────────────────────────────────────────────────────────────────────
iam() {
  nogo "IAM NOT DONE — NO-GO. Rerun: $(cmdline iam) (grants already made stay; it adds what is missing)."
  say "1 the bucket must exist exactly as specified"
  need_bucket
  say "2 $ROLE_OBJ on gs://$B for the service account (create / read / list / delete objects; nothing on any other bucket)"
  bucket_policy || { showerr; stop "could not read the bucket IAM policy"; }
  [ -z "$(sa_other_roles)" ] || stop "the service account already holds other roles on the bucket: $(sa_other_roles). Not changing anything; send this log to the manager."
  [ -z "$(public_members)" ] || stop "the bucket grants a public member ($(public_members)). Not changing anything."
  if has_binding "$TMP/bpol.json" $ROLE_OBJ "serviceAccount:$SA"; then echo "already granted"
  else
    local rc; g 120 storage buckets add-iam-policy-binding "gs://$B" --member="serviceAccount:$SA" --role=$ROLE_OBJ --format=none; rc=$?
    showerr; timedout $rc
    bucket_policy || { showerr; stop "could not read the bucket IAM policy back"; }
    has_binding "$TMP/bpol.json" $ROLE_OBJ "serviceAccount:$SA" || stop "the grant is not in the bucket's policy"
    echo "granted"
  fi
  say "3 $ROLE_TC for the service account on itself (V4 signed URLs with no key file)"
  sa_policy || { showerr; stop "could not read the service account's IAM policy"; }
  if has_binding "$TMP/sapol.json" $ROLE_TC "serviceAccount:$SA"; then echo "already granted"
  else
    local rc; g 120 iam service-accounts add-iam-policy-binding "$SA" --member="serviceAccount:$SA" --role=$ROLE_TC --condition=None --format=none; rc=$?
    showerr; timedout $rc
    sa_policy || { showerr; stop "could not read the service account's IAM policy back"; }
    has_binding "$TMP/sapol.json" $ROLE_TC "serviceAccount:$SA" || stop "the grant is not in the service account's policy"
    echo "granted"
  fi
  say "4 the IAM Credentials API (what signing calls)"
  local apinote="the IAM Credentials API enabled"
  if api_enabled $API_IC; then echo "already enabled"; apinote="the IAM Credentials API (already enabled)"
  else
    local rc; g 300 services enable $API_IC; rc=$?
    showerr; timedout $rc
    api_enabled $API_IC || stop "$API_IC is not enabled"
    echo "enabled"
  fi
  nogo ""; echo; echo "IAM OK — access to gs://$B, self-signing and $apinote in place — GO. Next: $(cmdline cors)"
}

# ── cors ──────────────────────────────────────────────────────────────────────
# The browser PUTs a file's bytes straight to a V4 signed URL, so the bucket must allow the
# page's origin. A firm's pages may be served on its own domain as well as the app's.
cors() {
  local want had w rc change=""
  want=$(printf '%s\n' "${ORIGINS[@]}" | sort -u)
  nogo "CORS NOT DONE — NO-GO. Rerun: bash ~/d5_bucket.sh cors $B ${ORIGINS[*]} (it reads what is set and carries on)."
  say "1 the bucket must exist exactly as specified"
  need_bucket
  say "2 CORS as it is"
  had=$(cors_origins); w=$(cors_wrong)
  if [ "$(cors_rules)" = 0 ]; then echo "none"
  else
    jq -c '.cors' "$TMP/bucket.json" | sed 's/^/  /'
    [ -z "$w" ] || { printf '%s\n' "$w" | sed 's/^/  not as this script writes it — /'; echo "  it is replaced whole"; }
  fi
  if [ "$(cors_rules)" = 1 ] && [ -z "$w" ] && [ "$had" = "$want" ]; then
    say "3 nothing to set: the bucket already allows exactly these origins"
    change="no change"
  else
    say "3 set it: ${CORS_METHODS// /, } from ${ORIGINS[*]}"
    jq -n --arg m "$CORS_METHODS" --arg h "$CORS_HEADERS" --argjson age "$CORS_AGE" \
      '[{origin: $ARGS.positional, method: ($m | split(" ")), responseHeader: ($h | split(" ")), maxAgeSeconds: $age}]' \
      --args "${ORIGINS[@]}" > "$TMP/cors.json"
    g 120 storage buckets update "gs://$B" --cors-file="$TMP/cors.json"; rc=$?
    showerr; timedout $rc
    bucket_state; [ "$BSTATE" = present ] || stop "could not read the bucket back ($BSTATE)"
    [ "$(cors_rules)" = 1 ] && [ -z "$(cors_wrong)" ] && [ "$(cors_origins)" = "$want" ] || stop "the bucket's CORS is not what was sent: $(jq -c '.cors // []' "$TMP/bucket.json")"
    local add rem
    add=$(comm -13 <(printf '%s\n' "$had") <(printf '%s\n' "$want") | grep . | tr '\n' ' ')
    rem=$(comm -23 <(printf '%s\n' "$had") <(printf '%s\n' "$want") | grep . | tr '\n' ' ')
    change="added: ${add:-nothing }· removed: ${rem:-nothing }"
    [ -z "$w" ] || change="${change}· the rule that was there was replaced whole "
    echo "  $change"
  fi
  say "4 read back"
  jq -r '.cors[0] | "  origins \(.origin | join(" ")) · methods \(.method | join(" ")) · response headers \(.responseHeader | join(" ")) · max age \(.maxAgeSeconds)s"' "$TMP/bucket.json"
  nogo ""; echo; echo "CORS OK — gs://$B allows browser uploads from exactly: $(printf '%s' "$want" | tr '\n' ' ') (${change% }) — GO. Next: $(cmdline verify) (if this stage hit a time limit earlier, run status in a minute first to confirm the origins)"
}

# ── verify ────────────────────────────────────────────────────────────────────
# preflight ORIGIN → PF_CODE, PF_ORIGIN, PF_METHODS, PF_HEADERS: what a browser's preflight for the app's upload PUT gets
preflight() {
  PF_CODE=$(curl -s -m 30 -o /dev/null -D "$TMP/pf.h" -w '%{http_code}' -X OPTIONS -H "Origin: $1" \
    -H 'Access-Control-Request-Method: PUT' -H "Access-Control-Request-Headers: ${UPLOAD_HEADERS// /,}" \
    "$(pub "https://storage.googleapis.com/$B/$PROBE")" || true)
  PF_ORIGIN=$(tr -d '\r' < "$TMP/pf.h" 2>/dev/null | awk 'tolower($1) == "access-control-allow-origin:" { print $2 }' | tail -1)
  PF_METHODS=$(tr -d '\r' < "$TMP/pf.h" 2>/dev/null | awk 'tolower($1) == "access-control-allow-methods:" { $1 = ""; print }' | tail -1 | tr -d ' ')
  PF_HEADERS=$(tr -d '\r' < "$TMP/pf.h" 2>/dev/null | awk 'tolower($1) == "access-control-allow-headers:" { $1 = ""; print }' | tail -1 | tr -d ' ' | tr 'A-Z' 'a-z')
}
# allowed = this origin, the PUT, and EVERY header the upload sends (header names compare without case)
pf_allows() { case $PF_CODE in 200|204) ;; *) return 1;; esac; [ "$PF_ORIGIN" = "$1" ] || return 1
              local h; for h in $UPLOAD_HEADERS; do case ",$PF_HEADERS," in *",$h,"*) ;; *) return 1;; esac; done
              case ",$PF_METHODS," in *,PUT,*) return 0;; esac; return 1; }

verify() {
  nogo "VERIFY — could not finish — NO-GO. Nothing was changed except, at most, the probe object. Rerun: $(cmdline verify)"
  say "1 bucket fields"
  bucket_state; [ "$BSTATE" = present ] || stop "gs://$B is not there ($BSTATE). Run: $(cmdline bucket)"
  local w; w=$(bucket_wrong); [ -z "$w" ] && ok "every field as specified" || { printf '%s\n' "$w" | sed 's/^/  PROBLEM: /'; FAILS=$((FAILS + $(printf '%s\n' "$w" | grep -c .))); }
  local origins norigins=0 cw; origins=$(cors_origins); cw=$(cors_wrong)
  say "2 who may do what"
  if bucket_policy; then
    has_binding "$TMP/bpol.json" $ROLE_OBJ "serviceAccount:$SA" && ok "$ROLE_OBJ on gs://$B for the service account" || bad "the service account has no $ROLE_OBJ on gs://$B"
    [ -z "$(sa_other_roles)" ] && ok "no other bucket role for it" || bad "other bucket roles for the service account: $(sa_other_roles)"
    [ -z "$(public_members)" ] && ok "no public member in the bucket policy" || bad "public members in: $(public_members)"
  else bad "could not read the bucket policy"; showerr; fi
  if sa_policy; then has_binding "$TMP/sapol.json" $ROLE_TC "serviceAccount:$SA" && ok "the service account may sign as itself" || bad "no $ROLE_TC for the service account on itself"
  else bad "could not read the service account's policy"; showerr; fi
  local apiok=0; api_enabled $API_IC && { ok "$API_IC enabled"; apiok=1; } || bad "$API_IC is not enabled"
  # what a storage provider does to a firm's files: create, get, list, delete
  local p miss=""
  if g 60 iam roles describe $ROLE_OBJ --format=json > "$TMP/role.json"; then
    for p in $NEED_PERMS; do jq -e --arg p "$p" 'any(.includedPermissions[]?; . == $p)' "$TMP/role.json" >/dev/null || miss="$miss $p"; done
    [ -z "$miss" ] && ok "$ROLE_OBJ includes create, get, list and delete (Google's current definition)" || bad "$ROLE_OBJ lacks:$miss"
  else bad "could not read the definition of $ROLE_OBJ"; showerr; fi
  if [ $apiok = 1 ]; then
    local tok; tok=$(g 60 auth print-access-token --impersonate-service-account="$SA")
    if [ -n "$tok" ]; then
      local q=""; for p in $NEED_PERMS; do q="$q&permissions=$p"; done
      curl -s -m 30 -H "Authorization: Bearer $tok" -o "$TMP/perm.json" "$(pub "https://storage.googleapis.com/storage/v1/b/$B/iam/testPermissions?${q#&}")" || true
      tok=""; miss=""
      for p in $NEED_PERMS; do jq -e --arg p "$p" 'any(.permissions[]?; . == $p)' "$TMP/perm.json" >/dev/null 2>&1 || miss="$miss $p"; done
      [ -z "$miss" ] && ok "as the service account, on gs://$B: create, get, list, delete all allowed" || bad "as the service account, on gs://$B, NOT allowed:$miss"
    elif grep -qiE 'PERMISSION_DENIED|getAccessToken|iam.serviceAccounts|403' "$ERR"; then
      echo "  you cannot impersonate the service account — its effective-permission check is deferred to the app's own storage check: GO"
    else bad "could not get a token as the service account"; showerr; fi
  fi
  say "3 CORS as configured"
  if [ "$(cors_rules)" = 0 ]; then bad "no CORS on the bucket: a browser cannot upload to it. Run: $(cmdline cors)"
  elif [ -n "$cw" ]; then printf '%s\n' "$cw" | sed 's/^/  PROBLEM: /'; FAILS=$((FAILS + $(printf '%s\n' "$cw" | grep -c .)))
  else ok "one rule: ${CORS_METHODS} from $(printf '%s' "$origins" | tr '\n' ' ') · max age ${CORS_AGE}s"; fi
  norigins=$(printf '%s\n' "$origins" | grep -c .)
  say "4 probe object gs://$B/$PROBE"
  printf '%s' "$PROBE_TEXT" > "$TMP/probe.txt"
  local md5; md5=$(openssl md5 -binary "$TMP/probe.txt" | base64)
  if g 60 storage objects describe "gs://$B/$PROBE" --raw --format=json > "$TMP/probe.json"; then
    [ "$(jq -r '.md5Hash' "$TMP/probe.json")" = "$md5" ] && ok "present, content as written" || bad "present but its content changed (md5 $(jq -r '.md5Hash' "$TMP/probe.json"), expected $md5)"
  elif grep -qE '404|not found' "$ERR"; then
    local rc; g 120 storage cp "$TMP/probe.txt" "gs://$B/$PROBE" --content-type=text/plain; rc=$?; timedout $rc
    if g 60 storage objects describe "gs://$B/$PROBE" --raw --format=json > "$TMP/probe.json" && [ "$(jq -r '.md5Hash' "$TMP/probe.json")" = "$md5" ]; then ok "uploaded and read back (kept from now on)"
    else bad "could not upload the probe object"; showerr; fi
  else bad "could not read the probe object"; showerr; fi
  say "5 nobody outside gets in"
  local c1 c2
  c1=$(curl -s -m 30 -o "$TMP/anon.out" -w '%{http_code}' "$(pub "https://storage.googleapis.com/$B/$PROBE")" || true)
  c2=$(curl -s -m 30 -o /dev/null -w '%{http_code}' "$(pub "https://storage.googleapis.com/$B/")" || true)
  case $c1 in 401|403) ok "anonymous GET of the probe: HTTP $c1 (refused)";; *) bad "anonymous GET of the probe answered HTTP $c1 (must be 401 or 403)";; esac
  case $c2 in 401|403) ok "anonymous listing of the bucket: HTTP $c2 (refused)";; *) bad "anonymous listing answered HTTP $c2 (must be 401 or 403)";; esac
  say "6 a URL signed as the service account opens the probe; a tampered one does not"
  local SIGN=""
  if [ $apiok = 1 ] && g 120 storage sign-url "gs://$B/$PROBE" --impersonate-service-account="$SA" --duration=5m --format='value(signed_url)' > "$TMP/signed.txt"; then
    local su ts cs ct t0=$SECONDS; su=$(pub "$(head -1 "$TMP/signed.txt")")
    local sig nd; sig=${su#*[xX]-[gG]oog-[sS]ignature=}; sig=${sig%%&*}
    [ "${sig: -1}" = 0 ] && nd=1 || nd=0; ts=${su/$sig/${sig%?}$nd}
    while :; do  # a new grant can take a minute or two to reach storage
      cs=$(curl -s -m 30 -o "$TMP/signed.out" -w '%{http_code}' "$su" || true)
      [ "$cs" = 200 ] && break; [ $((SECONDS - t0)) -ge "$SIGN_WAIT" ] && break
      echo "  signed URL: HTTP $cs — waiting for the grant to propagate"; sleep "$POLL"
    done
    ct=$(curl -s -m 30 -o /dev/null -w '%{http_code}' "$ts" || true)
    [ "$cs" = 200 ] && cmp -s "$TMP/signed.out" "$TMP/probe.txt" && ok "signed URL (5 min, signed by the service account): HTTP 200, the probe's exact bytes" || bad "signed URL answered HTTP $cs (must be 200 with the probe's bytes)"
    [ "$ts" != "$su" ] && [ "$ct" = 403 ] && ok "same URL with one signature digit changed: HTTP 403" || bad "tampered signed URL answered HTTP $ct (must be 403)"
    SIGN="proven with your identity acting as the service account"
  elif [ $apiok = 1 ] && grep -qiE 'PERMISSION_DENIED|getAccessToken|signBlob|iam.serviceAccounts|403' "$ERR"; then
    echo "  you cannot impersonate the service account — signing proof deferred to the app's own storage check: GO"
    showerr; SIGN="NOT proven here: you cannot impersonate the service account, so it is left to the app's own storage check"
  elif [ $apiok = 1 ]; then bad "could not sign a URL"; showerr
  fi
  say "7 a browser's preflight for an upload: allowed from each origin, refused from any other"
  if [ "$norigins" -gt 0 ]; then
    local o t1
    while IFS= read -r o; do
      case "$o" in *\**) echo "  $o is a wildcard, not an origin a browser sends: no preflight for it"; continue;; esac
      t1=$SECONDS
      while :; do  # a new CORS setting can take a little while to reach storage
        preflight "$o"; pf_allows "$o" && break
        [ $((SECONDS - t1)) -ge "$CORS_WAIT" ] && break
        echo "  preflight from $o: HTTP $PF_CODE, not allowed yet — waiting for the setting to reach storage"; sleep "$POLL"
      done
      pf_allows "$o" && ok "preflight (PUT + upload headers) from $o: HTTP $PF_CODE, allowed" \
        || bad "preflight from $o is NOT allowed (HTTP $PF_CODE, allow-origin '${PF_ORIGIN}', allow-methods '${PF_METHODS}', allow-headers '${PF_HEADERS}'; asked for PUT with ${UPLOAD_HEADERS// /,})"
    done <<< "$origins"
    preflight "$DENIED_ORIGIN"
    case $PF_CODE in
      ""|000) bad "preflight from $DENIED_ORIGIN got no answer, so nothing is known about other origins" ;;
      *) [ -z "$PF_ORIGIN" ] && ok "preflight from $DENIED_ORIGIN: HTTP $PF_CODE with no allow-origin (refused)" \
           || bad "preflight from $DENIED_ORIGIN is ALLOWED (allow-origin '$PF_ORIGIN'): the bucket accepts origins nobody named" ;;
    esac
  else echo "  skipped: the bucket has no CORS origin (3 above)"; fi
  echo
  if [ "$FAILS" = 0 ]; then
    nogo ""; echo "VERIFY OK — gs://$B: bucket, access, signing ($SIGN) and browser uploads from $norigins origin(s) all as specified — GO. Next: none in this script; the bucket is ready and nothing uses it yet (send this log to the manager). To see it again: $(cmdline status)"
  else
    nogo ""; echo "VERIFY: $FAILS problem(s) above — NO-GO. Send this log to the manager."; exit 1
  fi
}

# ── rollback ──────────────────────────────────────────────────────────────────
rollback() {
  local again="bash ~/d5_bucket.sh rollback $B${ARGS:+ $ARGS}"
  nogo "ROLLBACK NOT DONE — NO-GO. Rerun: $again (it carries on from what is left)."
  say "1 the bucket must hold nothing but the probe object (otherwise it is in use: refused)"
  bucket_state
  case $BSTATE in
    present)
      g 300 storage objects list "gs://$B" --format='value(name)' > "$TMP/objs.txt" || { showerr; stop "could not list the bucket. Nothing was changed."; }
      if grep -vqx "$PROBE" "$TMP/objs.txt"; then
        echo "  $(grep -vxc "$PROBE" "$TMP/objs.txt") object(s) besides the probe, e.g. $(grep -vx "$PROBE" "$TMP/objs.txt" | head -3 | tr '\n' ' ')"
        nogo "ROLLBACK REFUSED — gs://$B holds objects — NO-GO. Nothing was changed."; exit 1
      fi
      g 300 storage objects list "gs://$B" --soft-deleted --format='value(name)' > "$TMP/soft.txt" 2>/dev/null && [ -s "$TMP/soft.txt" ] \
        && echo "  note: $(grep -c . "$TMP/soft.txt") soft-deleted object(s) in it (restorable for 30 days; they go with the bucket)"
      echo "  empty apart from the probe" ;;
    absent) echo "  no bucket" ;;
    *) showerr; stop "could not read the bucket ($BSTATE). Nothing was changed." ;;
  esac
  # Each write below is judged by reading the result back, never by gcloud's exit code: a delete that
  # landed and whose answer was lost is retried by gcloud, gets 404, and gcloud reports a failure.
  # The same happens on a rerun after a time limit: `gcloud storage` does its work in worker
  # processes, the limit stops only gcloud itself, and a worker left behind can still land the
  # request some seconds later (seen on the harness: the rerun's own delete then met 404).
  local p
  for p in $PARTS; do
    case $p in
      cors)
        say "cors: the bucket's CORS"
        if [ "$BSTATE" = present ] && [ "$(cors_rules)" != 0 ]; then
          g 120 storage buckets update "gs://$B" --clear-cors || showerr
          bucket_state; [ "$BSTATE" = present ] && [ "$(cors_rules)" = 0 ] || stop "the bucket's CORS is still there"
          echo "  CORS cleared"
        else echo "  no CORS"; fi ;;
      iam)
        say "iam: the bucket grant"
        if [ "$BSTATE" = present ] && bucket_policy && has_binding "$TMP/bpol.json" $ROLE_OBJ "serviceAccount:$SA"; then
          g 120 storage buckets remove-iam-policy-binding "gs://$B" --member="serviceAccount:$SA" --role=$ROLE_OBJ --format=none || showerr
          bucket_policy && ! has_binding "$TMP/bpol.json" $ROLE_OBJ "serviceAccount:$SA" || stop "the bucket grant is still there"
          echo "  bucket grant removed"
        else echo "  no bucket grant"; fi
        echo "  the self-signing grant and $API_IC are left as they are: the comms archive and every other document bucket sign with them" ;;
      bucket)
        say "bucket: the probe, then gs://$B"
        if [ "$BSTATE" = present ]; then
          if grep -qx "$PROBE" "$TMP/objs.txt"; then
            g 120 storage rm "gs://$B/$PROBE" || showerr
            bucket_state
            if [ "$BSTATE" != absent ]; then
              g 120 storage objects list "gs://$B" --format='value(name)' > "$TMP/objs.txt" || { showerr; stop "could not list the bucket again"; }
              [ -s "$TMP/objs.txt" ] && stop "the bucket still holds objects ($(head -3 "$TMP/objs.txt" | tr '\n' ' '))"
              echo "  probe deleted"
            fi
          fi
          [ "$BSTATE" = absent ] || g 300 storage buckets delete "gs://$B" || showerr
          bucket_state; [ "$BSTATE" = absent ] || stop "the bucket is still there ($BSTATE)"
          echo "  bucket deleted"
        else echo "  no bucket"; fi ;;
    esac
  done
  nogo ""; echo; echo "ROLLED BACK ($PARTS) for gs://$B — GO. The self-signing grant and $API_IC are left on purpose (shared). Next: $(cmdline status)"
}

main() {
  trap "" PIPE   # if the terminal goes away, keep going
  # The traps write to fd 3, the stage's real output: a trap runs inside whatever redirection the
  # interrupted command had (e.g. `g … > file`), so a plain echo would land in that file, unseen.
  exec 3>&1
  trap 'rc=$?; rm -rf "$TMP"; if [ $rc -ne 0 ] && [ -n "$NOGO" ]; then echo >&3; echo "$NOGO" >&3; fi' EXIT
  trap 'echo >&3; echo "--- interrupted" >&3; exit 130' INT
  trap 'exit 129' HUP TERM
  echo "d5_bucket.sh $CMD $B${ARGS:+ $ARGS} — $(date -u '+%Y-%m-%d %H:%M UTC') — $(sha256sum "$0" 2>/dev/null | cut -c1-12)"
  case "$CMD" in
    precheck) precheck ;;
    status)   status ;;
    bucket)   bucket ;;
    iam)      iam ;;
    cors)     cors ;;
    verify)   verify ;;
    rollback) rollback ;;
  esac
}

main 2>&1 | tee -i ~/d5_$CMD.log | tee -i -a ~/d5_all.log
exit ${PIPESTATUS[0]}
