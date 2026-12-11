#!/bin/sh
# Publishes the newest audit checkpoint (<seq>:<hash>) to a git repository you created.
#
#   ACRM_AGENT=<agent> sh scripts/anchor-publish.sh <dir>
#
# <dir> is a clone of your anchors repository, with a remote called origin.
# Inputs: ACRM_AGENT (required, passed to acrm as --as), ACRM_BIN (the launcher,
# default bin/acrm in this program), ACRM_HOME (default ~/.agent-crm).
# It prints one line and exits 0 (OK), 1 (ALARM), 2 (ERROR) or 3 (RETRY).
# It only ever talks to origin, with fetch and a push that never forces.
set -eu

# The preamble below (output helpers, exit trap, ACRM_* handling) is the same in
# anchor-verify.sh on purpose: each script must run on its own.
printed=''
say() { printed=1; printf '%s\n' "$1"; }
alarm() { say "ALARM: $1"; exit 1; }
fail() { say "ERROR: $1"; exit 2; }
retry() { say "RETRY: $1"; exit 3; }

scratch=''
statetmp=''
code=''
cleanup() {
  # Every run prints exactly one line. A command that failed where we did not expect it ends here.
  if [ -z "$printed" ]; then
    printf '%s\n' 'ERROR: the script stopped before it finished'
    code=2
  fi
  if [ -n "$statetmp" ]; then rm -f "$statetmp"; fi
  if [ -n "$scratch" ]; then rm -rf "$scratch"; fi
  if [ -n "$code" ]; then exit "$code"; fi
}
trap cleanup EXIT
trap 'exit 2' HUP INT TERM

GIT_TERMINAL_PROMPT=0
export GIT_TERMINAL_PROMPT

[ "$#" -eq 1 ] || fail 'usage: ACRM_AGENT=<agent> anchor-publish.sh <dir of the anchors clone>'
dir=$1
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

if [ -n "${ACRM_HOME:-}" ]; then
  home=$ACRM_HOME
else
  home=${HOME:-}/.agent-crm
fi
state=$home/anchor-publish.state

[ -d "$dir" ] || fail 'the argument is not a directory'
cd -- "$dir" || fail 'cannot enter the directory'
top=$(git rev-parse --show-toplevel 2>/dev/null) || fail 'the directory is not a git checkout'
here=$(pwd -P)
[ "$top" = "$here" ] || fail 'the directory is not the top of a git checkout'
git remote get-url origin >/dev/null 2>&1 || fail 'the clone has no remote called origin'
branch=$(git symbolic-ref --short -q HEAD 2>/dev/null) || fail 'the clone has no branch checked out (detached HEAD)'
porcelain=$(git status --porcelain 2>/dev/null) || fail 'git status failed in the clone'
[ -z "$porcelain" ] || fail 'the clone has uncommitted changes; commit or discard them first'

# 1. Fetch.
git fetch -q --prune origin >/dev/null 2>&1 || retry 'could not fetch from origin; run again later'
remote_ref=refs/remotes/origin/$branch
remote_tip=$(git rev-parse -q --verify "$remote_ref^{commit}" 2>/dev/null || true)

# 2. What acrm says now.
head_out=$("$acrm" audit head --fields db_id,seq,hash --as "$agent" 2>/dev/null) || fail "acrm audit head failed for ACRM_AGENT=$agent; check the name and ACRM_BIN"
db_id=$(printf '%s\n' "$head_out" | sed -n 's/.*"db_id":"\([0-9a-f]\{16\}\)".*/\1/p')
seq=$(printf '%s\n' "$head_out" | sed -n 's/.*"seq":\([0-9][0-9]*\)[,}].*/\1/p')
hash=$(printf '%s\n' "$head_out" | sed -n 's/.*"hash":"\([0-9a-f]\{64\}\)".*/\1/p')
if [ -z "$db_id" ] || [ -z "$seq" ] || [ -z "$hash" ]; then
  fail "acrm audit head gave no db_id, seq and hash for ACRM_AGENT=$agent; check the name"
fi
file=anchors/$db_id.log

