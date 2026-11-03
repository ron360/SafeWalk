#!/usr/bin/env bash
# 在開發電腦上：把本機 Docker 資料庫匯出成 safewalk.dump（自訂格式，已壓縮）。
# 用法（專案根目錄，Git Bash）：bash deploy/dump_local.sh
set -euo pipefail
# Windows Git Bash 會把 /tmp 之類的路徑改寫成 Windows 路徑，關掉（Linux 上無作用）
export MSYS_NO_PATHCONV=1
CONTAINER=${CONTAINER:-safewalk-db}
OUT=${1:-safewalk.dump}
# 只匯出 SafeWalk 自己的 schema（opendata、routing），extension 由目標資料庫建立
docker exec "$CONTAINER" pg_dump -U safewalk -d safewalk -Fc -n opendata -n routing -f /tmp/safewalk.dump
docker cp "$CONTAINER:/tmp/safewalk.dump" "$OUT"
docker exec "$CONTAINER" rm /tmp/safewalk.dump
ls -lh "$OUT"
echo "下一步：把 $OUT 複製到主機的 deploy/ 目錄，在主機上執行 bash restore_server.sh"
