#!/bin/bash
# The arguments are judged before anything is called. Every refused shape of bucket name, origin
# and part, on every stage, ends in exit 2 and one NO-GO line — and, by effect, not one request
# reached the stub and its state is identical (`refused`, h.sh). The stub holds buckets a
# careless name would have reached, so a check that stopped refusing would change them.
. "$(dirname "$0")/h.sh"
[ -n "${S0_SHARED:-}" ] || { stub_up || exit 1; trap stub_down EXIT; }
STAGES="precheck status bucket iam cors verify rollback"
L64=lsg-yc-docs-$(printf 'a%.0s' $(seq 1 52))      # 64 characters
L63=lsg-yc-docs-$(printf 'a%.0s' $(seq 1 51))      # 63: the longest allowed
NL=$'lsg-yc-docs-acme\nlsg-yc-comms-archive'
# the project's other buckets, as a finished tenant bucket each (empty: rollback would delete them)
others() { [ "$SKIP" = 1 ] && return 0; prep bucket $BN; prep iam $BN; prep cors $BN $O1
  spy "import copy
for n in ('lsg-yc-comms-archive','lsg-yc-migration','uploads.4lsg.com','lsg-yc-docs-','LSG-YC-DOCS-ACME','lsg-yc-docs-acme-'):
    s['buckets'][n]=copy.deepcopy(s['buckets']['$BN'])"; }

scen "N0 one name per rule, on rollback of the bucket"
refused rollback lsg-yc-comms-archive bucket        # the prefix
refused rollback lsg-yc-docs-Acme bucket            # the characters
refused rollback "$L64" bucket                      # the length
refused rollback lsg-yc-docs-acme- bucket           # the last character
refused rollback "" bucket                          # no name

scen "O0 one origin per rule"
for o in 'https://*.4lsg.com' http://app.4lsg.com app.4lsg.com https://app.4lsg.com/ https://app.4lsg.com/x https://app.4lsg.com:8443 https://localhost https://not-allowed.example; do refused cors $BN "$o"; done
refused cors $BN

scen "N1 the project's other buckets are refused on every stage"
others
for st_ in $STAGES; do for n in lsg-yc-comms-archive lsg-yc-migration uploads.4lsg.com; do
  if [ $st_ = cors ]; then refused $st_ "$n" $O1; else refused $st_ "$n"; fi
  check "$st_ $n: says which names it touches" 'has "REFUSED: " && { has "this script only touches buckets named lsg-yc-docs-<tenant>" || has "only lowercase letters, digits and hyphens"; }'
done; done
check "all seven buckets still there" '[ "$(st "len(s[\"buckets\"])")" = 7 ]'

scen "N2 rollback cannot reach a bucket outside the prefix, whatever the part"
others
for part in "" cors iam bucket; do for n in lsg-yc-comms-archive lsg-yc-migration uploads.4lsg.com lsg-yc-docs- xlsg-yc-docs-acme lsg-yc-doc-acme; do
  refused rollback "$n" $part
done; done
check "all seven buckets still there, the comms archive with its grant and CORS" '[ "$(st "len(s[\"buckets\"])")" = 7 ] && [ "$(st "\"cors\" in s[\"buckets\"][\"lsg-yc-comms-archive\"][\"res\"]")" = true ]'

scen "N3 every other refused shape of a bucket name, on every stage"
others
for st_ in $STAGES; do
  for n in "" lsg-yc-docs- LSG-YC-DOCS-ACME lsg-yc-docs-Acme lsg-yc-docs-acme_1 lsg-yc-docs-acme.com lsg-yc-docs-acme- gs://lsg-yc-docs-acme lsg-yc-docs-acme/x "lsg-yc-docs-acme x" "lsg-yc-docs-acme " " lsg-yc-docs-acme" xlsg-yc-docs-acme lsg-yc-doc-acme "lsg-yc-docs-acmé" "$L64" "$NL" 'lsg-yc-docs-*' '-lsg-yc-docs-acme' 'lsg-yc-docs-a;id'; do
    if [ $st_ = cors ]; then refused $st_ "$n" $O1; else refused $st_ "$n"; fi
  done
done
check "all seven buckets still there" '[ "$(st "len(s[\"buckets\"])")" = 7 ]'

scen "N4 the reason is said in one line"
refused status ""; check "missing name" 'lastm "BUCKET NAME .* REFUSED: no bucket name was given — NO-GO"'
refused status "$L64"; check "too long" 'lastm "REFUSED: a bucket name is 3 to 63 characters long \(this one is 64\) — NO-GO"'
refused status lsg-yc-docs-Acme; check "upper case" 'lastm "REFUSED: a bucket name here holds only lowercase letters, digits and hyphens — NO-GO"'
refused status lsg-yc-comms-archive; check "prefix" 'lastm "BUCKET NAME lsg-yc-comms-archive REFUSED: this script only touches buckets named lsg-yc-docs-<tenant> — NO-GO"'
refused status lsg-yc-docs-acme-; check "trailing hyphen" 'lastm "REFUSED: a bucket name ends with a letter or a digit — NO-GO"'
check "the whole output is that one line" '[ "$(grep -c . "$OUT")" = 1 ]'

scen "N5 no command, an unknown command: usage, exit 2, nothing called"
refused; check "usage shown" 'has "bash ~/d5_bucket.sh precheck <bucket>"'; check "says so" "lastm \"UNKNOWN COMMAND '' — NO-GO\""
refused env $BN; check "the env stage does not exist here" "lastm \"UNKNOWN COMMAND 'env' — NO-GO\""
refused calibrate $BN; refused delete $BN; refused $BN status

scen "N6 words after the bucket name are refused where none is taken"
prep bucket $BN
for st_ in precheck status bucket iam verify; do refused $st_ $BN extra; refused $st_ $BN $BN2; done
check "says so" "lastm \"'verify' TAKES THE BUCKET NAME AND NOTHING ELSE\""
refused rollback $BN everything; check "unknown part named" 'lastm "ROLLBACK — unknown part everything "'
refused rollback $BN env; refused rollback $BN iam bucket; refused rollback $BN bucket $BN2
check "the bucket is still there" '[ "$(buckets)" = "[\"$BN\"]" ]'

scen "O1 every refused shape of an origin: nothing called, the bucket's CORS as it was"
prep bucket $BN; prep iam $BN; prep cors $BN $O1
for o in '*' 'https://*' 'https://*.4lsg.com' 'http://app.4lsg.com' 'https://app.4lsg.com/' 'https://app.4lsg.com/upload' 'app.4lsg.com' '//app.4lsg.com' 'https://APP.4lsg.com' 'https://app.4lsg.com:8443' 'https://localhost' 'https://' 'https://.4lsg.com' 'https://app..4lsg.com' 'https://-app.4lsg.com' 'https://app.4lsg.com?x=1' 'https://app.4lsg.com#x' 'https://user@app.4lsg.com' 'https://app.4lsg.com ' 'https://not-allowed.example' 'ftp://app.4lsg.com' ''; do
  refused cors $BN "$o"
  refused cors $BN $O1 "$o" $O2          # one bad origin among good ones refuses the whole command
done
refused cors $BN; check "no origin: says how to remove CORS instead" 'lastm "CORS NEEDS AT LEAST ONE ORIGIN .*rollback $BN cors\) — NO-GO"'
check "CORS still exactly as it was" "cors_is $O1"

scen "O2 the reason is said in one line"
refused cors $BN '*'; check "wildcard" 'lastm "ORIGIN .* REFUSED: a wildcard is not allowed: name each origin — NO-GO"'
refused cors $BN http://app.4lsg.com; check "http" 'lastm "ORIGIN http://app.4lsg.com REFUSED: http:// is not allowed \(https only\) — NO-GO"'
refused cors $BN https://app.4lsg.com/; check "trailing slash" 'lastm "REFUSED: no trailing slash — NO-GO"'
refused cors $BN https://app.4lsg.com/x; check "path" 'lastm "REFUSED: no path"'
refused cors $BN https://app.4lsg.com:8443; check "port" 'lastm "REFUSED: no port — NO-GO"'
refused cors $BN https://not-allowed.example; check "the stranger" 'lastm "REFUSED: that is the origin the verify stage expects to be refused — NO-GO"'

scen "A1 the longest allowed name, and one with digits and inner hyphens, are accepted"
run status "$L63"; check "63 characters: not refused, GO" '[ "$RC" = 0 ] && lastm "Next: bash ~/d5_bucket.sh bucket $L63\$"'
run bucket lsg-yc-docs-4lsg-2; check "created" '[ "$RC" = 0 ] && [ "$(buckets)" = "[\"lsg-yc-docs-4lsg-2\"]" ]'
run status lsg-yc-docs-a; check "one character after the prefix: accepted" '[ "$RC" = 0 ]'
summary names
[ $FAILN = 0 ]
