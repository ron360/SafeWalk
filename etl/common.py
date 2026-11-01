"""ETL 共用設定與工具。"""
import os
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
PROCESSED = ROOT / "data" / "processed"
CACHE = ROOT / "data" / "cache"
GPKG = PROCESSED / "safewalk.gpkg"

DATABASE_URL = os.environ.get(
    "DATABASE_URL", "postgresql+psycopg://safewalk:safewalk_dev@localhost:5433/safewalk")

WGS84 = "EPSG:4326"
TWD97 = "EPSG:3826"  # TWD97 / TM2 zone 121，公尺座標，空間運算一律用這個

# 臺北市範圍（含少許緩衝），用來剔除座標錯誤的資料
TAIPEI_BBOX = (121.45, 24.95, 121.67, 25.22)


def read_csv_auto(path: Path, **kwargs) -> pd.DataFrame:
    """政府資料編碼不一：先試 UTF-8(BOM)，失敗再用 CP950（Big5 延伸字集）。

    部分 Big5 檔案夾雜少量損壞位元組（例如事故資料的「匝道」），
    以替代字元處理，避免整份檔案無法讀取。
    """
    try:
        return pd.read_csv(path, encoding="utf-8-sig", **kwargs)
    except UnicodeDecodeError:
        return pd.read_csv(path, encoding="cp950", encoding_errors="replace", **kwargs)


def in_taipei(gdf):
    """只保留落在臺北市範圍內的點。輸入需為 WGS84。"""
    minx, miny, maxx, maxy = TAIPEI_BBOX
    return gdf.cx[minx:maxx, miny:maxy]


OVERPASS_MIRRORS = ["https://overpass-api.de/api", "https://overpass.private.coffee/api",
                    "https://overpass.kumi.systems/api"]


def osmnx_call(fn, *args, **kwargs):
    """呼叫 osmnx 下載函式。公用 Overpass 伺服器常滿載，失敗時輪流改用鏡像站並退避重試；
    下載結果快取在 data/cache/osmnx。"""
    import time

    import osmnx as ox
    ox.settings.cache_folder = str(CACHE / "osmnx")
    for attempt in range(6):
        ox.settings.overpass_url = OVERPASS_MIRRORS[attempt % len(OVERPASS_MIRRORS)]
        try:
            return fn(*args, **kwargs)
        except Exception as e:  # osmnx 對各種 HTTP 錯誤拋出不同例外
            print(f"  Overpass 失敗（{type(e).__name__}），{2 ** attempt} 秒後換站重試")
            time.sleep(2 ** attempt)
    raise RuntimeError("Overpass 多次重試仍失敗")


def roc_to_date(s: str):
    """民國日期 '113/01/24' → Timestamp；空值或格式錯誤回傳 NaT。"""
    try:
        y, m, d = str(s).strip().split("/")
        return pd.Timestamp(int(y) + 1911, int(m), int(d))
    except (ValueError, TypeError):
        return pd.NaT


def overpass(query, timeout=240):
    """送出 Overpass QL 查詢；鏡像站輪流重試（主站常因負載回 502/504）。回傳 elements。"""
    import time

    import requests
    attempts = OVERPASS_MIRRORS * 2
    for i, mirror in enumerate(attempts):
        try:
            r = requests.post(f"{mirror}/interpreter", data={"data": query}, timeout=timeout,
                              headers={"User-Agent": "SafeWalk-school-route-research/0.1"})
            r.raise_for_status()
            return r.json()["elements"]
        except requests.RequestException:
            if i == len(attempts) - 1:
                raise
            time.sleep(5)
