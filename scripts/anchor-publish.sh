#!/usr/bin/env bash
# anchor-publish.sh: check the audit chain against the published anchor log, then publish the next line.
# Run every 15 minutes by a scheduler Oliver installs himself (none is installed by this repo).
# See docs/anchor-publishing.md for setup, what this detects and what it does not, and the exit codes.
#
# Exit codes: 0 published or unchanged; 2, 3, 4, 5, 7 integrity ALARM (one "ALARM:" line on stderr);
# 6 operational failure, retry later (one "RETRY:" line on stderr); 64 usage or configuration error.
set -Eeuo pipefail

PROG="anchor-publish.sh"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
# shellcheck source=scripts/anchor-common.sh
. "$SCRIPT_DIR/anchor-common.sh"

usage() {
    cat <<'EOF'
Usage: anchor-publish.sh [--first]

Checks the audit chain of the agent-crm database against anchors/<db_id>.log in a git clone of the
anchors repository and pushes the new anchor line (never with --force).

  --first   first publish only: create anchors/<db_id>.log if it does not exist yet

Environment:
  ANCHOR_CLONE   local clone of the anchors repository (remote "origin")       required
  ANCHOR_STATE   directory for last_remote_sha and last_verify.json            required
  EXPECT_DB_ID   pinned db_id of the database (32 lowercase hex)                required
  CRM            crm executable to run (a path; may contain spaces)              default: the repo's ./crm
  ANCHOR_BRANCH  branch of the anchors repository                                default: main
  The crm environment (AGENT_CRM_DB, AGENT_CRM_EXPECT_MODE) is passed through unchanged.

Exit codes: 0 ok or unchanged; 2 verify-audit failed; 3 published history rewritten; 4 database
lineage changed; 5 published log missing; 7 published log edited; 6 fetch/push failure (retry);
64 usage or configuration error.
EOF
}

config_error() {
    printf '%s: %s\n' "$PROG" "$1" >&2
    exit 64
}

first=0
while [ "$#" -gt 0 ]; do
    case "$1" in
        --first) first=1 ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; exit 64 ;;
    esac
    shift
done

for var in ANCHOR_CLONE ANCHOR_STATE EXPECT_DB_ID; do
    [ -n "${!var:-}" ] || config_error "$var is not set"
