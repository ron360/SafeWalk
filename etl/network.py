"""第四步：建立步行路網，並把開放資料空間連結到每個路段，形成路段通學風險特徵。

輸出：
- PostGIS routing.edges     路段（含 source/target 供 pgRouting 使用）與各項特徵
- PostGIS routing.nodes     路口（號誌、行穿線、是否為大路口）
- PostGIS routing.accident_hotspots  事故熱點（推薦理由用）

這裡只計算「特徵」；特徵如何加權成風險、三種模式怎麼取捨，
在後端查詢時決定（backend/app/risk.py），調整權重不需重跑本腳本。

執行：.venv/Scripts/python etl/network.py
"""
import geopandas as gpd
import numpy as np
import osmnx as ox
import pandas as pd
from sqlalchemy import create_engine, text

from common import CACHE, DATABASE_URL, GPKG, TWD97, WGS84, osmnx_call

SCHEMA = "routing"

# 空間連結距離（公尺）
ACCIDENT_RADIUS = 20
LIGHT_RADIUS = 20
CCTV_RADIUS = 50
SPOT_RADIUS = 50
SIDEWALK_RADIUS = 6
SIGNAL_RADIUS = 35
CROSSWALK_RADIUS = 15
CONSTRUCTION_RADIUS = 10

# 事故熱點：40 m 方格內 ≥ 6 件事故（A1 以 5 件計）
HOTSPOT_CELL = 40
HOTSPOT_MIN = 6
A1_WEIGHT = 5

# 道路等級 → 與車流的暴露程度（0 = 行人專用）
TRAFFIC_EXPOSURE = {
    "footway": 0.0, "pedestrian": 0.0, "path": 0.0, "steps": 0.0, "corridor": 0.0, "track": 0.1,
    "living_street": 0.2, "service": 0.3, "residential": 0.3, "unclassified": 0.4,
    "tertiary": 0.6, "tertiary_link": 0.6, "secondary": 0.8, "secondary_link": 0.8,
    "primary": 1.0, "primary_link": 1.0, "trunk": 1.0, "trunk_link": 1.0,
}
MAJOR_ROADS = {"tertiary", "secondary", "primary", "trunk"}
PEDESTRIAN_ONLY = {"footway", "pedestrian", "path", "steps", "corridor"}


def first(v):
    """osmnx 合併路段後屬性可能是 list，取第一個。"""
    return v[0] if isinstance(v, list) else v


def load_graph():
    path = CACHE / "taipei_walk.graphml"
    if path.exists():
        G = ox.load_graphml(path)
    else:
        G = osmnx_call(ox.graph_from_place, "臺北市, 臺灣", network_type="walk")
        ox.save_graphml(G, path)
    # 步行沒有方向性；保留最短的平行路段
    return ox.convert.to_undirected(G)


def layer(name):
    return gpd.read_file(GPKG, layer=name).to_crs(TWD97)


def count_within(edges, points, radius, weight=None):
    """每個路段 radius 公尺內的點數（或權重和）。"""
    buf = gpd.GeoDataFrame(geometry=edges.geometry.buffer(radius), index=edges.index.rename(None))
    j = gpd.sjoin(points, buf, predicate="within")
    s = j.groupby("index_right")[weight].sum() if weight else j.groupby("index_right").size()
    return s.reindex(edges.index, fill_value=0)


def covered_fraction(edges, polygons, radius):
    """路段長度中，落在 polygons 外擴 radius 範圍內的比例。"""
    area = polygons.buffer(radius).union_all()
    return (edges.geometry.intersection(area).length / edges.length.clip(lower=1)).clip(0, 1)


