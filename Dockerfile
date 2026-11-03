# SafeWalk 後端＋網頁前端（正式部署用）。資料庫另外由 pgrouting 映像提供。
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 TZ=Asia/Taipei
WORKDIR /srv

COPY backend/requirements.txt backend/requirements.txt
RUN pip install --no-cache-dir -r backend/requirements.txt

# main.py 以 ../web 找前端檔案，目錄結構要與專案相同
COPY backend/app backend/app
COPY web web

RUN useradd --system --no-create-home safewalk
USER safewalk
WORKDIR /srv/backend
EXPOSE 8000
# 在 Caddy 後面：信任代理傳來的 X-Forwarded-* 標頭
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "2", "--proxy-headers", "--forwarded-allow-ips", "*"]
