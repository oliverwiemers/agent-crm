# shellcheck shell=bash
# Shared helpers for anchor-publish.sh and anchor-verify.sh. Sourced, never executed.
# Uses only bash, git, and POSIX tools (plus head -c, which macOS and GNU both have).
# See docs/anchor-publishing.md.

ANCHOR_DB_ID_RE='^[0-9a-f]{32}$'
ANCHOR_SHA_RE='^[0-9a-f]{40}([0-9a-f]{24})?$'

# Set by anchor_check_history when it finds a violation.
ANCHOR_BAD_COMMIT=""
ANCHOR_BAD_REASON=""

anchor_alarm() {  # <exit code> <what was detected>
    printf 'ALARM: %s\n' "$2" >&2
    exit "$1"
}

anchor_retry() {  # <message>; operational failure, not an integrity alarm
    printf 'RETRY: %s\n' "$1" >&2
    exit 6
}

anchor_first_line() {  # <file>: first line of a file, for short error messages
    if [ -s "$1" ]; then
        sed -n '1p' "$1"
    else
        printf '%s' "no output"
    fi
}

# Prints the db_id from one line of `crm status` output, or nothing.
anchor_db_id_from_status() {
    case "$1" in
        '{"ok": true, "command": "status"'*) ;;
        *) return 0 ;;
    esac
    printf '%s\n' "$1" | sed -n 's/.*"db_id": "\([0-9a-f]\{32\}\)".*/\1/p' | sed -n '1p'
}

# Prints error.details.reason (or error.code) from a crm error envelope file, or "unknown".
anchor_error_reason() {
    local reason
    reason=$(sed -n 's/.*"reason": "\([a-z_]*\)".*/\1/p' "$1" | sed -n '1p')
    if [ -z "$reason" ]; then
        reason=$(sed -n 's/.*"code": "\([a-z_]*\)".*/\1/p' "$1" | sed -n '1p')
    fi
    printf '%s\n' "${reason:-unknown}"
}

# anchor_check_history <repo> <range> <log path in tree> <tmp dir>
# Walks every commit in <range> (git rev-list syntax, oldest first). The history must be linear,
# the log must be a regular file wherever it exists, and in every commit the log of its parent
# must be a byte prefix of its own log: lines may only be appended, never changed or removed.
# Returns 0 when every commit holds, 1 on a violation (sets ANCHOR_BAD_COMMIT and ANCHOR_BAD_REASON),
# and 2 when git itself fails.
anchor_check_history() {
    local repo="$1" range="$2" path="$3" tmp="$4"
    local list c p extra entry_c entry_p mode_c blob_c blob_p size_p
    list=$(git -C "$repo" rev-list --reverse --topo-order --parents "$range") || return 2
    while read -r c p extra; do
        [ -n "$c" ] || continue
        if [ -n "${extra:-}" ]; then
            ANCHOR_BAD_COMMIT=$c
            ANCHOR_BAD_REASON="is a merge commit (the anchors history must be linear)"
            return 1
        fi
        entry_c=$(git -C "$repo" ls-tree "$c" -- "$path") || return 2
        if [ -n "$entry_c" ]; then
            mode_c=${entry_c%% *}
            if [ "$mode_c" != "100644" ]; then
                ANCHOR_BAD_COMMIT=$c
                ANCHOR_BAD_REASON="made $path something other than a regular file (mode $mode_c)"
                return 1
            fi
        fi
        [ -n "${p:-}" ] || continue
        entry_p=$(git -C "$repo" ls-tree "$p" -- "$path") || return 2
        [ -n "$entry_p" ] || continue
        if [ -z "$entry_c" ]; then
            ANCHOR_BAD_COMMIT=$c
            ANCHOR_BAD_REASON="removed $path"
            return 1
        fi
        blob_p=$(printf '%s\n' "$entry_p" | cut -f1 | cut -d' ' -f3)
        blob_c=$(printf '%s\n' "$entry_c" | cut -f1 | cut -d' ' -f3)
        [ "$blob_p" != "$blob_c" ] || continue
        git -C "$repo" cat-file blob "$blob_p" > "$tmp/parent.log" || return 2
        git -C "$repo" cat-file blob "$blob_c" > "$tmp/commit.log" || return 2
        size_p=$(wc -c < "$tmp/parent.log")
        size_p=$((size_p + 0))
        if ! head -c "$size_p" "$tmp/commit.log" | cmp -s - "$tmp/parent.log"; then
            ANCHOR_BAD_COMMIT=$c
            ANCHOR_BAD_REASON="changed or removed earlier bytes of $path"
            return 1
        fi
    done <<EOF
$list
EOF
    return 0
}
