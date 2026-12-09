#!/usr/bin/env bash
# design-build-host-lock.sh <command> [<argument>...]
#
# Runs <command> (the design suite's production build) under ONE lock for the
# whole self-hosted machine, so that two design builds on one machine do not
# compile at the same time. It returns the exit code of <command>.
#
# WHY. The Turbopack production build of the design suite needs about 24.5 GB
# of memory cold (the measurement is in design-visual-verify.yml, on the
# restore step). Several self-hosted runners share one machine, and on that
# machine the hosted runners' swap step does not run. Since 2026-10-26, 12 of
# 32 design builds there were killed in the compile with exit 137. All 12 had
# at least one other design build running at the same time (12 of 22 such
# builds died); none of the 10 builds that ran alone died. A build that waits
# here holds its runner, but no build memory.
#
# WHERE THE LOCK IS. The file cinatra-design-build.lock in the first directory
# of DESIGN_BUILD_LOCK_DIRS (default "/run/lock:/tmp") that holds the file or
# lets this job make it. /run/lock comes first because a service's private
# /tmp (systemd PrivateTmp) does not hide it. The lock works only when every
# runner of the machine opens the SAME file. The repository does not record
# how the runners are installed, so this script prints the device and inode of
# the file it opened, read through the open descriptor, before it waits: two
# jobs that print the same pair on one machine lock one file. The file is
# opened for reading only and never made again once it exists, so a runner
# account that did not make the file can still lock it.
#
# NO SYMBOLIC LINK IS USED. A candidate that is a symbolic link is skipped
# before it is opened. Bash cannot open a file without following a link, so
# the script compares the open file (through its descriptor) with the path
# itself (not followed), twice: after the open, and again after the lock is
# taken. A check passes only when both identities are read, they are equal,
# and the open file is a regular file. When the first check fails, the script
# closes the file and goes on to the next directory. When the second check
# fails (for example because the path was replaced, or made a link, between
# the first check and the lock), the script releases the lock, closes the file
# and builds without the lock: a job that opens the path from then on locks
# the new file, and a file in another directory would not be the file that
# job locks either. Two windows stay open. A link put in place in the instant
# between the link check and the open is opened before it is refused (a named
# pipe there would make the open wait). A path that is replaced after the
# second check is not seen: a job that opens the path after that locks the new
# file, and its build can run at the same time.
#
# WHO HOLDS THE LOCK. The lock belongs to the open file, which this script and
# <command> share: <command> inherits the descriptor. The lock is therefore
# held while either of them runs, so when this script alone is killed,
# <command> keeps the lock until it ends. When <command> ends, this script
# releases the lock (flock -u), so a process that <command> leaves running
# does not keep it. When this script is killed and <command> then leaves a
# process running, that process keeps the lock until it ends; the next job
# waits at most its wait and then ends without a build. The kernel drops
# the lock when every process that holds the descriptor has ended, also when
# they are killed. A holder that died therefore never leaves a stale lock
# behind: the lock records no pid or time, and needs none.
#
# WAIT. At most DESIGN_BUILD_LOCK_WAIT_SECONDS (default 2700, 45 minutes); the
# workflows keep it at most half of the job's timeout. The wait counts against
# that timeout. With the measured worst setup (20 minutes) and a build of up
# to 17 minutes, a design-visual-verify.yml job that waits the full 45 minutes
# ends its build at minute 82 of 90. The cache step, the server start, a
# readiness wait of up to 240 polls 2 s apart and a suite of up to 60 minutes
# come after the build, so such a job can reach its 90-minute limit. In
# design-baselines-refresh.yml (a wait of 20 minutes, a 70-minute job), a job
# that waits the full 20 minutes ends its build at minute 57. That leaves 13
# minutes for the server start, the same readiness wait and a suite of up to
# 30 minutes, so that job can reach its 70-minute limit too.
#
# WAIT RUNS OUT: NO BUILD. When the wait ends without the lock, another design
# build on this machine still holds it, so a build now would overlap with that
# build, the case that was killed with exit 137. (cinatra#5270: two jobs that
# built without the lock after the full 45 minutes were killed with exit 137
# about five minutes later.) The script then does not run <command> and exits
# 75 after a line that starts with "design build host lock: NOT BUILT"; the
# job fails at this step and is run again. After that line it names who holds
# the lock, so a person sees at once which process to look at (a build of a
# job GitHub had long given up on held the lock for 3.5 hours, and nothing in
# the log said whose it was). It reads the holder with what the machine has, in
# this order: lslocks (the lock file's path or inode), else fuser or lsof on the
# lock file (these list every process that has the file open, so a waiting job
# can be among them), else it says that no tool was available. For up to three
# pids it prints the pid, the command name (/proc/<pid>/comm), how long the
# process has run and its working directory when readable: never a command
# line or environment, which can hold secrets. It only reads: it never ends,
# signals or touches the holder, never waits more than 5 s per tool, and any
# failure of these reads is swallowed, so the line and the exit code 75 stay.
#
# FAIL OPEN. When the wait is not a whole number of seconds, when flock is not
# on the runner, when no lock file can be opened (or none is shown to be the
# file that its path names), or when the path is not shown to name the locked
# file after the lock is taken, the build runs without the lock, as it did
# before this script, after a line that starts with "design build host lock:
# NOT TAKEN". In none of these cases is another build known to hold the lock.
#
# HOSTED RUNNERS. DESIGN_BUILD_LOCK_RUNNER_ENVIRONMENT carries the step's
# ${{ runner.environment }}, the same value the workflows' host steps read. Any
# value other than "self-hosted" runs <command> at once, without a lock: a
# GitHub-hosted runner is one machine for one job, and the swap step serves it.
set -uo pipefail

