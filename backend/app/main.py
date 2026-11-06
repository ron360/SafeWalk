"""SafeWalk 後端 API。

啟動：cd backend && ../.venv/Scripts/python -m uvicorn app.main:app --reload
文件：http://localhost:8000/docs
前端原型：http://localhost:8000/app/
"""
import re
from datetime import datetime
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles

from .address import address_label, parse_partial
from .daylight import is_night
from .explain import explain
from pydantic import BaseModel, Field

from .risk import MODE_LABELS
from .routing import connect, corridor, plan_all

app = FastAPI(title="SafeWalk API", version="0.1.0")
app.add_middleware(GZipMiddleware, minimum_size=1000)  # 路網、路線 JSON 壓縮後約剩 1/5
WEB = Path(__file__).resolve().parents[2] / "web"


@app.get("/routes")
def routes(from_lat: float, from_lon: float, to_lat: float, to_lon: float,
           depart_at: datetime | None = Query(None, description="預計出發時間；不帶時區視為臺北時間，不指定則為現在"),
           night: bool | None = Query(None, description="強制指定日夜；不指定時依出發時間與當日日出日落判斷")):
    """回傳最快、平衡、通學友善三種路線，各附推薦理由。"""
    night = is_night(depart_at) if night is None else night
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


class CorridorIn(BaseModel):
    coords: list[tuple[float, float]] = Field(..., min_length=2, max_length=5000, description="路線座標 [[lon, lat], …]")
    mode: Literal["fastest", "balanced", "friendly"] = "friendly"
    night: bool = False
    lam: float = Field(0, ge=0, le=10, description="原路線使用的 λ")
    radius_m: int = Field(300, ge=50, le=500)


@app.post("/corridor")
def corridor_api(body: CorridorIn):
    """離線導航用：路線周圍 radius_m 內的路網（含與原路線相同的成本）、事故熱點、超商、派出所。
    開始導航時下載存在手機，導航途中斷線又偏離路線時，前端用它自行重新規劃。"""
    with connect() as conn:
        return corridor(conn, [list(c) for c in body.coords], body.mode, body.night, body.lam, body.radius_m)


@app.get("/safe-spots")
def safe_spots(lat: float, lon: float, radius_m: int = Query(500, le=2000),
               kind: Literal["police", "store"] | None = None, limit: int = Query(30, ge=1, le=500)):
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
      AND (%(kind)s::text IS NULL OR kind = %(kind)s)
    ORDER BY distance_m LIMIT %(limit)s
    """
    with connect() as conn:
        return conn.execute(sql, {"lat": lat, "lon": lon, "r": radius_m, "kind": kind, "limit": limit}).fetchall()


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
    SELECT * FROM (
        SELECT DISTINCT ON (s.name) s.name, s.level, s.address, ST_X(s.geom) AS lon, ST_Y(s.geom) AS lat,
               ST_AsGeoJSON(f.geom, 6)::json AS geofence
        FROM opendata.schools s JOIN opendata.school_geofences f USING (name)
        WHERE s.name LIKE %(q)s ORDER BY s.name
    ) t ORDER BY length(name), name LIMIT 20
    """
    with connect() as conn:
        return conn.execute(sql, {"q": f"%{q}%"}).fetchall()


PLACE_SQL = """
SELECT p.name, p.kind, p.address, ST_X(p.geom) AS lon, ST_Y(p.geom) AS lat,
       (SELECT ST_AsGeoJSON(f.geom, 6)::json FROM opendata.school_geofences f
         WHERE p.kind = 'school' AND f.name = p.name LIMIT 1) AS geofence
FROM opendata.places p
"""


@app.get("/places")
def places(q: str = Query(..., min_length=1), lat: float | None = None, lon: float | None = None,
           limit: int = Query(15, le=50)):
    """搜尋臺北市地點：地址（可只寫到路、巷、弄）、學校、捷運站、地標、商店。
    帶 lat/lon 時，同樣符合的結果以距離近的優先。"""
    q = q.strip()
    out = []
    with connect() as conn:
        a = parse_partial(q)
        if a:
            out += address_results(conn, a)
        key = normalize(q)
        near = "ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326)" if lat is not None and lon is not None else None
        out += conn.execute(PLACE_SQL + f"""
            WHERE p.search LIKE '%%' || %(q)s || '%%'
            ORDER BY (p.search = %(q)s) DESC, (p.search LIKE %(q)s || '%%') DESC, p.rank,
                     {f"p.geom <-> {near}," if near else ""} length(p.name)
            LIMIT %(limit)s""", {"q": key, "lat": lat, "lon": lon, "limit": limit}).fetchall()
    seen, results = set(), []
    for r in out:
        k = (r["name"], round(r["lon"], 4), round(r["lat"], 4))
        if k not in seen:
            seen.add(k)
            results.append(r)
    return results[:limit]


