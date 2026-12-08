#!/usr/bin/env bash
# Claude Opus code review wrapper.
# Always pass --model opus; never rely on ~/.claude/settings.json default (fable is forbidden).
set -euo pipefail

# Refuse if CLAUDE_MODEL is set to anything other than opus.
if [ -n "${CLAUDE_MODEL+set}" ] && [ "${CLAUDE_MODEL}" != "opus" ]; then
    echo "error: CLAUDE_MODEL must be unset or 'opus' (got: '${CLAUDE_MODEL}')" >&2
    exit 1
fi

usage() {
    echo "Usage: $0 <output-file> [base-ref]" >&2
}

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || [ -z "${1}" ]; then
    usage
    exit 2
fi

if [ "$#" -eq 2 ] && [ -z "${2}" ]; then
    usage
    exit 2
fi

OUTPUT_FILE="$1"
BASE_REF="${2:-origin/main}"

case "$BASE_REF" in
    -*)
        echo "error: invalid base-ref: ${BASE_REF}" >&2
        exit 2
        ;;
esac

case "$OUTPUT_FILE" in
    */)
        echo "error: output-file must be a file path, not a directory: ${OUTPUT_FILE}" >&2
        exit 2
        ;;
esac

if [ -d "$OUTPUT_FILE" ]; then
    echo "error: output-file is a directory: ${OUTPUT_FILE}" >&2
    exit 2
fi

case "$OUTPUT_FILE" in
    /*) ;;
    *) OUTPUT_FILE="$(pwd -P)/${OUTPUT_FILE}" ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
if REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)"; then
    :
elif REPO_ROOT="$(git -C "${SCRIPT_DIR}/.." rev-parse --show-toplevel 2>/dev/null)"; then
    :
else
    echo "error: not inside a git repository" >&2
    exit 1
fi

cd "$REPO_ROOT"
REPO_ROOT="$(pwd -P)"

if ! git rev-parse --verify --quiet "${BASE_REF}^{commit}" >/dev/null; then
    echo "error: base ref not found: ${BASE_REF}" >&2
    exit 1
fi

if ! command -v claude >/dev/null 2>&1; then
    echo "error: claude CLI not found on PATH" >&2
    exit 127
fi

OUTPUT_DIR="$(dirname "$OUTPUT_FILE")"
mkdir -p "$OUTPUT_DIR"
OUTPUT_FILE="$(cd "$OUTPUT_DIR" && pwd -P)/$(basename "$OUTPUT_FILE")"

if [ -d "$OUTPUT_FILE" ]; then
    echo "error: output-file is a directory: ${OUTPUT_FILE}" >&2
    exit 2
fi

DIFF_FILE="$(mktemp /tmp/agent-crm-review-diff.XXXXXX)"
cleanup() {
    rm -f "${DIFF_FILE:-}"
}
trap cleanup EXIT

DIFF_BASE="$(git merge-base "$BASE_REF" HEAD 2>/dev/null || printf '%s' "$BASE_REF")"
CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || printf 'HEAD')"

git diff --no-color --no-ext-diff "$DIFF_BASE" -- > "$DIFF_FILE"

while IFS= read -r -d '' untracked; do
    if [ -d "$untracked" ] && [ ! -L "$untracked" ]; then
        continue
    fi
    if [ "${REPO_ROOT}/${untracked}" = "$OUTPUT_FILE" ]; then
        continue
    fi
    rc=0
    git diff --no-color --no-ext-diff --no-index -- /dev/null "$untracked" >> "$DIFF_FILE" || rc=$?
    if [ "$rc" -ne 0 ] && [ "$rc" -ne 1 ]; then
        echo "error: failed to diff untracked file: ${untracked}" >&2
        exit 1
    fi
done < <(git ls-files --others --exclude-standard -z)

ALLOWED_TOOLS="Read,Grep,Glob,Bash(python3:*),Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(ls:*),Bash(cat:*)"

REVIEW_PROMPT="Review the current branch (${CURRENT_BRANCH}) against ${BASE_REF}.
The complete diff (tracked and untracked files) is saved at: ${DIFF_FILE}

Read ${DIFF_FILE} and inspect repository files as needed.

Report numbered findings. For each finding provide:
- Severity: blocker, major, minor, or nit
- Location: file:line
- Problem: what is wrong and why it matters
- Fix: concrete recommended change

If there are no issues, state clearly that no findings were identified.

Rules:
- Prove behavioral findings or reproductions only in isolated copies under /tmp.
- Do not edit any repository files or create files inside the repository.
- Do not change git state (no staging, commits, checkouts, or branch changes)."

claude_exit=0
claude --model opus -p "$REVIEW_PROMPT" --allowedTools "$ALLOWED_TOOLS" < /dev/null > "$OUTPUT_FILE" 2>&1 || claude_exit=$?

if [ -s "$OUTPUT_FILE" ] && [ -n "$(tail -c 1 "$OUTPUT_FILE")" ]; then
    printf '\n' >> "$OUTPUT_FILE"
fi
printf 'CLAUDE_EXIT=%s\n' "$claude_exit" >> "$OUTPUT_FILE"

exit "$claude_exit"
