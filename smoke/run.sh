#!/usr/bin/env bash
# Smoke test of a built image, job "Smoke" in .github/workflows/security.yml.
#
# The Hermes release bot merges dependency updates and small fixes into beta on
# its own only when this job passed, on the pull request and on the last beta
# build. Two runs, settings in smoke.json:
#   1. fresh: empty volumes plus the fixtures; ready when the health probe
#      answers and ready_cmd succeeds inside the container (it runs the sync
#      client itself, so a broken client fails here, not only a broken web
#      server); then observe_seconds later the container must still run, the
#      probe and ready_cmd must pass again and the log must be free of errors.
#   2. upgrade: the published :beta image starts on fresh volumes until ready
#      and is stopped, then the new image starts on the same volumes and goes
#      through the same checks (an install that outlived the image broke 0.6.5
#      on the Tower, a fresh start did not show it).
# Not covered: a signed-in sync against the real service; that is what the week
# on the Tower before main is for.
#
# This file, smoke.json and smoke/fixtures/ are protected paths for the release
# bot: a pull request that changes them is never merged automatically.
#
# Usage: smoke/run.sh <image>
set -euo pipefail

IMAGE=${1:?usage: smoke/run.sh <image>}
CFG=smoke.json
PORT=$(jq -er .port "$CFG")
HEALTH=$(jq -er .health "$CFG")
START=$(jq -er .start_seconds "$CFG")
OBSERVE=$(jq -er .observe_seconds "$CFG")
BETA=$(jq -er .beta_image "$CFG")
EXEC_USER=$(jq -er .exec_user "$CFG")
READY_CMD=$(jq -er .ready_cmd "$CFG")
# the published :beta may still have the previous client layout; a change of
# ready_cmd that the old image cannot pass sets beta_ready_cmd for it
BETA_READY_CMD=$(jq -r --arg d "$READY_CMD" '.beta_ready_cmd // $d' "$CFG")
BAD=$(jq -er '.log_fail | join("|")' "$CFG")
MOUNTS=$(jq -er '.volumes | to_entries[] | "\(.key)\t\(.value)"' "$CFG")
WORK=$(mktemp -d)
NAME=smoke-$$
VOLS=()

remove_dir() {
  # the entrypoint hands the volumes to PUID:PGID, so the runner user may need sudo
  rm -rf "$1" 2>/dev/null || sudo rm -rf "$1"
}
cleanup() {
  docker rm -f -v "$NAME" >/dev/null 2>&1 || true
  remove_dir "$WORK"
}
trap cleanup EXIT

# Fresh volume directories, fixtures copied in; fills VOLS with the -v arguments.
prepare() {
  remove_dir "$WORK/vol"
  VOLS=()
  local mount dir fixture
  while IFS=$'\t' read -r mount dir; do
    mkdir -p "$WORK/vol/$dir"
    fixture=$(jq -r --arg d "$dir" '.fixtures[$d] // empty' "$CFG")
    if [ -n "$fixture" ]; then cp -a "$fixture/." "$WORK/vol/$dir/"; fi
    VOLS+=(-v "$WORK/vol/$dir:$mount")
  done <<<"$MOUNTS"
}

fail() {
  docker logs "$NAME" 2>&1 | tail -200 || true
  echo "::error::$1"
  exit 1
}

probe() {
  curl -fsS "http://127.0.0.1:$PORT$HEALTH" >/dev/null 2>&1
}

client_ok() {
  docker exec -u "$EXEC_USER" "$NAME" sh -c "${1:-$READY_CMD}" >/dev/null 2>&1
}

# Starts an image and waits until the probe answers and the client works.
start() {
  local image=$1 label=$2 check=${3:-$READY_CMD} i
  docker run -d --name "$NAME" -p "127.0.0.1:$PORT:$PORT" "${VOLS[@]}" "$image" >/dev/null
  for ((i = 0; i < START; i++)); do
    if [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" != true ]; then
      fail "$label: container stopped during start"
    fi
    if probe && client_ok "$check"; then
      echo "$label: ready after ${i}s"
      return 0
    fi
    sleep 1
  done
  fail "$label: not ready within ${START}s (health $HEALTH, ready_cmd)"
}

# Watches the running container, then checks state, probe, client and log.
observe() {
  local label=$1 logs hits rc=0
  sleep "$OBSERVE"
  if [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$NAME")" != "true 0" ]; then
    fail "$label: container not running after ${OBSERVE}s"
  fi
  probe || fail "$label: health probe failed after ${OBSERVE}s"
  client_ok || fail "$label: ready_cmd failed after ${OBSERVE}s"
  logs=$(docker logs "$NAME" 2>&1) || fail "$label: cannot read the container log"
  hits=$(grep -Ei -- "$BAD" <<<"$logs") || rc=$?
  if [ "$rc" -gt 1 ]; then
    fail "$label: log_fail is not a valid pattern"
  fi
  if [ -n "$hits" ]; then
    fail "$label: log shows errors: $(head -5 <<<"$hits")"
  fi
  echo "$label: running, healthy, client works, log clean"
}

stop() {
  docker stop -t 30 "$NAME" >/dev/null
  docker rm -v "$NAME" >/dev/null
}

echo "== 1. fresh start of $IMAGE"
prepare
start "$IMAGE" fresh
observe fresh
stop

echo "== 2. upgrade path: $BETA, then $IMAGE on the same volumes"
prepare
docker pull -q "$BETA" >/dev/null
start "$BETA" beta "$BETA_READY_CMD"
stop
start "$IMAGE" upgrade
observe upgrade
stop
echo "smoke test passed"
