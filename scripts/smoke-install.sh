#!/usr/bin/env bash

# Repeatable offline-model smoke test for the CLI package, Docker deployment and
# backup/restore flow. Docker image construction may need the normal package and
# Debian caches on the first run; the application itself never calls a model API.
set -Eeuo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pibot-smoke-install.XXXXXX")"
CLI_HOME="$(mktemp -d "${TMPDIR:-/tmp}/pibot-smoke-home.XXXXXX")"
CLI_DIR="$TMP_DIR/cli"
CLI_PORT=18787
COMPOSE_PORT="${PIBOT_SMOKE_PORT:-18798}"
RESTORED_PORT=18797
COMPOSE_PROJECT="pibot-smoke-install-$$"
HOST_BACKUP="$TMP_DIR/pibot-backup.tgz"
CLI_PID=""
PACK_FILE=""
RESTORED_NAME="${COMPOSE_PROJECT}-restored"
export PIBOT_PORT_BIND="$COMPOSE_PORT"
# Its own tag: building pibot:latest here would replace the image a real deployment runs and rolls back to.
export PIBOT_IMAGE="pibot:smoke-install"

cleanup() {
  local status=$?
  set +e
  if [[ -n "$CLI_PID" ]] && kill -0 "$CLI_PID" 2>/dev/null; then
    kill -TERM "$CLI_PID"
    wait "$CLI_PID" 2>/dev/null || true
  fi
  if docker inspect "$RESTORED_NAME" >/dev/null 2>&1; then
    docker stop --timeout 10 "$RESTORED_NAME" >/dev/null 2>&1 || true
    docker rm "$RESTORED_NAME" >/dev/null 2>&1 || true
  fi
  docker compose -p "$COMPOSE_PROJECT" down -v --remove-orphans >/dev/null 2>&1 || true
  if [[ -n "$PACK_FILE" && "$PACK_FILE" == "$ROOT_DIR/"* && -f "$PACK_FILE" ]]; then
    unlink "$PACK_FILE"
  fi
  rm -rf "$TMP_DIR" "$CLI_HOME"
  exit "$status"
}
trap cleanup EXIT INT TERM

wait_health() {
  local url=$1
  local output=$2
  for _ in $(seq 1 60); do
    if curl --noproxy '*' -fsS "$url/healthz" >"$output"; then
      return 0
    fi
    sleep 1
  done
  echo "health check timed out: $url" >&2
  return 1
}

echo "== CLI package =="
mkdir -p "$CLI_DIR"
PACK_LOG="$TMP_DIR/pack.log"
(cd "$ROOT_DIR" && pnpm pack:cli) | tee "$PACK_LOG"
PACK_FILE="$(tail -n 1 "$PACK_LOG")"
test -f "$PACK_FILE"
(cd "$CLI_DIR" && HOME="$CLI_HOME" npm init -y >/dev/null && HOME="$CLI_HOME" npm install --no-audit --no-fund "$PACK_FILE")

HOME="$CLI_HOME" "$CLI_DIR/node_modules/.bin/badbot" --demo --no-open --port "$CLI_PORT" >"$TMP_DIR/cli.log" 2>&1 &
CLI_PID=$!
CLI_DATA_DIR="$CLI_HOME/.pibot"
wait_health "http://127.0.0.1:$CLI_PORT" "$TMP_DIR/cli-health.json"
grep -q 'BadBot 已启动：http://127.0.0.1:' "$TMP_DIR/cli.log"
test -s "$CLI_DATA_DIR/local-login-url"
LOGIN_URL="$(<"$CLI_DATA_DIR/local-login-url")"
curl --noproxy '*' -fsS -c "$TMP_DIR/cookies" "$LOGIN_URL" >/dev/null
STATE="$(curl --noproxy '*' -fsS -b "$TMP_DIR/cookies" "http://127.0.0.1:$CLI_PORT/api/v1/auth/state")"
CSRF="$(node -e 'const value=JSON.parse(process.argv[1]); process.stdout.write(value.csrfToken)' "$STATE")"
test -n "$CSRF"
curl --noproxy '*' -fsS -X POST -b "$TMP_DIR/cookies" -H 'content-type: application/json' -H "x-pibot-csrf: $CSRF" \
  -d '{"currentPassword":"","newPassword":"smoke-password-123"}' \
  "http://127.0.0.1:$CLI_PORT/api/v1/auth/password" >/dev/null
