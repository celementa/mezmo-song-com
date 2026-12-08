#!/usr/bin/env bash
# Бесплатный сквозной тест Mezmo: заглушки ЮKassa/Kie.ai/OpenRouter + настоящий
# Go-сервер + SQLite на диске. Реальные деньги и токены генерации не тратятся.
#
#   scripts/e2e-stand.sh
#   STATUS_INGEST_URL=https://webbuddies.ru STATUS_INGEST_TOKEN=... scripts/e2e-stand.sh
#   E2E_SMTP=1 scripts/e2e-stand.sh   # если рядом поднят mailpit на :1025
#
# Логи: data/e2e/server.log, data/e2e/stubs.log. Каталог data/ в .gitignore.

set -euo pipefail
cd "$(dirname "$0")/.."

E2E_DIR="data/e2e"
GO_PORT="${E2E_GO_PORT:-8090}"
STUBS_PORT="${E2E_STUBS_PORT:-9099}"
STATUS_TOKEN="${E2E_STATUS_TOKEN:-stand-status-token}"
SERVER_PID=""
STUBS_PID=""

cleanup() {
  [[ -n "$SERVER_PID" ]] && kill "$SERVER_PID" 2>/dev/null || true
  [[ -n "$STUBS_PID" ]] && kill "$STUBS_PID" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT

port_busy() { lsof -ti "tcp:$1" -sTCP:LISTEN >/dev/null 2>&1; }

for p in "$GO_PORT" "$STUBS_PORT"; do
  if port_busy "$p"; then
    echo "✗ порт $p занят — останови процесс или задай E2E_GO_PORT/E2E_STUBS_PORT" >&2
    exit 1
  fi
done

mkdir -p "$E2E_DIR"
rm -rf "$E2E_DIR/mezmo.db" "$E2E_DIR/mezmo.db-"* "$E2E_DIR/audio" "$E2E_DIR/server.log" "$E2E_DIR/stubs.log"
mkdir -p "$E2E_DIR/audio"

echo "· собираю сервер"
GOTOOLCHAIN="${GOTOOLCHAIN:-local}" go build -o "$E2E_DIR/server" ./cmd/server

echo "· запускаю заглушки ЮKassa/Kie/OpenRouter на :$STUBS_PORT"
STUBS_PORT="$STUBS_PORT" \
STAND_APP_URL="http://127.0.0.1:$GO_PORT" \
STUBS_SELF_URL="http://127.0.0.1:$STUBS_PORT" \
STUBS_SAMPLE_FILE="frontend/public/audio/sample-maxim.mp3" \
node scripts/stand-stubs.mjs > "$E2E_DIR/stubs.log" 2>&1 &
STUBS_PID=$!

for _ in $(seq 1 40); do
  if curl -sf -o /dev/null "http://127.0.0.1:$STUBS_PORT/health"; then break; fi
  sleep 0.25
done
curl -sf -o /dev/null "http://127.0.0.1:$STUBS_PORT/health" || {
  echo "✗ заглушки не поднялись, смотри $E2E_DIR/stubs.log" >&2
  exit 1
}

smtp_host=""
smtp_port="1025"
if [[ "${E2E_SMTP:-0}" == "1" ]]; then
  smtp_host="localhost"
  echo "· SMTP: mailpit на localhost:1025"
else
  echo "· SMTP выключен (E2E_SMTP=1 — проверить письма через mailpit)"
fi

echo "· запускаю Go-сервер на :$GO_PORT"
DOTENV_SKIP=1 \
PORT="$GO_PORT" \
DATABASE_PATH="$E2E_DIR/mezmo.db" \
AUDIO_DIR="$E2E_DIR/audio" \
PUBLIC_APP_URL="http://127.0.0.1:$GO_PORT" \
STATIC_DIR="frontend/dist" \
WEBHOOK_SECRET="stand-webhook-secret" \
ADMIN_USER="admin" ADMIN_PASS="admin" \
STATUS_TOKEN="$STATUS_TOKEN" \
YOOKASSA_SHOP_ID="stub-shop" \
YOOKASSA_SECRET_KEY="stub-secret" \
YOOKASSA_API_BASE="http://127.0.0.1:$STUBS_PORT" \
KIE_API_KEY="stub-kie" \
KIE_API_BASE="http://127.0.0.1:$STUBS_PORT" \
OPENROUTER_API_KEY="stub-openrouter" \
OPENROUTER_MODEL="stub/local" \
OPENROUTER_API_BASE="http://127.0.0.1:$STUBS_PORT" \
AUDIO_ALLOW_PRIVATE=1 \
AUDIO_ALLOWED_HOSTS="127.0.0.1,localhost" \
SMTP_HOST="$smtp_host" \
SMTP_PORT="$smtp_port" \
"$E2E_DIR/server" > "$E2E_DIR/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 80); do
  if curl -sf -o /dev/null "http://127.0.0.1:$GO_PORT/api/public/settings"; then break; fi
  sleep 0.25
done
curl -sf -o /dev/null "http://127.0.0.1:$GO_PORT/api/public/settings" || {
  echo "✗ сервер не поднялся, смотри $E2E_DIR/server.log" >&2
  tail -40 "$E2E_DIR/server.log" >&2 || true
  exit 1
}

set +e
STAND_APP_URL="http://127.0.0.1:$GO_PORT" \
STUBS_SELF_URL="http://127.0.0.1:$STUBS_PORT" \
STATUS_TOKEN="$STATUS_TOKEN" \
STATUS_PROJECT="mezmo-song-com" \
node scripts/e2e-flow.mjs
code=$?
set -e

if [[ $code -ne 0 ]]; then
  echo "— последние строки server.log:" >&2
  tail -40 "$E2E_DIR/server.log" >&2 || true
  echo "— последние строки stubs.log:" >&2
  tail -20 "$E2E_DIR/stubs.log" >&2 || true
fi

exit $code
