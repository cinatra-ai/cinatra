#!/usr/bin/env bash
# hosted-build-memory-cap.sh run <command> [<argument>...]
# hosted-build-memory-cap.sh buildx-opts
#
# Keeps the production app build from taking the memory that the GitHub-hosted
# runner itself needs.
#
# WHY. On the hosted runner (about 15.6 GiB of RAM) the Turbopack compile of
# `next build` holds the machine at its memory size: a green /agents smoke
# build sampled every 5 s had one build process at 14.6 GB of resident memory
# and under 500 MB available for about four minutes. The worker cap
# (CINATRA_BUILD_CPUS=1) does not touch that phase: it bounds only the
# page-data workers, which run after the compile. Turbopack's memory is native,
# so neither NODE_OPTIONS nor experimental.turbopackMemoryLimit bounds it
# (docs/internals/workflows/constrained-host-builds.md). When the build needs
# a little more, the kernel takes the memory from every process on the
# machine, including the runner's own processes, and swaps. The runner then
# stops answering: the step's timeout never fires, the job is cancelled about
# 10 minutes after its job limit, and the job log is never uploaded.
#
# WHAT. `run` starts <command> in a cgroup of its own whose memory.max is the
# machine's RAM minus a reserve (default 2048 MiB). When the build reaches that
# size, the kernel reclaims and swaps the build's own pages only; the memory of
# the runner and the service containers stays where it is. The build can get
# slow, but the runner keeps answering, so the step's own timeout ends it with
# a log, and an out-of-memory kill inside the cgroup is a red step with a
# clear message. Swap stays as the job set it up (unlimited for the build)
# unless CINATRA_BUILD_SWAP_MAX_MIB is set. A cancel or a step timeout (SIGINT,
# SIGTERM or SIGHUP to the wrapper) still moves the wrapper back and removes
# the cgroup.
#
# `buildx-opts` is the same cap for a docker image build: the `next build` of
# the root Dockerfile runs inside the buildkit container, so the cap goes on
# that container. It writes the step output `driver_opts` for
# docker/setup-buildx-action's `driver-opts`: memory=<cap>m and memory-swap=-1
# (swap as the job set it up; without it Docker would allow only as much swap
# as the memory cap), or memory-swap=<cap + CINATRA_BUILD_SWAP_MAX_MIB>m when
# that is set.
#
# WHERE. Only on a GitHub-hosted runner (RUNNER_ENVIRONMENT=github-hosted). On
# any other runner `run` runs <command> unchanged and `buildx-opts` writes an
# empty value, so a self-hosted machine keeps its own memory rules.
# CINATRA_BUILD_MEMORY_CAP=0 turns the cap off everywhere.
#
# IF THE CAP CANNOT BE SET on a GitHub-hosted runner (no cgroup v2 memory
# controller, a machine under 4096 MiB plus the reserve, a bad setting, a
# write refused, a cgroup value that does not read back as written, the
# wrapper not listed in its cgroup, or for `buildx-opts` a GITHUB_OUTPUT that
# is unset, not an existing regular file or not writable), it FAILS CLOSED:
# one ::error:: line naming the reason, the build does not run (`buildx-opts`
# fails its step, so setup-buildx never starts), and the exit code is 125. An uncapped build is the
# build that loses the runner. CINATRA_BUILD_MEMORY_CAP=0 is the explicit way
# to build uncapped. Otherwise `run` returns the exit code of <command>.
#
# STALL WATCHDOG (cinatra#6011). On a capped hosted `run` with a stall limit,
# a build that runs longer than the limit (wall time) is stopped: the script
# prints diagnostics (memory, swap, pressure, the cgroup's counters, the
# largest processes), stops the whole build (SIGTERM to its process group,
# SIGKILL after a grace, and cgroup.kill), and runs <command> ONE more time in
# a fresh cgroup. A second stall fails the step with exit code 124.
# A stall is decided on evidence only: the watchdog sent its signal and the
# build's leader died of that signal. A command that ends on its own is never
# run again, whatever its exit code, also when it ends just as the limit is
# reached; a stall in an attempt where the cap killed a process for memory is
# not run again either, and neither is a build that is still running (or
# cannot be read) when the drain time is over.
# With the watchdog the build runs in a process group of its own, under a
# small leader shell, and the wrapper moves back to the root cgroup, so the
# build's cgroup holds the build only; a cancel stops the build through the
# wrapper's trap. If the move back is refused or does not show, the wrapper is
# still inside the build's cgroup: that attempt then stops a stall by the
# process-group kill only, never by cgroup.kill, which would stop the
# watchdog itself.
# Every wait of the watchdog (the stall limit, the diagnostics, the grace
# before SIGKILL, the drain) ends at a wall-clock deadline, and every probe
# runs under `timeout` for at most PROBE_SECONDS and never past the deadline
# of its wait. Without a `timeout` program the build runs without the
# watchdog, as before.
# The stall limit, in seconds: CINATRA_BUILD_STALL_SECONDS (0 turns it off; a
# value that is not a whole number refuses the build like any bad setting).
# Unset, it is STALL_DEFAULT_SECONDS for the build-image.yml job
# presence-degraded-build (read from GITHUB_WORKFLOW_REF and GITHUB_JOB, which
# Actions sets on every step), and off for every other caller: their builds
# run exactly as before. Why 840 s: the slowest of 135 passes of that step
# took 13.1 minutes. One stalled attempt ends at most STALL + DIAG + GRACE +
# DRAIN + 3 x PROBE + 7 s after it started (its seven waits: the limit, the
# diagnostics, the grace, the kill of what left the group, the drain, the
# collection of the leader, the read after the stop; each may end up to 1 s
# after its deadline, the clock counts whole seconds), so two take at
# most 1832 s (30.5 minutes), inside the job's 34-minute limit. A machine that
# is frozen runs no watchdog either.
#
# Test seams (tests only): CINATRA_MEMCAP_MEMINFO (default /proc/meminfo),
# CINATRA_MEMCAP_CGROUP_ROOT (default /sys/fs/cgroup), CINATRA_MEMCAP_SUDO
# (default sudo; empty runs the writes directly), CINATRA_MEMCAP_TIMEOUT
# (default timeout), CINATRA_MEMCAP_POLL_SECONDS, CINATRA_MEMCAP_DIAG_SECONDS,
# CINATRA_MEMCAP_KILL_GRACE_SECONDS, CINATRA_MEMCAP_DRAIN_SECONDS,
# CINATRA_MEMCAP_PROBE_SECONDS (defaults below) and
# CINATRA_MEMCAP_STOP_DELAY_SECONDS (default 0: a pause between the last
# liveness check and the stop signal, to test that race).
set -uo pipefail