LOCK_NAME=cinatra-design-build.lock
DEFAULT_WAIT_SECONDS=2700
# The exit code when the wait runs out and nothing was built (EX_TEMPFAIL).
WAIT_RAN_OUT_EXIT=75

note() { printf 'design build host lock: %s\n' "$*"; }

if [ "$#" -eq 0 ]; then
  echo "usage: design-build-host-lock.sh <command> [<argument>...]" >&2
  exit 2
fi

runner_environment="${DESIGN_BUILD_LOCK_RUNNER_ENVIRONMENT:-}"
if [ "$runner_environment" != "self-hosted" ]; then
  note "not used: the runner environment is ${runner_environment:-unset}, not self-hosted; building"
  exec "$@"
fi

wait_seconds="${DESIGN_BUILD_LOCK_WAIT_SECONDS:-$DEFAULT_WAIT_SECONDS}"
case "$wait_seconds" in
  '' | *[!0-9]*)
    note "NOT TAKEN: the wait '${wait_seconds}' is not a whole number of seconds; building without the lock"
    exec "$@"
    ;;
esac

if ! command -v flock >/dev/null 2>&1; then
  note "NOT TAKEN: flock is not on this runner; building without the lock"
  exec "$@"
fi

# Reads the device and inode of the open lock file (descriptor 9, through
# /proc) into "opened", and of <path> itself (a link is not followed) into
# "named". True only when both are read, they are equal, and the open file is
# a regular file: then <path> names the file that this script holds open.
same_file() {
  opened="$(stat -L -c 'device %d inode %i' /proc/self/fd/9 2>/dev/null)" || opened=""
  named="$(stat -c 'device %d inode %i' -- "$1" 2>/dev/null)" || named=""
  [ -n "$opened" ] && [ "$opened" = "$named" ] && [ -f /proc/self/fd/9 ]
}

# The first directory that holds the lock file or lets this job make it. A
# symbolic link is never used, and an existing file is never made again.
lock_file=""
identity=""
dirs="${DESIGN_BUILD_LOCK_DIRS:-/run/lock:/tmp}"
IFS=: read -r -a lock_dirs <<<"$dirs"
for dir in "${lock_dirs[@]}"; do
  if [ -z "$dir" ] || [ ! -d "$dir" ]; then continue; fi
  candidate="${dir%/}/${LOCK_NAME}"
  [ -L "$candidate" ] && continue
  if [ ! -e "$candidate" ]; then
    (umask 0022 && : >>"$candidate") 2>/dev/null || true
  fi
  if [ ! -f "$candidate" ] || [ -L "$candidate" ]; then continue; fi
  if ! { exec 9<"$candidate"; } 2>/dev/null; then continue; fi
  # The first check: the open file must be the regular file that the path
  # itself (not followed) names now; otherwise it is not used.
  if same_file "$candidate"; then
    lock_file="$candidate"
    identity="$opened"
    break
  fi
  exec 9<&-
  note "not using ${candidate}: the file that was opened is not shown to be the regular file this path names"
done

if [ -z "$lock_file" ]; then
  note "NOT TAKEN: no lock file can be opened or made in ${dirs}; building without the lock"
  "$@"
  exit $?
fi

note "lock file ${lock_file} (${identity}), runner ${RUNNER_NAME:-unnamed}"

# Prints one line for the process <pid>: its command name, how long it has
# run and its working directory, each only when it can be read. Never a command
# line or environment. A failed read leaves that part out.
describe_holder() {
  local pid="$1" comm="" cwd="" etime="" stat_line rest start up hz fields run=""
  { IFS= read -r comm <"/proc/${pid}/comm"; } 2>/dev/null || comm=""
  comm="${comm//[^[:print:]]/}"
  cwd="$(readlink "/proc/${pid}/cwd" 2>/dev/null)" || cwd=""
  cwd="${cwd//[^[:print:]]/}"
  etime="$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ')" || etime=""
  case "$etime" in '' | *[!0-9]*) etime="" ;; esac
  if [ -z "$etime" ] && { IFS= read -r stat_line <"/proc/${pid}/stat"; } 2>/dev/null; then
    rest="${stat_line##*) }"
    read -r -a fields <<<"$rest"
    start="${fields[19]:-}"
    { IFS=' ' read -r up _ <"/proc/uptime"; } 2>/dev/null || up=""
    hz="$(getconf CLK_TCK 2>/dev/null)" || hz=100
    up="${up%%.*}"
    case "$start" in '' | *[!0-9]*) start="" ;; esac
    case "$up" in '' | *[!0-9]*) up="" ;; esac
    case "$hz" in '' | *[!0-9]* | 0) hz="" ;; esac
    if [ -n "$start" ] && [ -n "$up" ] && [ -n "$hz" ]; then etime=$((up - start / hz)); fi
  fi
  case "$etime" in
    '' | *[!0-9]*) ;;
    *) run="$((etime / 3600)) h $((etime % 3600 / 60)) min (${etime} s)" ;;
  esac
  printf 'pid %s, command %s, running %s, working directory %s' \
    "$pid" "${comm:-not readable}" "${run:-not readable}" "${cwd:0:200}"
}

