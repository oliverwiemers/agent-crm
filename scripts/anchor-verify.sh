#!/usr/bin/env bash
# anchor-verify.sh: read-only re-check of the published anchors from a fresh clone.
# Walks the whole anchors history from the root (append-only check), then checks the database
# against every published line with `crm verify-audit --anchor-readonly`. Writes only to its own
# temporary directory, which it removes. See docs/anchor-publishing.md.
#
# Exit codes: 0 ok; 2, 4, 5, 7 integrity ALARM (one "ALARM:" line on stderr); 6 clone failure
# (one "RETRY:" line on stderr); 64 usage or configuration error.
set -Eeuo pipefail

PROG="anchor-verify.sh"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/anchor-common.sh
. "$SCRIPT_DIR/anchor-common.sh"

usage() {
    cat <<'EOF'
Usage: anchor-verify.sh <anchors-remote>

<anchors-remote> is a path or URL git can clone (the anchors repository, or a local bare copy).

Environment:
  CRM            crm executable to run (a path; may contain spaces)   default: the repo's ./crm
  ANCHOR_BRANCH  branch of the anchors repository                     default: main
  EXPECT_DB_ID   optional pinned db_id; a different database is an alarm (exit 4)
  The crm environment (AGENT_CRM_DB, AGENT_CRM_EXPECT_MODE) is passed through unchanged.

Commit times in the anchors history are claims written by the publisher, not proof of push time.
EOF
}

config_error() {
    printf '%s: %s\n' "$PROG" "$1" >&2
    exit 64
}

case "${1:-}" in
    -h|--help) usage; exit 0 ;;
esac
[ "$#" -eq 1 ] && [ -n "$1" ] || { usage >&2; exit 64; }
remote_arg="$1"
CRM="${CRM:-$SCRIPT_DIR/../crm}"
BRANCH="${ANCHOR_BRANCH:-main}"
[ -f "$CRM" ] && [ -x "$CRM" ] || config_error "CRM is not an executable file: $CRM"
git check-ref-format --branch "$BRANCH" >/dev/null 2>&1 || config_error "invalid ANCHOR_BRANCH: $BRANCH"
if [ -n "${EXPECT_DB_ID:-}" ] && ! [[ "$EXPECT_DB_ID" =~ $ANCHOR_DB_ID_RE ]]; then
    config_error "EXPECT_DB_ID must be 32 lowercase hex characters"
fi

export GIT_TERMINAL_PROMPT=0
tmp=""
cleanup() {
    if [ -n "$tmp" ] && [ -d "$tmp" ]; then
        rm -rf -- "$tmp"
    fi
}
trap cleanup EXIT
# One RETRY line for an unexpected failure; inside a command substitution only the outer shell prints it.
trap 'rc=$?; if [ "$BASH_SUBSHELL" -eq 0 ]; then printf "RETRY: unexpected error (exit %s) at %s line %s: %s\n" "$rc" "$PROG" "$LINENO" "$BASH_COMMAND" >&2; fi; exit 6' ERR
tmp="$(mktemp -d "${TMPDIR:-/tmp}/anchor-verify.XXXXXX")"
tmp="$(cd "$tmp" && pwd -P)"
clone="$tmp/clone"

if ! git -c core.hooksPath=/dev/null clone --quiet --no-checkout --single-branch --branch "$BRANCH" -- "$remote_arg" "$clone" 2>"$tmp/net.err"; then
    anchor_retry "cannot clone the anchors remote ($(anchor_first_line "$tmp/net.err"))"
fi

if ! status_out="$("$CRM" status 2>"$tmp/status.err")"; then
    anchor_alarm 4 "database lineage unknown: crm status failed ($(anchor_first_line "$tmp/status.err"))"
fi
db_id="$(anchor_db_id_from_status "$status_out")"
[ -n "$db_id" ] || anchor_alarm 4 "database lineage unknown: crm status reports no db_id"
if [ -n "${EXPECT_DB_ID:-}" ] && [ "$db_id" != "$EXPECT_DB_ID" ]; then
    anchor_alarm 4 "database lineage changed: db_id $db_id is not the pinned EXPECT_DB_ID $EXPECT_DB_ID"
fi
log_rel="anchors/$db_id.log"

hist_rc=0
anchor_check_history "$clone" HEAD "$log_rel" "$tmp" || hist_rc=$?
if [ "$hist_rc" -eq 1 ]; then
    anchor_alarm 7 "published log edited: commit $ANCHOR_BAD_COMMIT $ANCHOR_BAD_REASON"
elif [ "$hist_rc" -ne 0 ]; then
    anchor_retry "git failed while walking the anchors history"
fi

head_entry="$(git -C "$clone" ls-tree HEAD -- "$log_rel")"
[ -n "$head_entry" ] || anchor_alarm 5 "no published log: $log_rel is missing on $BRANCH"
[ "${head_entry%% *}" = "100644" ] || anchor_alarm 7 "published log edited: $log_rel on $BRANCH is not a regular file"
git -C "$clone" cat-file blob "HEAD:$log_rel" > "$tmp/anchors.log"

if ! "$CRM" verify-audit --anchor-readonly --anchor-file "$tmp/anchors.log" > "$tmp/verify.json" 2>"$tmp/verify.err"; then
    anchor_alarm 2 "verify-audit --anchor-readonly failed ($(anchor_error_reason "$tmp/verify.json")): $(anchor_first_line "$tmp/verify.json")"
fi

head_sha="$(git -C "$clone" rev-parse HEAD)"
commits="$(git -C "$clone" rev-list --count HEAD)"
log_commits="$(git -C "$clone" rev-list --count HEAD -- "$log_rel")"
lines="$(wc -l < "$tmp/anchors.log")"
lines=$((lines + 0))
newest_n="$(sed -n '$p' "$tmp/anchors.log" | cut -d: -f2)"
entries="$(sed -n 's/.*"entries": \([0-9]*\).*/\1/p' "$tmp/verify.json" | sed -n '1p')"

printf 'anchor-verify: ok\n'
printf '  remote:   %s (branch %s, head %s)\n' "$remote_arg" "$BRANCH" "$head_sha"
printf '  history:  %s commits checked from the root, %s of them change %s; every change only appended\n' "$commits" "$log_commits" "$log_rel"
printf '  log:      %s lines; newest anchored n=%s; the database now has %s entries and matches every line\n' "$lines" "$newest_n" "${entries:-?}"
printf '  times:    commit times and claimed-time lines are written by the publisher: claims, not proof of push time\n'
