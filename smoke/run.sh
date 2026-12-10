#!/usr/bin/env bash
# Smoke test of a built image, job "Smoke" in .github/workflows/security.yml.
#
# The Hermes release bot merges dependency updates and small fixes into beta on
# its own only when this job passed, on the pull request and on the last beta
# build. Two runs, settings in smoke.json:
#   1. fresh: empty volumes plus the fixtures, start, health probe, then the log
#      is watched for observe_seconds; the container must still run.
#   2. upgrade: the published :beta image starts on fresh volumes and is
#      stopped once ready, then the new image starts on the same volumes (an
#      install that outlives the image broke 0.6.5 on the Tower, a fresh start
#      did not show it).
# A failure prints the container log. No secrets are used or needed.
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
PENDING=$(jq -r '.pending_log // empty' "$CFG")
READY=$(jq -r '.ready_log // empty' "$CFG")
BAD=$(jq -er '.log_fail | join("|")' "$CFG")
WORK=$(mktemp -d)
NAME=smoke-$$
VOLS=()

remove_dir() {
  # the entrypoint hands the volumes to PUID:PGID, so the runner user may need sudo
  rm -rf "$1" 2>/dev/null || sudo rm -rf "$1"
}
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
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
  done < <(jq -r '.volumes | to_entries[] | "\(.key)\t\(.value)"' "$CFG")
}

fail() {
  docker logs "$NAME" 2>&1 | tail -200 || true
  echo "::error::$1"
  exit 1
}

# Ready: the health probe answers, and a background task the log announced
# (pending_log) has finished (ready_log). Without pending_log nothing is awaited.
ready() {
  curl -fsS "http://127.0.0.1:$PORT$HEALTH" >/dev/null 2>&1 || return 1
  [ -n "$PENDING" ] || return 0
  local logs
  logs=$(docker logs "$NAME" 2>&1)
  ! grep -qF "$PENDING" <<<"$logs" || grep -qF "$READY" <<<"$logs"
}

# Starts an image and waits until it is ready.
start() {
  local image=$1 label=$2 i
  docker run -d --name "$NAME" -p "127.0.0.1:$PORT:$PORT" "${VOLS[@]}" "$image" >/dev/null
  for ((i = 0; i < START; i++)); do
    if [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" != true ]; then
      fail "$label: container stopped during start"
    fi
    if ready; then
      echo "$label: ready after ${i}s"
      return 0
    fi
    sleep 1
  done
  local wait="health $HEALTH"
  if [ -n "$PENDING" ]; then wait="$wait, log line \"$READY\" after \"$PENDING\""; fi
  fail "$label: not ready within ${START}s ($wait)"
}

# Watches the running container, then checks state, probe and log.
observe() {
  local label=$1 logs hits
  sleep "$OBSERVE"
  if [ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$NAME")" != "true 0" ]; then
    fail "$label: container not running after ${OBSERVE}s"
  fi
  curl -fsS "http://127.0.0.1:$PORT$HEALTH" >/dev/null || fail "$label: health probe failed after ${OBSERVE}s"
  logs=$(docker logs "$NAME" 2>&1)
  hits=$(grep -E "$BAD" <<<"$logs" | head -5 || true)
  if [ -n "$hits" ]; then
    fail "$label: log shows errors: $hits"
  fi
  echo "$label: running, healthy, log clean"
}

stop() {
  docker stop -t 30 "$NAME" >/dev/null
  docker rm "$NAME" >/dev/null
}

echo "== 1. fresh start of $IMAGE"
prepare
start "$IMAGE" fresh
observe fresh
stop

echo "== 2. upgrade path: $BETA, then $IMAGE on the same volumes"
prepare
docker pull -q "$BETA" >/dev/null
start "$BETA" beta
stop
start "$IMAGE" upgrade
observe upgrade
stop
echo "smoke test passed"