# The state file: exactly two lines, id=<16 hex> and tip=<commit>.
state_id=''
state_tip=''
restarted=''
if [ -f "$state" ]; then
  s_lines=$(sed -n '$=' "$state" 2>/dev/null || true)
  s1=$(sed -n '1p' "$state" 2>/dev/null || true)
  s2=$(sed -n '2p' "$state" 2>/dev/null || true)
  if [ "$s_lines" = 2 ] \
    && printf '%s\n' "$s1" | grep -Eq '^id=[0-9a-f]{16}$' \
    && printf '%s\n' "$s2" | grep -Eq '^tip=([0-9a-f]{40}|[0-9a-f]{64})$'; then
    state_id=${s1#id=}
    state_tip=${s2#tip=}
  else
    restarted=' (the state file was not valid and is started again)'
  fi
fi

# 3. Judge what the remote did since the tip we saw last time.
scratch=$(mktemp -d "${TMPDIR:-/tmp}/anchor-publish.XXXXXX") || fail 'cannot make a temporary directory'

# scan <range>: every commit in the range may only add lines at the end of anchors/<16 hex>.log.
# Prints nothing. Leaves the reason in $bad, which is empty when the range is fine.
bad=''
scan() {
  bad=''
  if [ -n "$(git rev-list --merges "$1" 2>/dev/null)" ]; then bad='a merge commit'; return 0; fi
  git rev-list --reverse "$1" >"$scratch/commits" 2>/dev/null || { bad='the history could not be read'; return 0; }
  tab=$(printf '\t')
  while IFS= read -r commit; do
    git diff-tree -r --raw --no-renames --no-abbrev --no-commit-id --root "$commit" >"$scratch/changes" 2>/dev/null || { bad='a commit could not be read'; return 0; }
    while IFS= read -r change; do
      # Split at the tab by hand: `read` would trim spaces at either end of the path, and git does not quote spaces.
      meta=${change%%"$tab"*}
      path=${change#*"$tab"}
      IFS=' ' read -r mode_old mode_new sha_old sha_new status <<EOF
$meta
EOF
      if ! printf '%s\n' "$path" | grep -Eq '^anchors/[0-9a-f]{16}\.log$'; then bad='a commit touches a file that is not an anchors file'; return 0; fi
      mode_old=${mode_old#:}
      if [ "$mode_new" != 100644 ]; then bad='a commit makes an anchors file something other than a plain file'; return 0; fi
      case "$status" in
        A) : >"$scratch/old"; n_old=0; lines_old=0 ;;
        M)
          if [ "$mode_old" != 100644 ]; then bad='a commit changes the kind of an anchors file'; return 0; fi
          git cat-file blob "$sha_old" >"$scratch/old" 2>/dev/null || { bad='a file could not be read'; return 0; }
          n_old=$(( $(wc -c <"$scratch/old") ))
          lines_old=$(( $(wc -l <"$scratch/old") ))
          if [ "$n_old" -gt 0 ] && [ "$lines_old" != "$(sed -n '$=' "$scratch/old")" ]; then bad='a commit appends to a line that had no end'; return 0; fi
          ;;
        *) bad='a commit deletes, renames or changes an anchors file'; return 0 ;;
      esac
      git cat-file blob "$sha_new" >"$scratch/new" 2>/dev/null || { bad='a file could not be read'; return 0; }
      if [ "$n_old" -gt 0 ]; then
        # head -c is not POSIX but macOS, GNU and busybox have it; Apple's cmp -n misreads files of different length.
        head -c "$n_old" "$scratch/new" >"$scratch/prefix" 2>/dev/null || { bad='a file could not be read'; return 0; }
        cmp -s "$scratch/old" "$scratch/prefix" || { bad='a commit changes a line that was already there'; return 0; }
      fi
      n_new=$(( $(wc -c <"$scratch/new") ))
      if [ "$n_new" -le "$n_old" ]; then bad='a commit does not only add lines'; return 0; fi
      if [ "$(( $(wc -l <"$scratch/new") ))" != "$(sed -n '$=' "$scratch/new")" ]; then bad='a commit leaves the last line without an end'; return 0; fi
      sed -n "$((lines_old + 1)),\$p" "$scratch/new" >"$scratch/added"
      if grep -Evq '^(0|[1-9][0-9]*):[0-9a-f]{64}$' "$scratch/added"; then bad='a commit adds a line that is not a checkpoint'; return 0; fi
    done <"$scratch/changes"
  done <"$scratch/commits"
  return 0
}

if [ -n "$state_id" ]; then
  [ "$state_id" = "$db_id" ] || alarm 'this home is another database than the one published before'
  git cat-file -e "$state_tip^{commit}" >/dev/null 2>&1 || alarm "the last published commit is not in this clone: either the history was replaced, or this is another repository; for another repository remove anchor-publish.state in the acrm home and run again"
  [ -n "$remote_tip" ] || alarm "origin/$branch is gone or empty, but commits were published before"
  git merge-base --is-ancestor "$state_tip" "$remote_tip" >/dev/null 2>&1 || alarm "the commit seen last time is no longer in origin/$branch (history was rewritten)"
  scan "$state_tip..$remote_tip"
  [ -z "$bad" ] || alarm "since the last publish: $bad"
fi

# 4. Bring the branch to origin, fast-forward only.
local_tip=$(git rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null || true)
if [ -n "$remote_tip" ] && [ "$local_tip" != "$remote_tip" ]; then
  if [ -z "$local_tip" ] || git merge-base --is-ancestor "$local_tip" "$remote_tip" >/dev/null 2>&1; then
    git merge -q --ff-only "$remote_ref" >/dev/null 2>&1 || fail "could not fast-forward $branch to origin/$branch"
  elif git merge-base --is-ancestor "$remote_tip" "$local_tip" >/dev/null 2>&1; then
    scan "$remote_tip..$local_tip"
    [ -z "$bad" ] || alarm "in a commit not yet pushed: $bad"
    git push -q origin "HEAD:refs/heads/$branch" >/dev/null 2>&1 || retry 'could not push the commits waiting in the clone; run again later'
  else
    fail "the clone and origin/$branch have each moved on; nothing was changed"
  fi
elif [ -z "$remote_tip" ] && [ -n "$local_tip" ]; then
  scan "$local_tip"
  [ -z "$bad" ] || alarm "in a commit not yet pushed: $bad"
  git push -q origin "HEAD:refs/heads/$branch" >/dev/null 2>&1 || retry 'could not push the commits waiting in the clone; run again later'
fi

if [ -e anchors ] || [ -L anchors ]; then
  [ -d anchors ] && [ ! -L anchors ] || fail 'anchors in the clone is not a folder; this is not an anchors repository'
fi

# 5. Verify the database, and the published file when there is one.
vfile=$here/$file
if [ -e "$vfile" ] || [ -L "$vfile" ]; then
  [ -f "$vfile" ] && [ ! -L "$vfile" ] || alarm 'the anchors file for this database is not a plain file'
  verify_out=$("$acrm" audit verify --check-file "$vfile" --as "$agent" 2>/dev/null || true)
  rerun="\"$acrm\" audit verify --check-file \"$vfile\" --as $agent"
else
  verify_out=$("$acrm" audit verify --as "$agent" 2>/dev/null || true)
  rerun="\"$acrm\" audit verify --as $agent"
fi
case "$verify_out" in
  '{"ok":true,"data":{"ok":true,'*) ;;
  '{"ok":true,"data":{"ok":false,'*) alarm "audit verify did not pass; run $rerun for the details" ;;
  *) fail "audit verify gave no usable answer; run $rerun to see why" ;;
