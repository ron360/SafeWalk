"""SafeWalk 後端 API。

啟動：cd backend && ../.venv/Scripts/python -m uvicorn app.main:app --reload
文件：http://localhost:8000/docs
"""
from datetime import datetime
from zoneinfo import ZoneInfo

from fastapi import FastAPI, HTTPException, Query

from .explain import explain
from .risk import MODE_LABELS
from .routing import connect, plan_all

TAIPEI = ZoneInfo("Asia/Taipei")
NIGHT_HOURS = (18, 6)  # 18:00 ~ 隔日 06:00 視為夜間

app = FastAPI(title="SafeWalk API", version="0.1.0")


def is_night(now=None):
    h = (now or datetime.now(TAIPEI)).hour
    return h >= NIGHT_HOURS[0] or h < NIGHT_HOURS[1]


@app.get("/routes")
def routes(from_lat: float, from_lon: float, to_lat: float, to_lon: float,
           night: bool | None = Query(None, description="不指定時依臺北時間自動判斷")):
    """回傳最快、平衡、通學友善三種路線，各附推薦理由。"""
    night = is_night() if night is None else night
    with connect() as conn:
        result = plan_all(conn, (from_lon, from_lat), (to_lon, to_lat), night)
    if result["fastest"] is None:
        raise HTTPException(404, "找不到可步行的路線")
    base = result["fastest"]
    return {
        "night": night,
        "routes": [{**r, "label": MODE_LABELS[mode], "explanation": explain(r, base)}
                   for mode, r in result.items() if r],
    }


@app.get("/safe-spots")
def safe_spots(lat: float, lon: float, radius_m: int = Query(500, le=2000)):
    """鄰近的派出所與 24 小時超商，依距離排序。"""
    sql = """
    SELECT kind, name, phone, ST_X(geom) AS lon, ST_Y(geom) AS lat,
           round(ST_Distance(geom::geography, pt::geography)) AS distance_m
    FROM (
        SELECT 'police' AS kind, name, phone, geom FROM opendata.police
        UNION ALL
        SELECT 'store', brand || COALESCE(' ' || branch, ''), NULL, geom FROM opendata.stores
    ) s, ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326) pt
    WHERE ST_DWithin(geom::geography, pt::geography, %(r)s)
    ORDER BY distance_m LIMIT 30
    """
    with connect() as conn:
        return conn.execute(sql, {"lat": lat, "lon": lon, "r": radius_m}).fetchall()


@app.get("/overlays")
def overlays(min_lon: float, min_lat: float, max_lon: float, max_lat: float):
    """地圖圖層：施工、事故熱點、婦幼安全警示區域（僅區域範圍）。"""
    env = "ST_MakeEnvelope(%(a)s, %(b)s, %(c)s, %(d)s, 4326)"
    params = {"a": min_lon, "b": min_lat, "c": max_lon, "d": max_lat}
    queries = {
        "construction": f"SELECT case_no, address, purpose, end_date, ST_AsGeoJSON(geom, 6)::json AS geometry "
                        f"FROM opendata.construction WHERE geom && {env}",
        "accident_hotspots": f"SELECT hotspot_id, n, ST_AsGeoJSON(geom, 6)::json AS geometry "
                             f"FROM routing.accident_hotspots WHERE geom && {env}",
        "women_child_zones": f"SELECT ST_AsGeoJSON(geom, 6)::json AS geometry "
                             f"FROM opendata.women_child_zones WHERE geom && {env}",
    }
    with connect() as conn:
        return {k: conn.execute(q, params).fetchall() for k, q in queries.items()}


@app.get("/schools")
def schools(q: str = Query(..., min_length=1)):
    """以校名搜尋學校，作為目的地。"""
    sql = """
    SELECT s.name, s.level, s.address, ST_X(s.geom) AS lon, ST_Y(s.geom) AS lat,
           ST_AsGeoJSON(f.geom, 6)::json AS geofence
    FROM opendata.schools s JOIN opendata.school_geofences f USING (name)
    WHERE s.name LIKE %(q)s ORDER BY length(s.name) LIMIT 20
    """
    with connect() as conn:
        return conn.execute(sql, {"q": f"%{q}%"}).fetchall()