def address_results(conn, a):
    """地址查詢：有門牌號碼就查門牌（查不到就找同一條路最接近的號碼），否則回傳路、巷、弄的代表點。"""
    road_q = {"road": a["road"], "lane": a["lane"] or 0, "alley": a["alley"] or 0, "district": a["district"]}
    if a["no"]:
        row = conn.execute("""
            SELECT district, road, lane, alley, no, sub, ST_X(geom) AS lon, ST_Y(geom) AS lat FROM opendata.addresses
            WHERE road = %(road)s AND lane = %(lane)s AND alley = %(alley)s
              AND (%(district)s::text IS NULL OR district = %(district)s)
            ORDER BY (no %% 2 <> %(no)s %% 2), abs(no - %(no)s), (sub <> %(sub)s), sub LIMIT 1""",
                           {**road_q, "no": a["no"], "sub": a["sub"] or 0}).fetchone()
        if row and abs(row["no"] - a["no"]) <= 20:
            exact = row["no"] == a["no"]
            label = address_label(None, row["road"], row["lane"], row["alley"], a["no"], a["sub"] if exact else None)
            return [{"name": label + ("" if exact else "附近"), "kind": "address", "address": row["district"],
                     "lon": row["lon"], "lat": row["lat"], "geofence": None}]
    return conn.execute(PLACE_SQL + """
        WHERE p.kind = 'road' AND p.name = %(name)s AND (%(district)s::text IS NULL OR p.address = %(district)s)""",
                        {"name": address_label(None, a["road"], a["lane"], a["alley"]), "district": a["district"]}).fetchall()


@app.get("/reverse")
def reverse(lat: float, lon: float):
    """地圖上點選的位置 → 學校（在校園圍籬內）或最近的門牌。
    不在臺北市行政界線內時回傳 outside=true（路網與安全資料只有臺北市）。"""
    pt = {"lat": lat, "lon": lon}
    with connect() as conn:
        inside = conn.execute("""
            SELECT bool_or(ST_Contains(geom, ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326))) AS inside
            FROM opendata.taipei_boundary""", pt).fetchone()["inside"]
        if not inside:
            return {"name": "臺北市以外", "kind": "point", "address": None, "lon": lon, "lat": lat, "geofence": None, "outside": True}
        school = conn.execute("""
            SELECT s.name, s.address, ST_X(s.geom) AS lon, ST_Y(s.geom) AS lat, ST_AsGeoJSON(f.geom, 6)::json AS geofence
            FROM opendata.school_geofences f JOIN opendata.schools s USING (name)
            WHERE ST_Contains(f.geom, ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326)) LIMIT 1""", pt).fetchone()
        if school:
            return {**school, "kind": "school"}
        a = conn.execute("""
            SELECT district, road, lane, alley, no, sub,
                   ST_Distance(geom::geography, ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326)::geography) AS d
            FROM opendata.addresses ORDER BY geom <-> ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326) LIMIT 1""", pt).fetchone()
    if a and a["d"] <= 80:
        name = address_label(None, a["road"], a["lane"], a["alley"], a["no"], a["sub"]) + "附近"
        return {"name": name, "kind": "address", "address": a["district"], "lon": lon, "lat": lat, "geofence": None}
    return {"name": "地圖上選的位置", "kind": "point", "address": None, "lon": lon, "lat": lat, "geofence": None}


def normalize(s):
    """與 etl/places.py 的 search 欄位相同：台→臺、去空白、英文小寫。"""
    return re.sub(r"\s+", "", s).replace("台", "臺").lower()


# 前端原型（web/）與後端同源提供，不需要另外處理 CORS
class WebFiles(StaticFiles):
    """前端檔案一律要求瀏覽器重新驗證（no-cache），更新後重新整理就生效。"""
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/app", WebFiles(directory=WEB, html=True), name="web")


@app.get("/", include_in_schema=False)
def index():
    return RedirectResponse("/app/")