MEMINFO="${CINATRA_MEMCAP_MEMINFO:-/proc/meminfo}"
CGROOT="${CINATRA_MEMCAP_CGROUP_ROOT:-/sys/fs/cgroup}"
SUDO="${CINATRA_MEMCAP_SUDO-sudo}"
RESERVE_MIB="${CINATRA_BUILD_MEMORY_RESERVE_MIB:-2048}"
SWAP_MAX_MIB="${CINATRA_BUILD_SWAP_MAX_MIB:-}"
MIN_CAP_MIB=4096
REFUSED_RC=125
STALL_DEFAULT_SECONDS=840
STALL_DEFAULT_WORKFLOW="build-image.yml"
STALL_DEFAULT_JOB="presence-degraded-build"
STALL_RC=124
TIMEOUT_BIN="${CINATRA_MEMCAP_TIMEOUT:-timeout}"
POLL_SECONDS="${CINATRA_MEMCAP_POLL_SECONDS:-5}"
DIAG_SECONDS="${CINATRA_MEMCAP_DIAG_SECONDS:-20}"
KILL_GRACE_SECONDS="${CINATRA_MEMCAP_KILL_GRACE_SECONDS:-10}"
DRAIN_SECONDS="${CINATRA_MEMCAP_DRAIN_SECONDS:-30}"
PROBE_SECONDS="${CINATRA_MEMCAP_PROBE_SECONDS:-3}"
STOP_DELAY_SECONDS="${CINATRA_MEMCAP_STOP_DELAY_SECONDS:-0}"
STALL_LIMIT=0

as_root() {
  if [ -n "$SUDO" ]; then "$SUDO" "$@"; else "$@"; fi
}

# write_file <file> <value>: write as root; fail when the write is refused.
write_file() {
  printf '%s\n' "$2" | as_root tee "$1" >/dev/null 2>&1
}

# A whole number with no leading zero: bash arithmetic reads 0100 as octal
# (64) and aborts on 08, so neither may reach $((...)).
is_whole() {
  case "$1" in '' | *[!0-9]* | 0?*) return 1 ;; *) return 0 ;; esac
}

# refuse <reason>: the one-line fail-closed error of a hosted run.
refuse() {
  echo "::error title=build memory cap::cannot cap the build memory: ${1}; the build does not run (set CINATRA_BUILD_MEMORY_CAP=0 to build uncapped)"
  return "$REFUSED_RC"
}

