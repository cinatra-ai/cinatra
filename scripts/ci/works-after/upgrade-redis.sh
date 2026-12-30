#!/usr/bin/env bash
set -euo pipefail
# works-after :: redis UPGRADE-FROM arm (cinatra#1421 + cinatra#1422).
#
# The data-bearing prior-version fixture for the redis family's guarded
# upgrade path (scripts/upgrade/redis-upgrade-major.sh), landed as the
# coordinated pair of that path. It proves, in order:
#
#   0. NEGATIVES (matrix, no containers): the downgrade (platform-redis
#      8 -> 7) and the unlisted hop (platform-redis 8 -> 99) FAIL CLOSED at
#      resolve time; the supported hop resolves. The path itself exits 3 for
#      the unlisted hop and writes no ledger. Every refusal is held to its
#      REASON as well as to its exit code.
#   1. FIXTURE: a redis:${REDIS_FROM_TAG} volume seeded with real keys of
#      MULTIPLE types (strings, hash, list, set, zset, a volatile-TTL key,
#      and a second database) under AOF (--appendonly yes — the arm
#      deliberately exercises the explicit AOF handling AND the path's
#      type-aware full-state digest), ledger-recorded at the source version.
#   2. FAILURE INJECTION (pre-commit): the path run with
#      UPGRADE_INJECT_FAILURE=post-verify must exit 5 and land back on the
#      byte-identical source volume (COLD content digest compared pre/post)
#      WITH the source-version ledger entry intact and no pending journal
#      and no leaked candidate volume.
#   3. POSITIVE: the same fixture upgrades ${REDIS_FROM_TAG} ->
#      ${REDIS_TO_TAG}; the ledger commits the target entry; the data +
#      AOF mode survive (probe nonce read-back incl. the second database,
#      DBSIZE, aof_enabled — the path itself asserts the full-state digest);
#      the checksummed backup artifact exists.
#   4. INTERRUPTED (post-commit): on a second fixture,
#      UPGRADE_INJECT_FAILURE=cutover-verify must exit 4 and RETAIN the
#      pending ledger journal recording the TARGET image (the fail-closed
#      "interrupted migration" evidence the cinatra-cli preflight refuses
#      on) with the live entry still the SOURCE, plus the candidate volume
#      as recovery material.
#
# Env: REDIS_FROM_TAG (default: 7-alpine DIGEST-BOUND — an upgrade-from
# fixture pins its source-image digest, cinatra#1422; this is the exact
# pre-#1339 compose pin, i.e. what a live 7-era volume ran) and REDIS_TO_TAG
# (default: the current digest-bound 8-alpine compose pin) — the
# matrix-supported platform-redis 7 -> 8 hop; a future major lane overrides
# both. Fully isolated: named throwaway volumes, no host ports.

WORKS_AFTER_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/works-after/lib.sh
source "${WORKS_AFTER_LIB_DIR}/lib.sh"

# Digest-bound defaults (multi-arch index digests): FROM = the pre-#1339
# 7-alpine pin (docker-compose.yml documents it as the rollback ref; the matrix
# does not carry a retired source, so it stays an explicit literal), TO = the
# platform-redis matrix pin, DERIVED at runtime (wa_matrix_pin — never a copied
# digest literal, cinatra#2304). An override may be a bare tag (an
# intentionally unpinned manual run).
REDIS_FROM_TAG="${REDIS_FROM_TAG:-7-alpine@sha256:6ab0b6e7381779332f97b8ca76193e45b0756f38d4c0dcda72dbb3c32061ab99}"
REDIS_TO_TAG="${REDIS_TO_TAG:-$(wa_matrix_pin platform-redis --tag)}"
# The MATRIX versions = each tag's major (strip any digest pin first).
FROM_BARE="${REDIS_FROM_TAG%%@*}"
TO_BARE="${REDIS_TO_TAG%%@*}"
FROM_MAJOR="${FROM_BARE%%[.-]*}"
TO_MAJOR="${TO_BARE%%[.-]*}"
SERVICE="platform-redis"

RUN_ID="wa-upgrds-$$"
VOL1="${RUN_ID}-vol1"
VOL2="${RUN_ID}-vol2"
SEED="${RUN_ID}-seed"
CHK="${RUN_ID}-chk"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/${RUN_ID}.XXXXXX")"
LEDGER1="${WORK}/ledger1.json"
LEDGER2="${WORK}/ledger2.json"
BACKUPS="${WORK}/backups"
PATH_SH="${REPO_ROOT}/scripts/upgrade/redis-upgrade-major.sh"
RESOLVE="${REPO_ROOT}/scripts/upgrade/resolve-transition.mjs"
LEDGER_MJS="${REPO_ROOT}/scripts/upgrade/ledger.mjs"
PROBE_NONCE="$(wa_throwaway_hexkey 16)"

