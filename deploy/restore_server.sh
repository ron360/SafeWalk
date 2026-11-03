#!/usr/bin/env bash
# 在主機上（deploy/ 目錄）：把 safewalk.dump 匯入正式資料庫。可重複執行，會覆蓋舊資料。
# 用法：bash restore_server.sh [safewalk.dump]
set -euo pipefail
# Windows Git Bash 會把 /tmp 之類的路徑改寫成 Windows 路徑，關掉（Linux 上無作用）
export MSYS_NO_PATHCONV=1
DUMP=${1:-safewalk.dump}
COMPOSE="docker compose -f docker-compose.prod.yml"
$COMPOSE up -d db
until $COMPOSE exec -T db pg_isready -U safewalk -d safewalk >/dev/null 2>&1; do sleep 2; done
$COMPOSE exec -T db psql -U safewalk -d safewalk -v ON_ERROR_STOP=1 \
  -c "CREATE EXTENSION IF NOT EXISTS postgis; CREATE EXTENSION IF NOT EXISTS pgrouting;"
$COMPOSE exec -T db pg_restore -U safewalk -d safewalk --clean --if-exists --no-owner < "$DUMP"
$COMPOSE exec -T db psql -U safewalk -d safewalk -c \
  "SELECT 'edges', count(*) FROM routing.edges UNION ALL SELECT 'places', count(*) FROM opendata.places;"