# Prints the reason and returns 1 when the cap does not apply here.
cap_applies() {
  if [ "${CINATRA_BUILD_MEMORY_CAP:-}" = "0" ]; then
    echo "turned off (CINATRA_BUILD_MEMORY_CAP=0)"
    return 1
  fi
  if [ "${RUNNER_ENVIRONMENT:-}" != "github-hosted" ]; then
    echo "not a GitHub-hosted runner (RUNNER_ENVIRONMENT=${RUNNER_ENVIRONMENT:-unset})"
    return 1
  fi
  return 0
}

REASON=""
# Sets CAP_MIB and TOTAL_MIB, or sets REASON and returns 1. Runs in the
# wrapper's own shell (never in a $(...) subshell), so its values are the ones
# the wrapper uses.
compute_cap() {
  local total_kb
  total_kb="$(awk '/^MemTotal:/ { print $2; exit }' "$MEMINFO" 2>/dev/null || true)"
  if ! is_whole "$total_kb"; then
    REASON="cannot read MemTotal from $MEMINFO"
    return 1
  fi
  if ! is_whole "$RESERVE_MIB"; then
    REASON="CINATRA_BUILD_MEMORY_RESERVE_MIB=$RESERVE_MIB is not a whole number of MiB"
    return 1
  fi
  if [ -n "$SWAP_MAX_MIB" ] && ! is_whole "$SWAP_MAX_MIB"; then
    REASON="CINATRA_BUILD_SWAP_MAX_MIB=$SWAP_MAX_MIB is not a whole number of MiB"
    return 1
  fi
  TOTAL_MIB=$((total_kb / 1024))
  CAP_MIB=$((TOTAL_MIB - RESERVE_MIB))
  if [ "$CAP_MIB" -lt "$MIN_CAP_MIB" ]; then
    REASON="the machine has ${TOTAL_MIB} MiB; a cap of ${CAP_MIB} MiB after the ${RESERVE_MIB} MiB reserve is under ${MIN_CAP_MIB} MiB"
    return 1
  fi
  return 0
}

# Sets STALL_LIMIT (seconds; 0 = no watchdog), or sets REASON and returns 1.
# Runs in the wrapper's own shell, like compute_cap.
stall_limit() {
  local v="${CINATRA_BUILD_STALL_SECONDS:-}" n
  for n in POLL_SECONDS DIAG_SECONDS KILL_GRACE_SECONDS DRAIN_SECONDS PROBE_SECONDS STOP_DELAY_SECONDS; do
    if ! is_whole "${!n}"; then
      REASON="the stall watchdog's ${n}=${!n} is not a whole number of seconds"
      return 1
    fi
  done
  # 0 would make the poll a busy loop and `timeout 0` no limit at all.
  for n in POLL_SECONDS PROBE_SECONDS; do
    if [ "${!n}" -lt 1 ]; then
      REASON="the stall watchdog's ${n}=${!n} is not a whole number of seconds of at least 1"
      return 1
    fi
  done
  if [ -n "$v" ]; then
    if ! is_whole "$v"; then
      REASON="CINATRA_BUILD_STALL_SECONDS=$v is not a whole number of seconds"
      return 1
    fi
    STALL_LIMIT="$v"
    return 0
  fi
  STALL_LIMIT=0
  case "${GITHUB_WORKFLOW_REF:-}" in
    */.github/workflows/"$STALL_DEFAULT_WORKFLOW"@*)
      if [ "${GITHUB_JOB:-}" = "$STALL_DEFAULT_JOB" ]; then STALL_LIMIT="$STALL_DEFAULT_SECONDS"; fi
      ;;
  esac
  return 0
}

swap_text() {
  if [ -n "$SWAP_MAX_MIB" ]; then echo "${SWAP_MAX_MIB} MiB of swap"; else echo "swap as the job set it up"; fi
}