cleanup() {
  docker rm -f "$SEED" "$CHK" >/dev/null 2>&1 || true
  # The path's own containers/candidates are namespaced by ITS pid; sweep any
  # candidate volumes derived from our fixture volumes.
  for v in $(docker volume ls -q --filter "name=${RUN_ID}" 2>/dev/null); do
    docker volume rm -f "$v" >/dev/null 2>&1 || true
  done
  rm -rf "$WORK" >/dev/null 2>&1 || true
}
dump_diag() {
  wa_group_start "works-after upgrade-redis failure diagnostics"
  echo "--- docker ps -a (run containers) ---"; docker ps -a --filter "name=${RUN_ID}" || true
  echo "--- volumes ---"; docker volume ls --filter "name=${RUN_ID}" || true
  echo "--- ledger 1 ---"; cat "$LEDGER1" 2>/dev/null || true
  echo "--- ledger 2 ---"; cat "$LEDGER2" 2>/dev/null || true
  wa_group_end
}
on_err() { echo "${_WA_RED}ERROR: works-after upgrade-redis FAILED (line $1).${_WA_RST}" >&2; dump_diag; }
trap 'on_err $LINENO' ERR
trap cleanup EXIT
fail() { echo "${_WA_RED}ERROR: $*${_WA_RST}" >&2; dump_diag; exit 1; }

# An exit code alone does not prove a refusal: 3 is also the exit for an unknown
# service, a matrix skew, a missing volume or a full disk, and 5 and 4 are also
# the exits for any real failure before and after the commit. So each refusal
# below is held to the text of its own reason too.
expect_refusal() {
  # expect_refusal <exit-code> <wanted-code> <output-file> <text> <case>
  [ "$1" -eq "$2" ] || { cat "$3" >&2; fail "$5 exited $1, expected $2 (output above)."; }
  grep -qF -- "$4" "$3" || { cat "$3" >&2; fail "$5 ended for another reason than '$4' (output above)."; }
}

expect_verdict() {
  # expect_verdict <file> <stdout|stderr> <service> <from> <to> <supported|refused> <case>
  # — the matrix's verdict, read by the same strict helper as in the path tests. The
  # resolver's stdout is the verdict and nothing else; a path's stderr has other lines too.
  node --input-type=module -e '
    const [helper, file, stream, service, from, to, outcome] = process.argv.slice(1);
    const { checkVerdict } = await import(helper);
    checkVerdict((await import("node:fs")).readFileSync(file, "utf8"), [service, from, to], outcome, { mixed: stream === "stderr" });
  ' "${WORKS_AFTER_LIB_DIR}/__tests__/read-verdict.mjs" "${@:1:6}" \
    || { cat "$1" >&2; fail "$7: the verdict is not '$3 $4 $5 $6' (output above)."; }
}

same_services() {
  # same_services <file> <file> — two ledgers carry the same service entries.
  node -e 'const [a,b]=process.argv.slice(1).map((f)=>JSON.parse(require("fs").readFileSync(f,"utf8")).services);require("assert").deepStrictEqual(b,a);' "$1" "$2"
}

ledger_field() {
  # ledger_field <file> <node-expression over `l`> — a text, or "null" for null. Any
  # other value is an error: nothing is printed, so no comparison with it holds.
  node -e 'const l=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=eval(process.argv[2]);if(v!==null&&(typeof v!=="string"||v==="null"))throw new Error(`${process.argv[2]} is ${JSON.stringify(v)}`);process.stdout.write(v??"null");' "$1" "$2"
}