def accident_hotspots(accidents):
    a = accidents.copy()
    a["w"] = np.where(a["severity"] == 1, A1_WEIGHT, 1)
    a["cx"] = (a.geometry.x // HOTSPOT_CELL).astype(int)
    a["cy"] = (a.geometry.y // HOTSPOT_CELL).astype(int)
    g = a.groupby(["cx", "cy"]).agg(weight=("w", "sum"), n=("w", "size"),
                                    x=("geometry", lambda s: s.x.mean()),
                                    y=("geometry", lambda s: s.y.mean())).reset_index()
    g = g[g["weight"] >= HOTSPOT_MIN].reset_index(drop=True)
    g["hotspot_id"] = g.index + 1
    return gpd.GeoDataFrame(g[["hotspot_id", "n", "weight"]],
                            geometry=gpd.points_from_xy(g.x, g.y), crs=TWD97)


def build():
    G = load_graph()
    nodes, edges = ox.graph_to_gdfs(G)
    nodes, edges = nodes.to_crs(TWD97), edges.to_crs(TWD97)
    edges = edges.reset_index()
    print(f"路網：{len(nodes):,} 路口、{len(edges):,} 路段")

    e = pd.DataFrame({"source": edges["u"], "target": edges["v"], "osmid": edges["osmid"].map(first)})
    e["name"] = edges.get("name", pd.Series(index=edges.index)).map(first)
    e["highway"] = edges["highway"].map(first)
    e["length_m"] = edges.length.round(1)
    e["traffic_exposure"] = e["highway"].map(TRAFFIC_EXPOSURE).fillna(0.3)
    e["pedestrian_only"] = e["highway"].isin(PEDESTRIAN_ONLY)

    # 人行空間：交工處標線型人行道、OSM sidewalk 標記、或本身就是行人專用路
    painted = covered_fraction(edges, layer("sidewalks"), SIDEWALK_RADIUS)
    osm_sidewalk = edges.get("sidewalk", pd.Series(index=edges.index)).map(first) \
        .isin(["both", "left", "right", "separate", "yes"])
    e["sidewalk_cover"] = np.maximum(painted, (osm_sidewalk | e["pedestrian_only"]).astype(float)).round(2)

    acc = layer("accidents")
    acc["w"] = np.where(acc["severity"] == 1, A1_WEIGHT, 1)
    e["accident_w"] = count_within(edges, acc, ACCIDENT_RADIUS, "w")
    hotspots = accident_hotspots(acc)
    e["hotspot_n"] = count_within(edges, hotspots, ACCIDENT_RADIUS)

    lights = layer("streetlights")
    e["light_n"] = count_within(edges, lights, LIGHT_RADIUS, "quantity")
    e["cctv_n"] = count_within(edges, layer("cctv"), CCTV_RADIUS)
    e["police_n"] = count_within(edges, layer("police"), SPOT_RADIUS)
    e["store_n"] = count_within(edges, layer("stores"), SPOT_RADIUS)

    construction = layer("construction")
    e["construction"] = covered_fraction(edges, construction, CONSTRUCTION_RADIUS).gt(0)
    e["women_child_zone"] = covered_fraction(edges, layer("women_child_zones"), 0).gt(0)

    # 路口：大路口是否有號誌、行穿線
    n = pd.DataFrame(index=nodes.index)
    n["degree"] = pd.Series(dict(G.degree()))
    major = e[e["highway"].isin(MAJOR_ROADS)]
    n["major"] = n.index.isin(pd.concat([major["source"], major["target"]]).unique()) & (n["degree"] >= 3)
    nodes_g = gpd.GeoDataFrame(n, geometry=nodes.geometry)
    n["signalized"] = count_within(nodes_g, layer("signals"), SIGNAL_RADIUS).gt(0)
    n["crosswalk"] = count_within(nodes_g, layer("crosswalks").representative_point().to_frame("geometry")
                                  .set_geometry("geometry"), CROSSWALK_RADIUS).gt(0)
    n["unsafe_crossing"] = n["major"] & ~n["signalized"] & ~n["crosswalk"]

    # 路段兩端的危險穿越數，攤到路段上（每個端點算 0.5，進出各分一半）
    unsafe = n["unsafe_crossing"].astype(float) * 0.5
    e["unsafe_crossing"] = e["source"].map(unsafe).fillna(0) + e["target"].map(unsafe).fillna(0)

    edges_out = gpd.GeoDataFrame(e, geometry=edges.geometry.values, crs=TWD97).to_crs(WGS84)
    edges_out.insert(0, "id", np.arange(1, len(edges_out) + 1))
    nodes_out = gpd.GeoDataFrame(n.reset_index(names="id"), geometry=nodes.geometry.values, crs=TWD97).to_crs(WGS84)
    return edges_out, nodes_out, hotspots.to_crs(WGS84)


def main():
    edges, nodes, hotspots = build()
    engine = create_engine(DATABASE_URL)
    with engine.begin() as conn:
        conn.execute(text(f"CREATE SCHEMA IF NOT EXISTS {SCHEMA}"))
    for name, gdf in (("edges", edges), ("nodes", nodes), ("accident_hotspots", hotspots)):
        gdf.rename_geometry("geom").to_postgis(name, engine, schema=SCHEMA, if_exists="replace", index=False)
    with engine.begin() as conn:
        conn.execute(text(f"ALTER TABLE {SCHEMA}.edges ADD PRIMARY KEY (id)"))
        conn.execute(text(f"CREATE INDEX ON {SCHEMA}.edges (source)"))
        conn.execute(text(f"CREATE INDEX ON {SCHEMA}.edges (target)"))
        conn.execute(text(f"ALTER TABLE {SCHEMA}.nodes ADD PRIMARY KEY (id)"))

    print(f"edges {len(edges):,}、nodes {len(nodes):,}、事故熱點 {len(hotspots):,}")
    cols = ["sidewalk_cover", "accident_w", "hotspot_n", "light_n", "cctv_n", "store_n", "police_n"]
    print(edges[cols].describe(percentiles=[.5, .9, .99]).round(2).to_string())
    print("施工路段", edges["construction"].sum(), "婦幼區路段", edges["women_child_zone"].sum(),
          "危險穿越路口", int(nodes["unsafe_crossing"].sum()), "/ 大路口", int(nodes["major"].sum()),
          "（號誌 ", int((nodes["major"] & nodes["signalized"]).sum()), "）")


if __name__ == "__main__":
    main()
