"""以 pgRouting 計算路線，並統計沿途的安全相關設施（推薦理由的依據）。"""
import json
import os

import psycopg
from psycopg.rows import dict_row

from .navigation import build_steps
from .risk import DAY, MODES, NIGHT, WALK_SPEED_M_PER_MIN, cost_sql, detour_limit_m, linear_risk_sql

DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://safewalk:safewalk_dev@localhost:5433/safewalk")

# 只取起訖點外擴約 1 km 範圍的路網計算，避免每次都載入全市
SEARCH_MARGIN_DEG = 0.01

NEAREST_NODE_SQL = """
SELECT id FROM routing.nodes
ORDER BY geom <-> ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326), id LIMIT 1
"""

# %(edges_sql)s 與 __RISK__ 由程式組出，只含數字與固定欄位名稱
ROUTE_SQL = """
WITH path AS (
    SELECT p.seq, p.node, p.edge FROM pgr_dijkstra(%(edges_sql)s, %(source)s, %(target)s, directed => false) p
),
seg AS (
    -- 路段幾何的方向不一定與 source→target 一致，改以「哪一端靠近出發節點」決定是否反轉
    SELECT path.seq, e.*,
           CASE WHEN ST_StartPoint(e.geom) <-> n.geom <= ST_EndPoint(e.geom) <-> n.geom
                THEN e.geom ELSE ST_Reverse(e.geom) END AS dgeom
    FROM path JOIN routing.edges e ON e.id = path.edge
              JOIN routing.nodes n ON n.id = path.node
),
route AS (
    SELECT ST_MakeLine(dgeom ORDER BY seq) AS geom,
           SUM(length_m) AS length_m,
           SUM(length_m * sidewalk_cover) / NULLIF(SUM(length_m), 0) AS sidewalk_share,
           SUM(length_m) FILTER (WHERE construction) AS construction_m,
           SUM(length_m * __RISK__) / NULLIF(SUM(length_m), 0) AS avg_risk,
           array_agg(id ORDER BY seq) AS edge_ids,
           -- 語音導航用：每段的路名與進出方位角（以行走方向計）
           json_agg(json_build_object(
               'name', name, 'highway', highway, 'length_m', length_m,
               'az_in', degrees(ST_Azimuth(ST_StartPoint(dgeom)::geography, ST_PointN(dgeom, 2)::geography)),
               'az_out', degrees(ST_Azimuth(ST_PointN(dgeom, ST_NPoints(dgeom) - 1)::geography,
                                            ST_EndPoint(dgeom)::geography)),
               'lon', ST_X(ST_StartPoint(dgeom)), 'lat', ST_Y(ST_StartPoint(dgeom))) ORDER BY seq) AS segments
    FROM seg
),
crossings AS (
    SELECT COUNT(*) FILTER (WHERE n.signalized) AS signalized,
           COUNT(*) FILTER (WHERE NOT n.signalized AND n.crosswalk) AS crosswalk_only,
           COUNT(*) FILTER (WHERE n.unsafe_crossing) AS unsafe
    FROM path JOIN routing.nodes n ON n.id = path.node
    WHERE n.major
)
SELECT
    route.length_m, route.sidewalk_share, COALESCE(route.construction_m, 0) AS construction_m,
    route.avg_risk, route.segments,
    ST_AsGeoJSON(route.geom, 6) AS geojson,
    crossings.signalized, crossings.crosswalk_only, crossings.unsafe AS unsafe_crossings,
    (SELECT json_agg(json_build_object('lon', ST_X(h.geom), 'lat', ST_Y(h.geom), 'n', h.n))
       FROM routing.accident_hotspots h
       WHERE h.geom && ST_Expand(route.geom, 0.0003)
         AND ST_DWithin(h.geom::geography, route.geom::geography, 20)) AS hotspot_points,
    (SELECT COUNT(*) FROM opendata.accidents a
       WHERE a.geom && ST_Expand(route.geom, 0.0003)
         AND ST_DWithin(a.geom::geography, route.geom::geography, 20)) AS accidents,
    (SELECT COALESCE(SUM(l.quantity), 0) FROM opendata.streetlights l
       WHERE l.geom && ST_Expand(route.geom, 0.0003)
         AND ST_DWithin(l.geom::geography, route.geom::geography, 20)) AS streetlights,
    (SELECT COUNT(*) FROM opendata.cctv c
       WHERE c.geom && ST_Expand(route.geom, 0.0006)
         AND ST_DWithin(c.geom::geography, route.geom::geography, 50)) AS cctv,
    (SELECT json_agg(json_build_object('brand', s.brand, 'name', s.name,
                                       'lon', ST_X(s.geom), 'lat', ST_Y(s.geom)))
       FROM opendata.stores s
       WHERE s.geom && ST_Expand(route.geom, 0.0006)
         AND ST_DWithin(s.geom::geography, route.geom::geography, 50)) AS stores,
    (SELECT json_agg(json_build_object('name', p.name, 'phone', p.phone,
                                       'lon', ST_X(p.geom), 'lat', ST_Y(p.geom)))
       FROM opendata.police p
       WHERE p.geom && ST_Expand(route.geom, 0.0012)
         AND ST_DWithin(p.geom::geography, route.geom::geography, 100)) AS police,
    (SELECT COUNT(*) FROM opendata.women_child_zones z WHERE ST_Intersects(z.geom, route.geom)) AS women_child_zones
FROM route, crossings
"""