done
CRM="${CRM:-$SCRIPT_DIR/../crm}"
BRANCH="${ANCHOR_BRANCH:-main}"
[[ "$EXPECT_DB_ID" =~ $ANCHOR_DB_ID_RE ]] || config_error "EXPECT_DB_ID must be 32 lowercase hex characters"
[ -f "$CRM" ] && [ -x "$CRM" ] || config_error "CRM is not an executable file: $CRM"
git check-ref-format --branch "$BRANCH" >/dev/null 2>&1 || config_error "invalid ANCHOR_BRANCH: $BRANCH"
[ -d "$ANCHOR_STATE" ] || config_error "ANCHOR_STATE is not a directory: $ANCHOR_STATE"
[ -d "$ANCHOR_CLONE" ] || config_error "ANCHOR_CLONE is not a directory: $ANCHOR_CLONE"
ANCHOR_STATE="$(cd "$ANCHOR_STATE" && pwd -P)"
ANCHOR_CLONE="$(cd "$ANCHOR_CLONE" && pwd -P)"
clone_top="$(git -C "$ANCHOR_CLONE" rev-parse --show-toplevel 2>/dev/null)" || config_error "ANCHOR_CLONE is not a git clone: $ANCHOR_CLONE"
[ "$clone_top" = "$ANCHOR_CLONE" ] || config_error "ANCHOR_CLONE must be the top of its clone: $ANCHOR_CLONE"
case "$ANCHOR_STATE/" in
    "$ANCHOR_CLONE"/*) config_error "ANCHOR_STATE must not be inside ANCHOR_CLONE" ;;
esac
git -C "$ANCHOR_CLONE" remote get-url origin >/dev/null 2>&1 || config_error "ANCHOR_CLONE has no remote named origin"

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
tmp="$(mktemp -d "$ANCHOR_STATE/.anchor-publish.XXXXXX")"

# Hooks, signing, and auto-gc of the clone never run: the clone is only data.
g() {
    git -C "$ANCHOR_CLONE" -c core.hooksPath=/dev/null -c commit.gpgsign=false -c core.autocrlf=false -c gc.auto=0 "$@"
}

save_sha() {
    printf '%s\n' "$1" > "$ANCHOR_STATE/last_remote_sha.tmp"
    mv -f "$ANCHOR_STATE/last_remote_sha.tmp" "$ANCHOR_STATE/last_remote_sha"
}

# 1. Lineage pin: the database must be the one this publisher was set up for.
if ! status_out="$("$CRM" status 2>"$tmp/status.err")"; then
    anchor_alarm 4 "database lineage unknown: crm status failed ($(anchor_first_line "$tmp/status.err")); expected db_id $EXPECT_DB_ID"
fi
db_id="$(anchor_db_id_from_status "$status_out")"
if [ "$db_id" != "$EXPECT_DB_ID" ]; then
    anchor_alarm 4 "database lineage changed: db_id ${db_id:-none} is not the pinned EXPECT_DB_ID $EXPECT_DB_ID"
fi
log_rel="anchors/$db_id.log"
log_file="$ANCHOR_CLONE/$log_rel"

# Last remote sha this publisher saw (saved only after a successful run).
prev=""
if [ -e "$ANCHOR_STATE/last_remote_sha" ]; then
    prev="$(sed -n '1p' "$ANCHOR_STATE/last_remote_sha")"
    [[ "$prev" =~ $ANCHOR_SHA_RE ]] || config_error "$ANCHOR_STATE/last_remote_sha does not hold a commit sha; inspect it before removing it"
fi

# 2. Fetch. Network or server trouble is operational (exit 6), never an alarm.
if ! remote_refs="$(g ls-remote --heads origin "refs/heads/$BRANCH" 2>"$tmp/net.err")"; then
    anchor_retry "cannot reach the anchors remote ($(anchor_first_line "$tmp/net.err")); nothing published"
fi
if [ -z "$remote_refs" ]; then
    if [ -n "$prev" ]; then
        anchor_alarm 3 "published history was rewritten: branch $BRANCH is gone from the anchors remote (last seen $prev)"
    fi
    if [ "$first" -eq 1 ]; then
        config_error "the anchors remote has no branch $BRANCH; create the repository with one initial commit first"
    fi
    anchor_alarm 5 "no published log: the anchors remote has no branch $BRANCH and --first was not given"
fi
if ! g fetch --quiet --no-tags origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>"$tmp/net.err"; then
    anchor_retry "fetch from the anchors remote failed ($(anchor_first_line "$tmp/net.err")); nothing published"
fi
remote="$(g rev-parse --verify --quiet "refs/remotes/origin/$BRANCH^{commit}")"

# 3. Ancestry: what this publisher saw last must still be in the remote history.
if [ -n "$prev" ] && ! g merge-base --is-ancestor "$prev" "$remote" 2>/dev/null; then
    anchor_alarm 3 "published history was rewritten: last seen $prev is not an ancestor of origin/$BRANCH $remote"
fi

# 4. Append-only: every commit since the last seen sha (or since the root) only appended to the log.
range="$remote"
if [ -n "$prev" ]; then
    range="$prev..$remote"
fi
hist_rc=0
anchor_check_history "$ANCHOR_CLONE" "$range" "$log_rel" "$tmp" || hist_rc=$?
if [ "$hist_rc" -eq 1 ]; then
    anchor_alarm 7 "published log edited: commit $ANCHOR_BAD_COMMIT $ANCHOR_BAD_REASON"
elif [ "$hist_rc" -ne 0 ]; then
    anchor_retry "git failed while walking the anchors history; nothing published"
fi

g checkout --quiet --force -B "$BRANCH" "$remote"
g clean -fdxq -- anchors
head_entry="$(g ls-tree HEAD -- "$log_rel")"
verify_flag=""
if [ -z "$head_entry" ]; then
    if [ "$first" -ne 1 ]; then
        anchor_alarm 5 "no published log: $log_rel is missing on origin/$BRANCH and --first was not given"
    fi
    mkdir -p "$ANCHOR_CLONE/anchors"
    verify_flag="--anchor-new"
elif [ "${head_entry%% *}" != "100644" ]; then
    anchor_alarm 7 "published log edited: $log_rel on origin/$BRANCH is not a regular file"
fi

# 5. Verify the chain (and reconcile, for real databases) against every published line.
verify_args=(verify-audit --anchor-file "$log_file")
if [ -n "$verify_flag" ]; then
    verify_args+=("$verify_flag")
fi
if ! "$CRM" "${verify_args[@]}" > "$ANCHOR_STATE/last_verify.json" 2>"$tmp/verify.err"; then
    anchor_alarm 2 "verify-audit failed ($(anchor_error_reason "$ANCHOR_STATE/last_verify.json")); nothing published; see $ANCHOR_STATE/last_verify.json"
fi

# 6. Publish if crm appended a line; never --force.
if [ -n "$(g status --porcelain -- "$log_rel")" ]; then
    n="$(sed -n '$p' "$log_file" | cut -d: -f2)"
    g add -- "$log_rel"
    g -c user.name=agent-crm-anchor -c user.email=anchor@agent-crm.invalid commit --quiet --no-verify \
        -m "anchor $db_id n=$n" \
        -m "claimed-time: $(date -u +%Y-%m-%dT%H:%M:%SZ) (written by the publisher; a claim, not proof of push time)"
    if ! g push --quiet origin "HEAD:refs/heads/$BRANCH" 2>"$tmp/net.err"; then
        anchor_retry "push to the anchors remote failed ($(anchor_first_line "$tmp/net.err")); saved sha unchanged, the next run retries"
    fi
    new_sha="$(g rev-parse HEAD)"
    save_sha "$new_sha"
    printf 'published: %s n=%s commit %s\n' "$db_id" "$n" "$new_sha"
else
    save_sha "$remote"
    printf 'unchanged: %s\n' "$db_id"
fi