seed_fixture() {
  # seed_fixture <volume> <ledger-file> — data-bearing prior-version fixture
  # under AOF + a ledger source entry.
  local vol="$1" ledger="$2" i
  docker volume create "$vol" >/dev/null
  docker run -d --name "$SEED" -v "${vol}:/data" "redis:${REDIS_FROM_TAG}" redis-server --appendonly yes >/dev/null
  wa_wait_redis "$SEED" 30 || fail "fixture redis:${REDIS_FROM_TAG} did not become ready."
  for i in $(seq 1 50); do
    docker exec "$SEED" redis-cli set "wa:k${i}" "v${i}" >/dev/null
  done
  docker exec "$SEED" redis-cli set "wa:probe" "$PROBE_NONCE" >/dev/null
  # Multiple types + a volatile key + a second database: exercises the path's
  # type-aware full-state digest (values, not just key names) across the hop.
  docker exec "$SEED" redis-cli hset wa:h f1 v1 f2 v2 >/dev/null
  docker exec "$SEED" redis-cli rpush wa:l a b c >/dev/null
  docker exec "$SEED" redis-cli sadd wa:s x y z >/dev/null
  docker exec "$SEED" redis-cli zadd wa:z 1 a 2 b >/dev/null
  docker exec "$SEED" redis-cli set wa:ttl tick EX 3600 >/dev/null
  # Values carrying raw control/delimiter bytes: the path's full-state digest
  # must frame elements (length-prefixed), so these can never collide with a
  # multi-element encoding.
  docker exec "$SEED" sh -c "redis-cli rpush wa:bin \"\$(printf 'a\\001b\\002c')\" \"\$(printf 'd\\003e')\"" >/dev/null
  docker exec "$SEED" redis-cli -n 1 set wa:db1 "db1-${PROBE_NONCE}" >/dev/null
  docker exec "$SEED" redis-cli save >/dev/null
  docker stop -t 30 "$SEED" >/dev/null && docker rm -f "$SEED" >/dev/null
  node "$LEDGER_MJS" record --file "$ledger" --service "$SERVICE" \
    --image "redis:${REDIS_FROM_TAG}" --volume-name "$vol" \
    --volume-created-at "$(docker volume inspect -f '{{.CreatedAt}}' "$vol")" >/dev/null
}

assert_probe() {
  # assert_probe <volume> <image-tag> <expected-aof yes|no>
  local vol="$1" tag="$2" aof="$3" got en
  docker run -d --name "$CHK" -v "${vol}:/data" "redis:${tag}" redis-server --appendonly "$aof" >/dev/null
  wa_wait_redis "$CHK" 30 || fail "verification redis:${tag} did not become ready on '${vol}'."
  got="$(docker exec "$CHK" redis-cli get wa:probe)"
  [ "$got" = "$PROBE_NONCE" ] || fail "probe key mismatch on '${vol}' under redis:${tag} (got '${got}')."
  got="$(docker exec "$CHK" redis-cli dbsize)"
  [ "$got" = "57" ] || fail "DBSIZE on '${vol}' under redis:${tag} is ${got}, expected 57."
  got="$(docker exec "$CHK" redis-cli -n 1 get wa:db1)"
  [ "$got" = "db1-${PROBE_NONCE}" ] || fail "second-database probe mismatch on '${vol}' under redis:${tag} (got '${got}')."
  if [ "$aof" = "yes" ]; then
    en="$(docker exec "$CHK" redis-cli INFO persistence | tr -d '\r' | grep '^aof_enabled:' || true)"
    [ "$en" = "aof_enabled:1" ] || fail "aof_enabled is not 1 on '${vol}' under redis:${tag}."
  fi
  docker rm -f "$CHK" >/dev/null
}

run_path() {
  # run_path <volume> <ledger> [env NAME=VALUE…] — returns the path's exit code.
  local vol="$1" ledger="$2"; shift 2
  local rc=0
  env "$@" UPGRADE_LEDGER_FILE="$ledger" bash "$PATH_SH" \
    --service "$SERVICE" --volume "$vol" \
    --from "$FROM_MAJOR" --to "$TO_MAJOR" \
    --from-tag "$REDIS_FROM_TAG" --to-tag "$REDIS_TO_TAG" \
    --backup-dir "$BACKUPS" \
    --verify-cmd 'test "$(docker exec "$UF_VERIFY_CONTAINER" redis-cli get wa:probe)" = "'"$PROBE_NONCE"'"' \
    || rc=$?
  return $rc
}

wa_log "works-after upgrade-redis: guarded path ${REDIS_FROM_TAG} -> ${REDIS_TO_TAG} (matrix ${SERVICE} ${FROM_MAJOR} -> ${TO_MAJOR})"