cmd_buildx_opts() {
  local out="${GITHUB_OUTPUT:-/dev/stdout}" reason opts=""
  if reason="$(cap_applies)"; then
    # Hosted: the options must reach the step output, or setup-buildx would
    # start an uncapped builder.
    if [ -z "${GITHUB_OUTPUT:-}" ]; then
      refuse "GITHUB_OUTPUT is not set, so the driver options cannot reach setup-buildx"
      return $?
    fi
    if [ ! -f "$out" ]; then
      refuse "GITHUB_OUTPUT ($out) is not an existing regular file"
      return $?
    fi
    if compute_cap; then
      opts="memory=${CAP_MIB}m"
      if [ -n "$SWAP_MAX_MIB" ]; then
        opts="${opts}
memory-swap=$((CAP_MIB + SWAP_MAX_MIB))m"
      else
        opts="${opts}
memory-swap=-1"
      fi
    else
      refuse "$REASON"
      return $?
    fi
    # One write, so its status is the status of the whole block.
    if ! printf '%s\n' "driver_opts<<CINATRA_MEMCAP_EOF" "$opts" "CINATRA_MEMCAP_EOF" 2>/dev/null >>"$out"; then
      refuse "cannot write the driver options to GITHUB_OUTPUT ($out)"
      return $?
    fi
    echo "::notice title=build memory cap::buildkit container capped at ${CAP_MIB} MiB of RAM (machine ${TOTAL_MIB} MiB, reserve ${RESERVE_MIB} MiB), $(swap_text)"
    return 0
  fi
  echo "build memory cap: not applied: ${reason}"
  {
    echo "driver_opts<<CINATRA_MEMCAP_EOF"
    echo "CINATRA_MEMCAP_EOF"
  } >>"$out"
  return 0
}

# Sets REASON and returns 1 when cgroup v2 with the memory controller is not
# usable under CGROOT.
cgroup_ready() {
  if [ ! -r "$CGROOT/cgroup.controllers" ]; then
    REASON="no cgroup v2 hierarchy at $CGROOT"
    return 1
  fi
  if ! grep -qw memory "$CGROOT/cgroup.controllers"; then
    REASON="the cgroup v2 memory controller is not available at $CGROOT"
    return 1
  fi
  if ! grep -qw memory "$CGROOT/cgroup.subtree_control" 2>/dev/null; then
    if ! write_file "$CGROOT/cgroup.subtree_control" "+memory" \
      || ! grep -qw memory "$CGROOT/cgroup.subtree_control" 2>/dev/null; then
      REASON="cannot enable the memory controller for child cgroups at $CGROOT"
      return 1
    fi
  fi
  return 0
}

# write_checked <file> <value>: write as root, then read the file back (no
# root needed) and fail unless it holds exactly <value>. A cgroup byte value
# that is a whole number of pages reads back unchanged.
write_checked() {
  write_file "$1" "$2" && [ "$(cat "$1" 2>/dev/null)" = "$2" ]
}

# in_cgroup <cgroup>: the wrapper ($$) is listed in the cgroup's cgroup.procs.
in_cgroup() {
  grep -qx "$$" "$1/cgroup.procs" 2>/dev/null
}

read_value() {
  local v
  v="$(cat "$1" 2>/dev/null || true)"
  if is_whole "$v"; then echo "$((v / 1024 / 1024)) MiB"; else echo "n/a"; fi
}

event_count() {
  local v
  v="$(awk -v k="$2" '$1 == k { print $2; exit }' "$1" 2>/dev/null || true)"
  if is_whole "$v"; then echo "$v"; else echo 0; fi
}

CG=""
# Moves the wrapper back to the root cgroup and removes its own (best effort;
# safe to call twice).
leave_cgroup() {
  [ -n "$CG" ] || return 0
  write_file "$CGROOT/cgroup.procs" "$$" || true
  as_root rmdir "$CG" 2>/dev/null || true
  CG=""
}

# A cancel or a step timeout: clean up, then end with the signal's exit code.
# Bash runs this after the foreground build has ended.
# shellcheck disable=SC2329  # invoked by the traps in cmd_run
on_signal() {
  trap - INT TERM HUP
  if [ -n "$CG" ]; then echo "build memory cap: stopped by a signal; removing the cgroup $CG"; fi
  # With the stall watchdog the build runs in a process group of its own, so
  # the signal does not reach it: stop it here. Empty without the watchdog.
  if [ -n "$BUILD_PID" ]; then
    stop_build
    build_gone || true
  fi
  leave_cgroup
  exit "$1"
}

# ---- the stall watchdog (cinatra#6011) ----

BUILD_PID=""
# 1 when the wrapper is out of the build's cgroup (read back), so cgroup.kill
# takes the build only.
WRAPPER_OUT=0

# The clock of every wait is $SECONDS (whole seconds since the script
# started); a deadline is a value of it. A wait ends at most 1 s after its
# deadline: a probe or a pause is cut to the seconds left, and the clock may
# tick up to 1 s late.

