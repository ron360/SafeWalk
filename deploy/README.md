# SafeWalk 部署

架構：Caddy（HTTPS 憑證）→ FastAPI 後端（含網頁前端）→ PostGIS／pgRouting。
三個服務都在 `docker-compose.prod.yml`，資料庫不對外開放。

```
deploy/
  docker-compose.prod.yml   正式環境服務
  Caddyfile                 網域與反向代理
  .env.example              設定範本（複製成 .env 填值，.env 不進 git）
  dump_local.sh             在開發電腦匯出資料庫
  restore_server.sh         在主機匯入資料庫
```

## A. 臨時通道（在這台電腦用手機實測）

不用主機和網域，Cloudflare 會給一個 `https://xxxx.trycloudflare.com` 網址。電腦要開著，網址每次重開都會變。

```bash
# 專案根目錄（Git Bash）。deploy/.env 用測試值：DOMAIN=localhost、HTTP_PORT=8080、HTTPS_PORT=8443
bash deploy/dump_local.sh deploy/safewalk.dump
cd deploy && bash restore_server.sh && docker compose -f docker-compose.prod.yml up -d --build
docker run -d --name safewalk-tunnel --network deploy_default cloudflare/cloudflared:latest tunnel --no-autoupdate --url http://api:8000
docker logs safewalk-tunnel 2>&1 | grep trycloudflare.com      # 取得網址
```

停止：`docker rm -f safewalk-tunnel`、`docker compose -f docker-compose.prod.yml down`（加 `-v` 會連測試資料庫一起刪除）。

## B. 正式上線（雲端主機）

### 1. 準備（需要你自己操作的部分）
- 租一台 Linux 主機：Ubuntu 24.04、2 vCPU、4 GB RAM、30 GB 硬碟就夠（資料庫約 200 MB）。
- 防火牆開放 TCP 80、443（以及 UDP 443）。
- 網域：DNS 新增一筆 A 紀錄指向主機 IP，例如 `safewalk.example.tw`。沒有網域也可以先用 DuckDNS 等免費子網域。

### 2. 主機設定
```bash
curl -fsSL https://get.docker.com | sh          # 安裝 Docker
git clone https://github.com/ron360/SafeWalk.git && cd SafeWalk/deploy
cp .env.example .env && nano .env               # 填 DOMAIN 與 24 字以上英數字的 POSTGRES_PASSWORD
```

### 3. 搬資料庫
開發電腦：
```bash
bash deploy/dump_local.sh deploy/safewalk.dump
scp deploy/safewalk.dump 使用者@主機IP:~/SafeWalk/deploy/
```
主機：
```bash
cd ~/SafeWalk/deploy && bash restore_server.sh
docker compose -f docker-compose.prod.yml up -d --build
```
打開 `https://你的網域/app/`。第一次啟動 Caddy 需要約 30 秒申請憑證。

### 4. 之後的更新
- 程式更新：開發電腦 push 到 GitHub → 主機 `git pull && docker compose -f docker-compose.prod.yml up -d --build`。
- 資料更新（重跑 etl 後）：開發電腦再跑一次 `dump_local.sh`、複製到主機、`bash restore_server.sh`（會覆蓋 opendata、routing 兩個 schema，不影響之後新增的使用者資料表）。
- 備份：`docker compose -f docker-compose.prod.yml exec -T db pg_dump -U safewalk -Fc safewalk > backup.dump`。