# ── 0. fail-closed negatives (no containers) ─────────────────────────────────
wa_info "negatives: downgrade + unlisted hops must FAIL CLOSED at resolve time"
rc=0; node "$RESOLVE" platform-redis 8 7 >"${WORK}/downgrade.out" || rc=$?
[ "$rc" -eq 3 ] || { cat "${WORK}/downgrade.out" >&2; fail "platform-redis 8 -> 7 (downgrade) resolved rc=${rc}, expected fail-closed 3."; }
expect_verdict "${WORK}/downgrade.out" stdout platform-redis 8 7 refused "the downgrade"
rc=0; node "$RESOLVE" platform-redis 8 99 >"${WORK}/unlisted.out" || rc=$?
[ "$rc" -eq 3 ] || { cat "${WORK}/unlisted.out" >&2; fail "platform-redis 8 -> 99 (unlisted) resolved rc=${rc}, expected fail-closed 3."; }
expect_verdict "${WORK}/unlisted.out" stdout platform-redis 8 99 refused "the unlisted hop"
node "$RESOLVE" platform-redis "$FROM_MAJOR" "$TO_MAJOR" >"${WORK}/supported.out" \
  || { cat "${WORK}/supported.out" >&2; fail "platform-redis ${FROM_MAJOR} -> ${TO_MAJOR} should be a supported matrix transition (output above)."; }
expect_verdict "${WORK}/supported.out" stdout platform-redis "$FROM_MAJOR" "$TO_MAJOR" supported "the hop of this run"

# The path itself refuses an unlisted hop, before any mutation. The volume does
# not exist, so an accepted hop would exit 3 as well: the matrix has to be the
# one that refuses.
rc=0
UPGRADE_LEDGER_FILE="${WORK}/never-written.json" bash "$PATH_SH" \
  --service platform-redis --volume "does-not-exist-${RUN_ID}" \
  --from 8 --to 99 --backup-dir "$BACKUPS" >/dev/null 2>"${WORK}/path-unlisted.err" || rc=$?
expect_refusal "$rc" 3 "${WORK}/path-unlisted.err" "matrix refuses platform-redis: 8 -> 99 " "the unlisted hop through the path"
expect_verdict "${WORK}/path-unlisted.err" stderr platform-redis 8 99 refused "the unlisted hop through the path"
[ ! -f "${WORK}/never-written.json" ] || fail "a refused hop must not touch the ledger."

# ── 1. fixture ───────────────────────────────────────────────────────────────
bash "${WORKS_AFTER_LIB_DIR}/../lib/pull-images.sh" "$WA_ALPINE_IMAGE" "redis:${REDIS_FROM_TAG}" "redis:${REDIS_TO_TAG}" \
  || fail "Could not prepare upgrade-redis images."
wa_info "fixture: seeding redis:${REDIS_FROM_TAG} volume (AOF on) + ledger source entry"
mkdir -p "$BACKUPS"
seed_fixture "$VOL1" "$LEDGER1"

# ── 1b. begin refusal: an existing pending journal exits 3, untouched ────────
# (exercises the ERR-trap path through the ledger seam: a begin refusal must
# surface as a fail-closed 3 with NOTHING mutated — never as a fake rollback.)
wa_info "begin refusal: a pre-existing pending journal must exit 3 and stay untouched"
cp "$LEDGER1" "${WORK}/pending.json"
node "$LEDGER_MJS" begin --file "${WORK}/pending.json" --service "$SERVICE" \
  --image "redis:${REDIS_TO_TAG}" --volume-name "$VOL1" \
  --volume-created-at "$(docker volume inspect -f '{{.CreatedAt}}' "$VOL1")" >/dev/null
[ "$(ledger_field "${WORK}/pending.json" 'l.pending.service')" = "$SERVICE" ] \
  && [ "$(ledger_field "${WORK}/pending.json" 'l.pending.target.image')" = "redis:${REDIS_TO_TAG}" ] \
  || fail "the fixture's journal does not record the pending migration it was opened for."
cp "${WORK}/pending.json" "${WORK}/pending.before.json"
PRE_DIGEST="$(wa_volume_digest "$VOL1")"
rc=0; run_path "$VOL1" "${WORK}/pending.json" 2>"${WORK}/begin.err" || rc=$?
expect_refusal "$rc" 3 "${WORK}/begin.err" "a pending migration journal already exists" "the begin refusal"
# Byte for byte: the content is as before.
cmp -s "${WORK}/pending.before.json" "${WORK}/pending.json" \
  || fail "the pre-existing pending journal must remain exactly as found after a begin refusal."
[ "$(wa_volume_digest "$VOL1")" = "$PRE_DIGEST" ] || fail "a refused begin changed the source volume."
left="$(docker volume ls -q --filter "name=${VOL1}-ufcand")"
[ -z "$left" ] || fail "a refused begin left a candidate volume."

# ── 2. failure injection (pre-commit): intact source + source ledger ─────────
wa_info "failure injection: UPGRADE_INJECT_FAILURE=post-verify must roll back"
[ "$(ledger_field "$LEDGER1" 'l.services["platform-redis"].image')" = "redis:${REDIS_FROM_TAG}" ] \
  || fail "the fixture's ledger does not carry the SOURCE image it was seeded with."