# probe <deadline> <command>...: runs one probe under `timeout`, for at most
# PROBE_SECONDS and never past <deadline>; returns 124 without running it
# when the deadline has passed.
probe() {
  local left=$(($1 - SECONDS))
  shift
  [ "$left" -gt 0 ] || return 124
  if [ "$left" -gt "$PROBE_SECONDS" ]; then left="$PROBE_SECONDS"; fi
  "$TIMEOUT_BIN" -s KILL "$left" "$@"
}

# pause <deadline> <seconds>: sleeps <seconds>, but not past <deadline>.
pause() {
  local left=$(($1 - SECONDS))
  [ "$left" -gt 0 ] || return 0
  if [ "$left" -gt "$2" ]; then left="$2"; fi
  sleep "$left"
}

# group_alive <deadline>: a process of the build's process group is still
# running (a zombie that its parent has not collected yet does not count).
# The watchdog never takes "unknown" for "gone": a process list that fails,
# times out or comes back empty counts as running, and so does a grep that
# fails. The list is read from a here-string, never piped into `grep -q`:
# under pipefail grep's early exit would SIGPIPE the writer (141) and a
# running build would read as gone (cinatra#3557,
# scripts/ci/__tests__/grep-q-pipefail-sigpipe.test.mjs).
group_alive() {
  local out
  out="$(probe "$1" ps -eo pgid=,stat= 2>/dev/null)" || return 0
  [ -n "$out" ] || return 0
  grep -qE "^ *${BUILD_PID} +[^Z]" <<<"$out"
  case $? in
    1) return 1 ;;
    *) return 0 ;;
  esac
}

# cgroup_populated <deadline>: the build's cgroup still lists a process other
# than the wrapper (cgroup.procs; the wrapper is listed there only when its
# move back was refused). A list that cannot be read in time counts as
# populated; no list (no cgroup) is empty.
cgroup_populated() {
  [ -e "$CG/cgroup.procs" ] || return 1
  probe "$1" grep -qvx "$$" "$CG/cgroup.procs" 2>/dev/null
  case $? in
    1) return 1 ;;
    *) return 0 ;;
  esac
}

# leader_done <deadline>: the build's leader has ended: collected already
# (no such process), or a zombie that `wait` collects at once. A state that
# cannot be read counts as running, so `wait` never blocks on a live leader.
leader_done() {
  local st
  kill -0 "$BUILD_PID" 2>/dev/null || return 0
  st="$(probe "$1" ps -o stat= -p "$BUILD_PID" 2>/dev/null)" || return 1
  case "$st" in
    *Z*) return 0 ;;
    *) return 1 ;;
  esac
}

# reap_leader: collects the leader within PROBE_SECONDS (it has ended, or is
# about to: its group was seen gone, or it was seen gone itself) and sets RC
# to its exit code; returns 1, with no `wait`, when it has not ended by then.
reap_leader() {
  local d=$((SECONDS + PROBE_SECONDS))
  while ! leader_done "$d"; do
    [ "$SECONDS" -lt "$d" ] || return 1
    pause "$d" 1
  done
  wait "$BUILD_PID" 2>/dev/null
  RC=$?
  return 0
}

# stall_diagnostics <attempt> <seconds>: what the machine looks like now,
# within DIAG_SECONDS. A probe that is missing, fails or would pass the
# deadline prints nothing.
stall_diagnostics() {
  local f d=$((SECONDS + DIAG_SECONDS))
  echo "build stall diagnostics (cinatra#6011): attempt $1 has run ${2} s, over the limit of ${STALL_LIMIT} s; cgroup $CG"
  echo "--- memory and swap"
  probe "$d" grep -E '^(MemTotal|MemFree|MemAvailable|SwapTotal|SwapFree|Dirty|Writeback):' "$MEMINFO" 2>/dev/null || true
  probe "$d" free -m 2>/dev/null || true
  probe "$d" swapon --show 2>/dev/null || true
  for f in /proc/pressure/memory /proc/pressure/io /proc/pressure/cpu; do
    if [ -r "$f" ]; then
      echo "--- $f"
      probe "$d" cat "$f" 2>/dev/null || true
    fi
  done
  for f in memory.current memory.peak memory.swap.current memory.swap.peak memory.events memory.pressure; do
    if [ -r "$CG/$f" ]; then
      echo "--- cgroup $f"
      probe "$d" cat "$CG/$f" 2>/dev/null || true
    fi
  done
  if [ -r "$CG/memory.stat" ]; then
    echo "--- cgroup memory.stat (part)"
    probe "$d" grep -E '^(anon|file|shmem|file_dirty|file_writeback|swapcached|pgmajfault|workingset_refault_anon|workingset_refault_file) ' "$CG/memory.stat" 2>/dev/null || true
  fi
  echo "--- load and swap traffic"
  probe "$d" cat /proc/loadavg 2>/dev/null || true
  probe "$d" grep -E '^(pswpin|pswpout|pgmajfault) ' /proc/vmstat 2>/dev/null || true
  probe "$d" vmstat 1 2 2>/dev/null || true
  echo "--- largest processes (STAT D = waiting for I/O)"
  probe "$d" ps -eo pid,ppid,pgid,stat,etime,rss,pcpu,comm --sort=-rss 2>/dev/null | head -n 16 || true
  echo "--- kernel messages (last 30)"
  probe "$d" ${SUDO:+"$SUDO"} dmesg 2>/dev/null | tail -n 30 || true
  if [ "$SECONDS" -ge "$d" ]; then echo "--- the diagnostics reached their limit of ${DIAG_SECONDS} s; later reads were left out"; fi
  echo "--- end of build stall diagnostics (cinatra#6011)"
}

