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

pull=(docker pull)
if command -v timeout >/dev/null 2>&1; then
  pull=(timeout --kill-after=5s "$limit" docker pull)
fi

# Match registry error fields, avoiding names like org/denied and tags like :unauthorized.
permanent='(^|[[:space:]])(401 Unauthorized|403 Forbidden|not found|manifest unknown|no matching manifest|no space left on device|failed to verify certificate|invalid reference format|authentication required)([[:space:]:.]|$)
(^|: )(denied|unauthorized|x509)(: |$)
pull access denied|requested access to the resource is denied'

for ref in "$@"; do
  if docker image inspect "$ref" >/dev/null 2>&1; then
    echo "$ref: already present, skipping pull"
    continue
  fi

  for attempt in 1 2 3 4; do
    check_budget
    echo "$ref: pull try $attempt/4"
    start=$SECONDS
    output=$("${pull[@]}" "$ref" 2>&1)
    rc=$?
    elapsed=$((SECONDS - start))
    if (( rc == 0 )); then
      echo "$ref: pull succeeded on try $attempt"
      break
    fi

    printf '%s\n' "$output" >&2
    retry=yes
    if [[ ${pull[0]} == timeout ]] && (( (rc == 124 || rc == 137) && elapsed >= limit )); then
      reason="timeout after ${limit}s"
    else
      reason="exit $rc"
      if grep -Eiq "$permanent" <<< "$output"; then
        retry=no
      fi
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