cp "$LEDGER1" "${WORK}/ledger1.before.json"
rc=0; run_path "$VOL1" "$LEDGER1" UPGRADE_INJECT_FAILURE=post-verify 2>"${WORK}/post-verify.err" || rc=$?
expect_refusal "$rc" 5 "${WORK}/post-verify.err" "INJECTED FAILURE at 'post-verify'" "the pre-commit abort"
POST_DIGEST="$(wa_volume_digest "$VOL1")"
[ "$PRE_DIGEST" = "$POST_DIGEST" ] \
  || fail "the source volume's COLD content digest changed across the injected failure (${PRE_DIGEST} -> ${POST_DIGEST}) — the original was touched pre-commit."
same_services "${WORK}/ledger1.before.json" "$LEDGER1" \
  || fail "after rollback the ledger must still carry the SOURCE entry, unchanged."
[ "$(ledger_field "$LEDGER1" 'l.pending')" = "null" ] || fail "after rollback no pending journal may remain."
left="$(docker volume ls -q --filter "name=${VOL1}-ufcand")"
[ -z "$left" ] || fail "rollback leaked a candidate volume."
assert_probe "$VOL1" "$REDIS_FROM_TAG" yes
wa_info "rollback verified: source volume byte-identical under ${REDIS_FROM_TAG}, source ledger entry intact"

# ── 3. positive: guarded upgrade end to end ──────────────────────────────────
wa_info "positive: full guarded upgrade"
BACKUPS="${WORK}/backups-positive" # the aborted run above left its own backup
run_path "$VOL1" "$LEDGER1" || fail "guarded redis upgrade path failed (exit $?)."
[ "$(ledger_field "$LEDGER1" 'l.services["platform-redis"].image')" = "redis:${REDIS_TO_TAG}" ] \
  || fail "after commit the ledger must carry the TARGET entry."
[ "$(ledger_field "$LEDGER1" 'l.pending')" = "null" ] || fail "after commit no pending journal may remain."
assert_probe "$VOL1" "$REDIS_TO_TAG" yes
ls "$BACKUPS"/${SERVICE}-*.tar >/dev/null 2>&1 || fail "checksummed backup artifact missing."
ls "$BACKUPS"/${SERVICE}-*.tar.sha256 >/dev/null 2>&1 || fail "backup checksum file missing."
wa_info "upgrade verified: data + AOF survived onto ${REDIS_TO_TAG}; ledger committed; backup retained"

# ── 4. interrupted (post-commit): pending journal retained, fail-closed ──────
wa_info "interrupted: UPGRADE_INJECT_FAILURE=cutover-verify must retain the pending journal"
seed_fixture "$VOL2" "$LEDGER2"
[ "$(ledger_field "$LEDGER2" 'l.services["platform-redis"].image')" = "redis:${REDIS_FROM_TAG}" ] \
  || fail "the fixture's ledger does not carry the SOURCE image it was seeded with."
cp "$LEDGER2" "${WORK}/ledger2.before.json"
rc=0; run_path "$VOL2" "$LEDGER2" UPGRADE_INJECT_FAILURE=cutover-verify 2>"${WORK}/cutover-verify.err" || rc=$?
expect_refusal "$rc" 4 "${WORK}/cutover-verify.err" "INJECTED FAILURE at 'cutover-verify'" "the post-commit interruption"
[ "$(ledger_field "$LEDGER2" 'l.pending && l.pending.service')" = "platform-redis" ] \
  || fail "an interrupted migration must RETAIN its pending ledger journal (fail-closed evidence)."
[ "$(ledger_field "$LEDGER2" 'l.pending.target.image')" = "redis:${REDIS_TO_TAG}" ] \
  || fail "the retained journal must record the TARGET image it was migrating to."
same_services "${WORK}/ledger2.before.json" "$LEDGER2" \
  || fail "the live ledger entry must still be the SOURCE, unchanged, while interrupted."
[ -n "$(docker volume ls -q --filter "name=${VOL2}-ufcand")" ] \
  || fail "an interrupted migration must retain the candidate volume as recovery material."

echo "${_WA_GREEN}==> works-after upgrade-redis PASSED${_WA_RST} — guarded ${REDIS_FROM_TAG} -> ${REDIS_TO_TAG} path: fail-closed negatives, rollback lands on the intact source + source ledger, positive upgrade commits, interruption stays fail-closed."