# Stops the whole build: SIGTERM to its process group, SIGKILL after the
# grace (KILL_GRACE_SECONDS of wall time), and for a process that left the
# group: the cgroup's own kill when the wrapper is out of the build's cgroup,
# or else SIGKILL to every process the cgroup lists but the wrapper. The
# group's id is the leader's process id, never the wrapper's group, and
# cgroup.kill is used only when the wrapper is out: no kill here reaches the
# watchdog.
stop_build() {
  local d=$((SECONDS + KILL_GRACE_SECONDS)) pids p
  kill -TERM -- "-$BUILD_PID" 2>/dev/null || true
  while [ "$SECONDS" -lt "$d" ] && group_alive "$d"; do
    pause "$d" 1
  done
  if [ "$WRAPPER_OUT" = 1 ]; then
    if [ -e "$CG/cgroup.kill" ] \
      && ! printf '1\n' | probe "$((SECONDS + PROBE_SECONDS))" ${SUDO:+"$SUDO"} tee "$CG/cgroup.kill" >/dev/null 2>&1; then
      echo "build stall watchdog (cinatra#6011): the write to $CG/cgroup.kill was refused or timed out; the process-group kill goes on"
    fi
  elif pids="$(probe "$((SECONDS + PROBE_SECONDS))" cat "$CG/cgroup.procs" 2>/dev/null)"; then
    for p in $pids; do
      if [ "$p" != "$$" ] && is_whole "$p"; then kill -KILL "$p" 2>/dev/null || true; fi
    done
  fi
  kill -KILL -- "-$BUILD_PID" 2>/dev/null || true
}

# Waits until the build's group and its cgroup (but the wrapper) are empty;
# returns 1 when that is not seen within DRAIN_SECONDS.
build_gone() {
  local d=$((SECONDS + DRAIN_SECONDS))
  while :; do
    if ! group_alive "$d" && ! cgroup_populated "$d"; then return 0; fi
    [ "$SECONDS" -lt "$d" ] || return 1
    pause "$d" 1
  done
}

# start_attempt <attempt> <command>...: a fresh capped cgroup for this
# attempt, the command started in it in a process group of its own, and the
# wrapper back in the root cgroup, so the cgroup holds the build only. Sets
# CG and BUILD_PID, or refuses (fail closed, as without the watchdog).
start_attempt() {
  local attempt="$1" reason
  shift
  # The wrapper moves into the new cgroup first: until it is out again, no
  # cgroup.kill (a cancel in between must not stop the wrapper).
  WRAPPER_OUT=0
  CG="$CGROOT/cinatra-build-$$"
  if [ "$attempt" -gt 1 ]; then CG="${CG}-${attempt}"; fi
  if ! as_root mkdir -p "$CG" 2>/dev/null \
    || ! write_checked "$CG/memory.max" "$((CAP_MIB * 1024 * 1024))" \
    || { [ -n "$SWAP_MAX_MIB" ] && ! write_checked "$CG/memory.swap.max" "$((SWAP_MAX_MIB * 1024 * 1024))"; } \
    || ! write_file "$CG/cgroup.procs" "$$" \
    || ! in_cgroup "$CG"; then
    reason="cannot set up the cgroup $CG"
    leave_cgroup
    refuse "$reason"
    return $?
  fi
  echo "::notice title=build memory cap::the build runs capped at ${CAP_MIB} MiB of RAM (machine ${TOTAL_MIB} MiB, reserve ${RESERVE_MIB} MiB), $(swap_text); cgroup $CG"
  export CINATRA_BUILD_CGROUP="$CG"
  # The leader is a small shell that ends with the command's own exit code
  # when the command ends, and dies of the signal only when the watchdog's
  # signal reaches it while the command still runs. (A command such as pnpm
  # may turn SIGTERM into an ordinary exit code; the leader does not.)
  set -m
  ( "$@"; exit $? ) &
  BUILD_PID=$!
  set +m
  # Back to the root cgroup, read back: a refused or lost move leaves the
  # wrapper inside the build's cgroup, and cgroup.kill would stop the
  # watchdog with the build.
  if write_file "$CGROOT/cgroup.procs" "$$" && in_cgroup "$CGROOT"; then
    WRAPPER_OUT=1
  else
    echo "build stall watchdog (cinatra#6011): the wrapper could not move back to the root cgroup $CGROOT; in this attempt a stall is stopped by the process-group kill only, without cgroup.kill"
  fi
  return 0
}