esac

write_state() {
  tip=$(git rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null) || fail 'the clone has no commit to record'
  statetmp=$(umask 077 && mktemp "$home/.anchor-publish.state.XXXXXX") || fail "cannot write the state file in $home"
  (umask 077 && printf 'id=%s\ntip=%s\n' "$db_id" "$tip" >"$statetmp") || fail "cannot write the state file in $home"
  mv -f "$statetmp" "$state" || fail "cannot write the state file in $home"
  statetmp=''
}

# A state that is missing while the remote already holds this database's file also counts as started again.
if [ -z "$state_id" ] && [ -z "$restarted" ] && [ -n "$remote_tip" ] && git cat-file -e "$remote_tip:$file" >/dev/null 2>&1; then
  restarted=' (the state file was lost and is started again)'
fi

# 6. Is the newest line already published?
if [ -f "$file" ]; then
  last=$(sed -n '$p' "$file")
  if [ "$last" = "$seq:$hash" ]; then
    write_state
    say "OK: nothing new$restarted"
    exit 0
  fi
fi

# 7. Append, commit only that file, push.
if [ -f "$file" ]; then existed=1; else existed=''; fi
mkdir -p anchors 2>/dev/null || fail 'cannot make the anchors folder in the clone'
{ printf '%s:%s\n' "$seq" "$hash" >>"$file"; } 2>/dev/null || fail 'cannot write the anchors file in the clone'
undo() {
  if [ -n "$existed" ]; then
    git checkout -q HEAD -- "$file" >/dev/null 2>&1 || true
  else
    git rm -q -f --cached -- "$file" >/dev/null 2>&1 || true
    rm -f "$file"
    rmdir anchors >/dev/null 2>&1 || true
  fi
}
if ! git add -- "$file" >/dev/null 2>&1 || ! git commit -q -m "anchor $db_id seq $seq" -- "$file" >/dev/null 2>&1; then
  undo
  fail 'git could not commit in that clone; check its identity (user.name, user.email), its hooks and its signing'
fi
git push -q origin "HEAD:refs/heads/$branch" >/dev/null 2>&1 || retry 'the line is committed in the clone but could not be pushed; run again later'

# 8. Remember where we are.
write_state
say "OK: published seq $seq$restarted"