def connect():
    return psycopg.connect(DATABASE_URL, row_factory=dict_row)


def nearest_node(conn, lon, lat):
    return conn.execute(NEAREST_NODE_SQL, {"lon": lon, "lat": lat}).fetchone()["id"]


LENGTH_SQL = """
SELECT SUM(e.length_m) AS length_m
FROM pgr_dijkstra(%(edges_sql)s, %(source)s, %(target)s, directed => false) p JOIN routing.edges e ON e.id = p.edge
"""


def edges_sql(mode, night, lam, start, end):
    minx, maxx = sorted((start[0], end[0]))
    miny, maxy = sorted((start[1], end[1]))
    m = SEARCH_MARGIN_DEG
    return (f"SELECT id, source, target, {cost_sql(mode, night, lam)} AS cost FROM routing.edges "
            f"WHERE geom && ST_MakeEnvelope({minx - m}, {miny - m}, {maxx + m}, {maxy + m}, 4326) "
            # 固定順序：成本相同的路線也每次選同一條
            f"ORDER BY id")


def plan(conn, start, end, mode, night=False, lam=None, nodes=None):
    """start / end 為 (lon, lat)。回傳路線幾何與沿途統計。"""
    lam = MODES[mode].lambdas[0] if lam is None else lam
    source, target = nodes or (nearest_node(conn, *start), nearest_node(conn, *end))
    sql = ROUTE_SQL.replace("__RISK__", linear_risk_sql(NIGHT if night else DAY))
    row = conn.execute(sql, {"edges_sql": edges_sql(mode, night, lam, start, end), "source": source, "target": target}).fetchone()
    if row is None or row["length_m"] is None:
        return None
    row["mode"] = mode
    row["lambda"] = lam
    row["minutes"] = round(row["length_m"] / WALK_SPEED_M_PER_MIN, 1)
    row["geometry"] = json.loads(row.pop("geojson"))
    row["stores"] = row["stores"] or []
    row["police"] = row["police"] or []
    row["hotspot_points"] = row["hotspot_points"] or []
    row["hotspots"] = len(row["hotspot_points"])
    row["safety_score"] = safety_score(row)
    row["steps"] = build_steps(row.pop("segments"))
    return row


def safety_score(r):
    """0~100 的安全指數，給使用者快速比較用：
    從 100 扣掉沿途平均線性風險（滿分風險扣 60），再依點狀風險逐項扣分。"""
    score = (100 - 60 * float(r["avg_risk"] or 0) - 5 * r["hotspots"] - 5 * r["unsafe_crossings"]
             - 3 * r["women_child_zones"])
    return max(0, min(100, round(score)))