# watch_attempt <attempt>: waits for the build. Sets OUTCOME to "exited" (it
# ended on its own; the code is its own exit code), "stalled" (the watchdog's
# signal ended it) or "stuck" (stopped, but not seen gone within the drain
# time).
watch_attempt() {
  local start="$SECONDS" limit_at rc stopped=0
  limit_at=$((start + STALL_LIMIT))
  OUTCOME="exited"
  while kill -0 "$BUILD_PID" 2>/dev/null; do
    if [ "$SECONDS" -ge "$limit_at" ]; then
      stall_diagnostics "$1" "$((SECONDS - start))"
      # It may have ended while the diagnostics ran: then it ended on its own.
      if kill -0 "$BUILD_PID" 2>/dev/null; then
        if [ "$STOP_DELAY_SECONDS" -gt 0 ]; then sleep "$STOP_DELAY_SECONDS"; fi
        stopped=1
        stop_build
        if ! build_gone; then
          OUTCOME="stuck"
          return "$STALL_RC"
        fi
      fi
      break
    fi
    pause "$limit_at" "$POLL_SECONDS"
  done
  # Never an unbounded `wait`: the leader is collected only once it has
  # ended; one that has not ended within PROBE_SECONDS (for example stuck in
  # I/O after the kill) makes the attempt stuck, never a hang.
  if ! reap_leader; then
    OUTCOME="stuck"
    return "$STALL_RC"
  fi
  rc="$RC"
  BUILD_PID=""
  # The timer alone decides nothing: a stall is a build whose leader died of
  # the watchdog's SIGTERM or SIGKILL. A leader that ended with any other
  # code ended on its own, before the signal reached it.
  if [ "$stopped" = 1 ] && { [ "$rc" -eq $((128 + 15)) ] || [ "$rc" -eq $((128 + 9)) ]; }; then
    OUTCOME="stalled"
    echo "build stall watchdog (cinatra#6011): attempt $1 was stopped by the watchdog's signal (exit ${rc}); after the stop:"
    probe "$((SECONDS + PROBE_SECONDS))" grep -E '^(MemAvailable|SwapFree):' "$MEMINFO" 2>/dev/null || true
  elif [ "$stopped" = 1 ]; then
    echo "build stall watchdog (cinatra#6011): attempt $1 ended on its own with exit ${rc} before the watchdog's signal reached it; that is its result"
  fi
  return "$rc"
}

# run_watched <command>...: the build with the stall watchdog, at most two
# attempts. Only a stall is run again; an exit of the command is returned.
run_watched() {
  local attempt=1 rc oom maxhits
  echo "::notice title=build stall watchdog::a build that runs longer than ${STALL_LIMIT} s is stopped with diagnostics and run once more; a second stall fails the step (cinatra#6011)"
  while :; do
    start_attempt "$attempt" "$@" || return $?
    watch_attempt "$attempt"
    rc=$?
    oom="$(event_count "$CG/memory.events" oom_kill)"
    maxhits="$(event_count "$CG/memory.events" max)"
    echo "build memory cap: exit ${rc}; peak RAM $(read_value "$CG/memory.peak"), peak swap $(read_value "$CG/memory.swap.peak"); reached the cap ${maxhits} times; out-of-memory kills ${oom}"
    if [ "$rc" -ne 0 ] && [ "$oom" -gt 0 ]; then
      echo "::error title=build memory cap::the build was killed for memory: it used the whole cap of ${CAP_MIB} MiB of RAM and $(swap_text). The runner stayed responsive, so this is a red step with a log instead of a lost runner."
    fi
    case "$OUTCOME" in
      exited)
        leave_cgroup
        return "$rc"
        ;;
      stuck)
        echo "::error title=build stall watchdog::the build ran longer than ${STALL_LIMIT} s and was not seen gone (or could not be read) ${DRAIN_SECONDS} s after it was killed, so it is not run again; see the diagnostics above (cinatra#6011)"
        leave_cgroup
        return "$STALL_RC"
        ;;
    esac
    leave_cgroup
    if [ "$oom" -gt 0 ]; then
      echo "::error title=build stall watchdog::the build ran longer than ${STALL_LIMIT} s and was stopped; the cap had killed a process of it for memory, so it is not run again; see the diagnostics above (cinatra#6011)"
      return "$STALL_RC"
    fi
    if [ "$attempt" -ge 2 ]; then
      echo "::error title=build stall watchdog::the build stalled twice: each attempt ran longer than ${STALL_LIMIT} s and was stopped; see the diagnostics above (cinatra#6011)"
      return "$STALL_RC"
    fi
    echo "::warning title=build stall watchdog::the build ran longer than ${STALL_LIMIT} s and was stopped; it runs once more (cinatra#6011)"
    attempt=$((attempt + 1))
  done
}

