#!/usr/bin/env bash
# 把本機資料庫（opendata、routing）匯入 Supabase。可重複執行，會覆蓋舊資料。
# 連線字串放在專案根目錄 .env：SUPABASE_DB_URL=postgresql://...（Supabase 的 Session pooler 連線字串）
# 用法（專案根目錄，Git Bash）：bash deploy/supabase_import.sh
set -euo pipefail
# Windows Git Bash 會把 /tmp 之類的路徑改寫成 Windows 路徑，關掉（Linux 上無作用）
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

URL=$(grep -E '^SUPABASE_DB_URL=' .env 2>/dev/null | cut -d= -f2- | tr -d '\r' || true)
[ -n "$URL" ] || { echo "請先在專案根目錄的 .env 加上 SUPABASE_DB_URL=..."; exit 1; }
case "$URL" in *sslmode=*) ;; *\?*) URL="$URL&sslmode=require" ;; *) URL="$URL?sslmode=require" ;; esac

bash deploy/dump_local.sh deploy/safewalk.dump

# 用 PostgreSQL 17 的用戶端工具連到 Supabase（本機不需要另外安裝 psql）
HOSTDIR=$(pwd -W 2>/dev/null || pwd)/deploy
docker run --rm -e DBURL="$URL" -v "$HOSTDIR:/d" postgres:17 sh -c '
  set -e
  # PostGIS 與 pgRouting 裝在 public schema，匯出檔裡的 geometry 型別與 pgr_dijkstra 才找得到
  psql "$DBURL" -v ON_ERROR_STOP=1 -q -c "CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public; CREATE EXTENSION IF NOT EXISTS pgrouting WITH SCHEMA public;"
  # 版本差異造成的個別警告不影響資料，匯入完再核對筆數
  pg_restore -d "$DBURL" --clean --if-exists --no-owner --no-privileges /d/safewalk.dump || echo "（pg_restore 有警告，請看下方筆數是否正確）"
  psql "$DBURL" -c "SELECT '"'"'routing.edges'"'"' AS 資料表, count(*) FROM routing.edges
                    UNION ALL SELECT '"'"'opendata.places'"'"', count(*) FROM opendata.places
                    UNION ALL SELECT '"'"'opendata.stores'"'"', count(*) FROM opendata.stores"
'
echo "完成。正確筆數：routing.edges 118495、opendata.places 56947、opendata.stores 1707"