HOME="$CLI_HOME" "$CLI_DIR/node_modules/.bin/badbot" --help >"$TMP_DIR/help.log"
grep -q -- '--demo' "$TMP_DIR/help.log"
if HOME="$CLI_HOME" "$CLI_DIR/node_modules/.bin/badbot" --port nope >"$TMP_DIR/bad-arg.log" 2>&1; then
  echo "invalid --port unexpectedly succeeded" >&2
  exit 1
fi
grep -q '端口必须是 1 到 65535 之间的整数' "$TMP_DIR/bad-arg.log"
kill -INT "$CLI_PID"
wait "$CLI_PID" || true
CLI_PID=""
test ! -e "$CLI_DATA_DIR/pibot.lock"

echo "== Docker and compose =="
(cd "$ROOT_DIR" && docker build --tag "$PIBOT_IMAGE" .)
docker compose -p "$COMPOSE_PROJECT" up -d
wait_health "http://127.0.0.1:$COMPOSE_PORT" "$TMP_DIR/docker-health.json"
docker compose -p "$COMPOSE_PROJECT" exec -T pibot sh -c 'test "$(id -u)" = 1000'
docker compose -p "$COMPOSE_PROJECT" exec -T pibot sh -c 'printf persisted > /data/smoke-marker'
docker compose -p "$COMPOSE_PROJECT" restart pibot >/dev/null
wait_health "http://127.0.0.1:$COMPOSE_PORT" "$TMP_DIR/docker-health-restart.json"
docker compose -p "$COMPOSE_PROJECT" exec -T pibot sh -c 'test "$(cat /data/smoke-marker)" = persisted'
STOP_STARTED="$(date +%s)"
docker compose -p "$COMPOSE_PROJECT" stop --timeout 10 pibot >/dev/null
STOP_SECONDS=$(( $(date +%s) - STOP_STARTED ))
test "$STOP_SECONDS" -le 10
docker compose -p "$COMPOSE_PROJECT" up -d
wait_health "http://127.0.0.1:$COMPOSE_PORT" "$TMP_DIR/docker-health-after-stop.json"

echo "== Backup and restore =="
docker compose -p "$COMPOSE_PROJECT" exec -T pibot node packages/server/dist/admin.js backup /tmp/pibot-smoke-backup.tgz
docker compose -p "$COMPOSE_PROJECT" cp pibot:/tmp/pibot-smoke-backup.tgz "$HOST_BACKUP"
if docker compose -p "$COMPOSE_PROJECT" exec -T pibot node packages/server/dist/admin.js restore /tmp/pibot-smoke-backup.tgz; then
  echo "restore unexpectedly succeeded while the service was running" >&2
  exit 1
fi
docker compose -p "$COMPOSE_PROJECT" down >/dev/null
docker compose -p "$COMPOSE_PROJECT" run --rm -T -e PIBOT_DATA_DIR=/data/restore \
  -v "$HOST_BACKUP:/tmp/pibot-smoke-backup.tgz:ro" pibot \
  node packages/server/dist/admin.js restore /tmp/pibot-smoke-backup.tgz
docker compose -p "$COMPOSE_PROJECT" run --rm -T -e PIBOT_DATA_DIR=/data/restore \
  -v "$HOST_BACKUP:/tmp/pibot-smoke-backup.tgz:ro" pibot \
  node packages/server/dist/admin.js status
docker compose -p "$COMPOSE_PROJECT" run -d --name "$RESTORED_NAME" -p "127.0.0.1:$RESTORED_PORT:8787" \
  -e PIBOT_DATA_DIR=/data/restore -e PIBOT_HOST=0.0.0.0 pibot node packages/server/dist/main.js >/dev/null
wait_health "http://127.0.0.1:$RESTORED_PORT" "$TMP_DIR/restored-health.json"

echo "smoke-install: passed"