cmd_run() {
  if [ "$#" -eq 0 ]; then
    echo "usage: hosted-build-memory-cap.sh run <command> [<argument>...]" >&2
    return 2
  fi
  local reason rc oom maxhits
  if ! reason="$(cap_applies)"; then
    echo "build memory cap: not applied: ${reason}"
    "$@"
    return $?
  fi
  if ! compute_cap || ! cgroup_ready || ! stall_limit; then
    refuse "$REASON"
    return $?
  fi
  if [ "$STALL_LIMIT" -gt 0 ] && ! command -v "$TIMEOUT_BIN" >/dev/null 2>&1; then
    # Without `timeout` no probe is bounded; never worse than before: no watchdog.
    echo "::notice title=build stall watchdog::off: no \`$TIMEOUT_BIN\` program to bound its reads, so the build runs as before (cinatra#6011)"
    STALL_LIMIT=0
  fi
  if [ "$STALL_LIMIT" -gt 0 ]; then
    trap 'on_signal 130' INT
    trap 'on_signal 143' TERM
    trap 'on_signal 129' HUP
    run_watched "$@"
    return $?
  fi
  # Without a stall limit: the build runs in the foreground in the wrapper's
  # cgroup, exactly as before the watchdog existed.
  CG="$CGROOT/cinatra-build-$$"
  trap 'on_signal 130' INT
  trap 'on_signal 143' TERM
  trap 'on_signal 129' HUP
  if ! as_root mkdir -p "$CG" 2>/dev/null \
    || ! write_checked "$CG/memory.max" "$((CAP_MIB * 1024 * 1024))" \
    || { [ -n "$SWAP_MAX_MIB" ] && ! write_checked "$CG/memory.swap.max" "$((SWAP_MAX_MIB * 1024 * 1024))"; } \
    || ! write_file "$CG/cgroup.procs" "$$" \
    || ! in_cgroup "$CG"; then
    reason="cannot set up the cgroup $CG"
    leave_cgroup
    refuse "$reason"
    return $?
  fi
  local cg="$CG"
  echo "::notice title=build memory cap::the build runs capped at ${CAP_MIB} MiB of RAM (machine ${TOTAL_MIB} MiB, reserve ${RESERVE_MIB} MiB), $(swap_text); cgroup $cg"
  export CINATRA_BUILD_CGROUP="$cg"
  "$@"
  rc=$?
  oom="$(event_count "$cg/memory.events" oom_kill)"
  maxhits="$(event_count "$cg/memory.events" max)"
  echo "build memory cap: exit ${rc}; peak RAM $(read_value "$cg/memory.peak"), peak swap $(read_value "$cg/memory.swap.peak"); reached the cap ${maxhits} times; out-of-memory kills ${oom}"
  if [ "$rc" -ne 0 ] && [ "$oom" -gt 0 ]; then
    echo "::error title=build memory cap::the build was killed for memory: it used the whole cap of ${CAP_MIB} MiB of RAM and $(swap_text). The runner stayed responsive, so this is a red step with a log instead of a lost runner."
  fi
  leave_cgroup
  return "$rc"
}

case "${1:-}" in
  run)
    shift
    cmd_run "$@"
    exit $?
    ;;
  buildx-opts)
    cmd_buildx_opts
    exit $?
    ;;
  *)
    echo "usage: hosted-build-memory-cap.sh run <command> [<argument>...] | buildx-opts" >&2
    exit 2
    ;;
esac
