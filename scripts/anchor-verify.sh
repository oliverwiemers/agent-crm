#!/bin/sh
# Checks the database against the published anchors, from a fresh clone.
#
#   ACRM_AGENT=<agent> sh scripts/anchor-verify.sh <url or dir of the anchors repository>
#
# Inputs: ACRM_AGENT (required, passed to acrm as --as), ACRM_BIN (the launcher,
# default bin/acrm in this program), ACRM_HOME (default ~/.agent-crm).
# It prints one line and exits 0 (OK), 1 (ALARM), 2 (ERROR) or 3 (RETRY).
# It writes nothing to the acrm home and never pushes. A clone that fails is
# RETRY whatever the cause: the script cannot tell a typo from an outage.
set -eu

# The preamble below (output helpers, exit trap, ACRM_* handling) is the same in
# anchor-publish.sh on purpose: each script must run on its own.
printed=''
say() { printed=1; printf '%s\n' "$1"; }
alarm() { say "ALARM: $1"; exit 1; }
fail() { say "ERROR: $1"; exit 2; }
retry() { say "RETRY: $1"; exit 3; }

scratch=''
code=''
cleanup() {
  # Every run prints exactly one line. A command that failed where we did not expect it ends here.
  if [ -z "$printed" ]; then
    printf '%s\n' 'ERROR: the script stopped before it finished'
    code=2
  fi
  if [ -n "$scratch" ]; then rm -rf "$scratch"; fi
  if [ -n "$code" ]; then exit "$code"; fi
}
trap cleanup EXIT
trap 'exit 2' HUP INT TERM

GIT_TERMINAL_PROMPT=0
export GIT_TERMINAL_PROMPT

[ "$#" -eq 1 ] || fail 'usage: ACRM_AGENT=<agent> anchor-verify.sh <url or dir of the anchors repository>'
source=$1
[ -n "${ACRM_AGENT:-}" ] || fail 'set ACRM_AGENT to the agent name that acrm should run as'
agent=$ACRM_AGENT
case "$agent" in
  *[!A-Za-z0-9._-]*) fail 'ACRM_AGENT may hold only letters, digits, dots, underscores and dashes' ;;
esac

if [ -n "${ACRM_BIN:-}" ]; then
  acrm=$ACRM_BIN
else
  acrm=$(cd "$(dirname "$0")/.." && pwd -P)/bin/acrm
fi
case "$acrm" in
  /*) ;;
  *) acrm=$PWD/$acrm ;;
esac
[ -x "$acrm" ] || fail "cannot run the acrm launcher at $acrm; set ACRM_BIN"

head_out=$("$acrm" audit head --fields db_id,seq,hash --as "$agent" 2>/dev/null) || fail "acrm audit head failed for ACRM_AGENT=$agent; check the name and ACRM_BIN"
db_id=$(printf '%s\n' "$head_out" | sed -n 's/.*"db_id":"\([0-9a-f]\{16\}\)".*/\1/p')
[ -n "$db_id" ] || fail "acrm audit head gave no db_id for ACRM_AGENT=$agent; check the name"

scratch=$(mktemp -d "${TMPDIR:-/tmp}/anchor-verify.XXXXXX") || fail 'cannot make a temporary directory'
git clone -q -- "$source" "$scratch/clone" >/dev/null 2>&1 || retry 'could not clone the anchors repository; check the address, or run again later'

file=$scratch/clone/anchors/$db_id.log
if [ -L "$file" ]; then alarm 'the anchors file for this database is a link, not a file'; fi
[ -f "$file" ] || alarm 'the anchors repository has no file for this database'

verify_out=$("$acrm" audit verify --check-file "$file" --as "$agent" 2>/dev/null || true)
case "$verify_out" in
  '{"ok":true,"data":{"ok":true,'*) ;;
  '{"ok":true,"data":{"ok":false,'*) alarm "audit verify did not pass; to see why, clone the repository and run \"$acrm\" audit verify --check-file \"<clone>/anchors/$db_id.log\" --as $agent" ;;
  *) fail "audit verify gave no usable answer; run \"$acrm\" audit verify --as $agent to see why" ;;
esac

count=$(sed -n '$=' "$file")
newest=$(sed -n '$p' "$file")
newest=${newest%%:*}
[ -n "$count" ] || count=0
[ -n "$newest" ] || newest=none
say "OK: $count checkpoints, newest seq $newest"
