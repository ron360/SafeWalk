"""以 pgRouting 計算路線，並統計沿途的安全相關設施（推薦理由的依據）。"""
import json
import os

import psycopg
from psycopg.rows import dict_row

from .risk import MODES, WALK_SPEED_M_PER_MIN, cost_sql

DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://safewalk:safewalk_dev@localhost:5433/safewalk")

# 只取起訖點外擴約 1 km 範圍的路網計算，避免每次都載入全市
SEARCH_MARGIN_DEG = 0.01

NEAREST_NODE_SQL = """
SELECT id FROM routing.nodes
ORDER BY geom <-> ST_SetSRID(ST_MakePoint(%(lon)s, %(lat)s), 4326) LIMIT 1
"""

# %(edges_sql)s 由程式組出，只含數字與固定欄位名稱
ROUTE_SQL = """
WITH path AS (
    SELECT p.seq, p.node, p.edge FROM pgr_dijkstra(%(edges_sql)s, %(source)s, %(target)s, directed => false) p
),
seg AS (
    SELECT path.seq, e.*,
           CASE WHEN e.source = path.node THEN e.geom ELSE ST_Reverse(e.geom) END AS dgeom
    FROM path JOIN routing.edges e ON e.id = path.edge
),
route AS (
    SELECT ST_MakeLine(dgeom ORDER BY seq) AS geom,
           SUM(length_m) AS length_m,
           SUM(length_m * sidewalk_cover) / NULLIF(SUM(length_m), 0) AS sidewalk_share,
           SUM(length_m) FILTER (WHERE construction) AS construction_m,
           array_agg(id ORDER BY seq) AS edge_ids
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
    ST_AsGeoJSON(route.geom, 6) AS geojson,
    crossings.signalized, crossings.crosswalk_only, crossings.unsafe AS unsafe_crossings,
    (SELECT COUNT(*) FROM routing.accident_hotspots h
       WHERE h.geom && ST_Expand(route.geom, 0.0003)
         AND ST_DWithin(h.geom::geography, route.geom::geography, 20)) AS hotspots,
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


def edges_sql(mode, night, start, end):
    minx, maxx = sorted((start[0], end[0]))
    miny, maxy = sorted((start[1], end[1]))
    m = SEARCH_MARGIN_DEG
    return (f"SELECT id, source, target, {cost_sql(mode, night)} AS cost FROM routing.edges "
            f"WHERE geom && ST_MakeEnvelope({minx - m}, {miny - m}, {maxx + m}, {maxy + m}, 4326)")


def plan(conn, start, end, mode, night=False):
    """start / end 為 (lon, lat)。回傳路線幾何與沿途統計。"""
    row = conn.execute(ROUTE_SQL, {
        "edges_sql": edges_sql(mode, night, start, end),
        "source": nearest_node(conn, *start),
        "target": nearest_node(conn, *end),
    }).fetchone()
    if row is None or row["length_m"] is None:
        return None
    row["mode"] = mode
    row["minutes"] = round(row["length_m"] / WALK_SPEED_M_PER_MIN, 1)
    row["geometry"] = json.loads(row.pop("geojson"))
    row["stores"] = row["stores"] or []
    row["police"] = row["police"] or []
    return row


def plan_all(conn, start, end, night=False):
    return {mode: plan(conn, start, end, mode, night) for mode in MODES}