def pick_lambda(conn, start, end, mode, night, nodes, limit_m):
    """依序試 λ（由大到小），回傳第一個繞路不超過上限的 λ；都超過就用最小的。"""
    lambdas = MODES[mode].lambdas
    for lam in lambdas[:-1]:
        row = conn.execute(LENGTH_SQL, {"edges_sql": edges_sql(mode, night, lam, start, end),
                                        "source": nodes[0], "target": nodes[1]}).fetchone()
        if row["length_m"] is not None and row["length_m"] <= limit_m:
            return lam
    return lambdas[-1]


# 離線導航：路線周圍的小範圍路網與沿線據點，前端存在手機，斷網時用來重新規劃
CORRIDOR_SQL = """
WITH line AS (SELECT ST_SetSRID(ST_GeomFromGeoJSON(%(line)s), 4326) AS g),
e AS (
    SELECT e.id, e.source, e.target, e.length_m, e.name, e.highway, e.geom, __COST__ AS cost
    FROM routing.edges e, line
    WHERE e.geom && ST_Expand(line.g, %(deg)s) AND ST_DWithin(e.geom::geography, line.g::geography, %(r)s)
)
SELECT
    (SELECT json_agg(json_build_object(
        's', source, 't', target, 'c', round(cost::numeric, 1), 'l', round(length_m::numeric, 1),
        'n', name, 'h', highway, 'g', ST_AsGeoJSON(geom, 6)::json -> 'coordinates') ORDER BY id) FROM e) AS edges,
    (SELECT json_object_agg(n.id, json_build_array(round(ST_X(n.geom)::numeric, 6), round(ST_Y(n.geom)::numeric, 6)))
       FROM routing.nodes n WHERE n.id IN (SELECT source FROM e UNION SELECT target FROM e)) AS nodes,
    (SELECT json_agg(json_build_object('lon', ST_X(h.geom), 'lat', ST_Y(h.geom), 'n', h.n))
       FROM routing.accident_hotspots h, line
       WHERE h.geom && ST_Expand(line.g, %(deg)s) AND ST_DWithin(h.geom::geography, line.g::geography, %(r)s)) AS hotspots,
    (SELECT json_agg(json_build_object('brand', s.brand, 'name', s.name, 'lon', ST_X(s.geom), 'lat', ST_Y(s.geom)))
       FROM opendata.stores s, line
       WHERE s.geom && ST_Expand(line.g, %(deg)s) AND ST_DWithin(s.geom::geography, line.g::geography, %(r)s)) AS stores,
    (SELECT json_agg(json_build_object('name', p.name, 'phone', p.phone, 'lon', ST_X(p.geom), 'lat', ST_Y(p.geom)))
       FROM opendata.police p, line
       WHERE p.geom && ST_Expand(line.g, %(deg)s) AND ST_DWithin(p.geom::geography, line.g::geography, %(r)s)) AS police
"""


def corridor(conn, coords, mode, night, lam, radius_m):
    """coords 為路線座標 [[lon, lat], …]；路段成本與原路線使用相同的模式與 λ，離線重算的結果才一致。"""
    sql = CORRIDOR_SQL.replace("__COST__", cost_sql(mode, night, lam))
    line = json.dumps({"type": "LineString", "coordinates": coords})
    row = conn.execute(sql, {"line": line, "r": radius_m, "deg": radius_m / 85000}).fetchone()
    return {k: row[k] or ([] if k != "nodes" else {}) for k in ("edges", "nodes", "hotspots", "stores", "police")}


def plan_all(conn, start, end, night=False):
    nodes = (nearest_node(conn, *start), nearest_node(conn, *end))
    fastest = plan(conn, start, end, "fastest", night, nodes=nodes)
    out = {"fastest": fastest}
    for mode in MODES:
        if mode == "fastest":
            continue
        if fastest is None:
            out[mode] = None
            continue
        lam = pick_lambda(conn, start, end, mode, night, nodes, detour_limit_m(mode, fastest["length_m"]))
        out[mode] = plan(conn, start, end, mode, night, lam, nodes)
    return out
