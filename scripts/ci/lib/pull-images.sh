#!/usr/bin/env bash
# With GNU timeout, at most 600 s lost plus one last 300 s try (about
# 15 minutes). Jobs have 45 minutes and the proof normally takes about 18.
# The proof pulls anonymously. Leave Docker's credentials and config alone.
set -u

read -r -a pauses <<< "${PULL_IMAGES_PAUSES:-10 30 60}"
limit=${PULL_IMAGES_TIMEOUT:-300}
budget=${PULL_IMAGES_BUDGET:-600}
spent=0
state=""
if [[ -n ${RUNNER_TEMP:-} ]]; then
  state="$RUNNER_TEMP/pull-images.seconds"
  if [[ -f $state ]]; then
    read -r spent < "$state" && [[ $spent =~ ^[0-9]+$ ]] || exit 1
  fi
fi

charge() {
  spent=$((spent + $1))
  if [[ -n $state ]]; then
    printf '%s\n' "$spent" > "$state" || exit 1
  fi
  check_budget
}

check_budget() {
  if (( spent >= budget )); then
    echo "$ref: pull failed, job retry budget exhausted (${spent}s of ${budget}s)" >&2
    exit 1
  fi
}

pull() {
  if command -v timeout >/dev/null 2>&1; then
    timeout --kill-after=5s "$limit" docker pull "$1"
  else
    docker pull "$1"
  fi
}

# Docker can end a registry URL with a digest followed by ': 502'.
# Require HTTP context or a status line, never digits within a layer ID.
transient='(^|[[:space:]])(http(/[0-9.]+)?|status( code)?|response|unexpected status .*):? (5[0-9]{2}|429)([[:space:]]|$)
(^|[[:space:]])(500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|429 Too Many Requests)
(^|: )toomanyrequests(:|$)
net/http: (TLS handshake timeout|timeout awaiting response headers)|Client\.Timeout exceeded while awaiting headers
context deadline exceeded|i/o timeout|connection timed out
connection reset by peer|broken pipe|unexpected EOF|(^|: )EOF$
tls: (handshake failure|internal error|bad record MAC)|TLS handshake (failure|failed)
stream error: stream ID [0-9]+; INTERNAL_ERROR; received from peer
http2: server sent GOAWAY and closed the connection'
permanent='not found|manifest unknown|denied|unauthorized|no matching manifest|no space left on device|failed to verify certificate|x509:|invalid reference format'

for ref in "$@"; do
  if docker image inspect "$ref" >/dev/null 2>&1; then
    echo "$ref: already present, skipping pull"
    continue
  fi

  for attempt in 1 2 3 4; do
    check_budget
    echo "$ref: pull try $attempt/4"
    start=$SECONDS
    output=$(pull "$ref" 2>&1)
    rc=$?
    elapsed=$((SECONDS - start))
    if (( rc == 0 )); then
      echo "$ref: pull succeeded on try $attempt"
      break
    fi

    printf '%s\n' "$output" >&2
    retry=yes
    if grep -Eiq "$permanent" <<< "$output"; then
      reason="permanent error"
      retry=no
    elif (( (rc == 124 || rc == 137) && elapsed >= limit )); then
      reason="timeout after ${limit}s"
    elif (( rc != 124 && rc != 137 )) && grep -Eiq "$transient" <<< "$output"; then
      reason="registry or network error"
    else
      reason="unrecognised error (exit $rc)"
      retry=no
    fi
    echo "$ref: try $attempt failed ($reason)" >&2
    charge "$elapsed"
    if [[ $retry == no || $attempt == 4 ]]; then
      echo "$ref: pull failed on try $attempt ($reason)" >&2
      exit 1
    fi

    pause=${pauses[attempt-1]}
    if (( pause > budget - spent )); then
      pause=$((budget - spent))
    fi
    echo "$ref: waiting ${pause}s before retry" >&2
    sleep "$pause" || exit 1
    charge "$pause"
  done
done