# After the wait ran out: names the holder of $lock_file in at most four lines.
# It runs in a subshell (the caller discards its errors and its result), so no
# failure here changes the outcome.
report_lock_holder() {
  set +u
  local tmo=() tool="" tools_found="" pid inode_col path_col inode count=0 seen=" " more=0
  command -v timeout >/dev/null 2>&1 && tmo=(timeout 5)
  inode="$(stat -c %i -- "$lock_file" 2>/dev/null)" || inode=""
  if command -v lslocks >/dev/null 2>&1; then
    tools_found=1
    while read -r pid inode_col path_col; do
      case "$pid" in '' | *[!0-9]*) continue ;; esac
      # Match the lock file by its path, or by its inode when the path is not shown.
      if [ "$path_col" = "$lock_file" ] ||
        { [ -n "$inode" ] && [ "$inode_col" = "$inode" ] && { [ -z "$path_col" ] || [ "${path_col##*/}" = "$LOCK_NAME" ]; }; }; then
        case "$seen" in *" $pid "*) continue ;; esac
        seen="$seen$pid "
        tool=lslocks
      fi
    done < <("${tmo[@]}" lslocks -n -r -u -o PID,INODE,PATH 2>/dev/null)
  fi
  if [ -z "$tool" ] && command -v fuser >/dev/null 2>&1; then
    tools_found=1
    for pid in $("${tmo[@]}" fuser -- "$lock_file" 2>/dev/null); do
      case "$pid" in '' | *[!0-9]*) continue ;; esac
      case "$seen" in *" $pid "*) continue ;; esac
      seen="$seen$pid "
      tool=fuser
    done
  fi
  if [ -z "$tool" ] && command -v lsof >/dev/null 2>&1; then
    tools_found=1
    for pid in $("${tmo[@]}" lsof -t -- "$lock_file" 2>/dev/null); do
      case "$pid" in '' | *[!0-9]*) continue ;; esac
      case "$seen" in *" $pid "*) continue ;; esac
      seen="$seen$pid "
      tool=lsof
    done
  fi
  if [ -z "$tools_found" ]; then
    note "holder could not be read: none of lslocks, fuser or lsof is on this runner"
    return 0
  fi
  if [ -z "$tool" ]; then
    note "holder could not be read: lslocks, fuser and lsof showed no process for ${lock_file} (it may belong to another account)"
    return 0
  fi
  for pid in $seen; do
    if [ "$count" -ge 3 ]; then more=$((more + 1)); continue; fi
    count=$((count + 1))
    note "holder (read with ${tool}): $(describe_holder "$pid")"
  done
  if [ "$more" -gt 0 ]; then note "holder: ${more} more not listed"; fi
  return 0
}

started=$SECONDS
if ! flock -n 9 2>/dev/null; then
  note "held by another design build on this machine; waiting up to ${wait_seconds} s"
  if ! flock -w "$wait_seconds" 9 2>/dev/null; then
    exec 9<&-
    note "NOT BUILT: the lock was not free after $((SECONDS - started)) s (DESIGN_BUILD_LOCK_WAIT_SECONDS=${wait_seconds}); another design build on this machine holds it, so this job did not build; run the job again"
    # Only reads; whatever fails here, the outcome stays NOT BUILT and exit 75.
    (report_lock_holder) 2>/dev/null || true
    exit "$WAIT_RAN_OUT_EXIT"
  fi
fi
# The second check, with the lock taken: the path must still name the locked
# file. A job that opens the path after it was replaced opens the new file, so
# a lock on the old file would not keep that job's build back.
if ! same_file "$lock_file"; then
  flock -u 9
  exec 9<&-
  note "not using ${lock_file}: after the lock was taken, the file that was locked is not shown to be the regular file this path names"
  note "NOT TAKEN: the lock was released again; building without the lock"
  "$@"
  exit $?
fi
note "TAKEN after $((SECONDS - started)) s; building"

# The build inherits the locked descriptor, so the lock stays taken while the
# build runs, also when this script alone is killed. After the build, flock -u
# releases the lock for every holder of the descriptor, so nothing the build
# leaves running keeps it.
"$@"
rc=$?
flock -u 9
exec 9<&-
note "released after the build (exit ${rc})"
exit "$rc"
