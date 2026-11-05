"""第六步：建立地點搜尋用的資料表，讓起訖點可以輸入臺北市任何地點、地址或路名。

- opendata.addresses  門牌（約 25 萬筆）：精確查門牌號碼
- opendata.taipei_boundary  臺北市行政界線，判斷地點是否在服務範圍內
- opendata.places     可搜尋的地點：
    road     街路段、巷、弄（取最接近中心的門牌當代表點）
    school   學校（附校園圍籬，由 opendata.schools 提供）
    station  捷運站、火車站
    poi      OSM 上有名稱的地點（公園、醫院、商店、地標、建築…）
    store / police  超商與派出所

不使用 Nominatim：它禁止邊打字邊查詢（autocomplete），也查不到臺灣門牌。
OSM 地點快取於 data/cache/osm_places.json，刪除即重新下載。
執行：.venv/Scripts/python etl/places.py（需先跑完 geocode.py 與 load_db.py）
"""
import json
import re

import geopandas as gpd
import pandas as pd
from sqlalchemy import create_engine, text

from common import CACHE, DATABASE_URL, TWD97, WGS84, osmnx_call, overpass
from doorplate import DoorplateIndex

OSM_CACHE = CACHE / "osm_places.json"
OSM_QUERY = """[out:json][timeout:240];
area["name"="臺北市"]["admin_level"="4"]->.t;
(
  nwr["name"]["amenity"](area.t); nwr["name"]["shop"](area.t); nwr["name"]["tourism"](area.t);
  nwr["name"]["leisure"](area.t); nwr["name"]["office"](area.t); nwr["name"]["healthcare"](area.t);
  nwr["name"]["historic"](area.t); nwr["name"]["building"](area.t); nwr["name"]["place"](area.t);
  nwr["name"]["railway"~"^(station|halt)$"](area.t); nwr["name"]["public_transport"="station"](area.t);
  nwr["name"]["landuse"~"^(recreation_ground|cemetery)$"](area.t);
);
out center tags;"""
# 排序：數字小的優先（同樣符合搜尋字串時）
RANK = {"school": 1, "station": 1, "road": 2, "landmark": 2, "poi": 3, "police": 3, "store": 4}
LANDMARK_KEYS = {"tourism", "historic", "leisure"}
# 太瑣碎或不適合當起訖點的類別
SKIP = {("amenity", "parking"), ("amenity", "parking_space"), ("amenity", "bench"), ("amenity", "waste_basket"),
        ("amenity", "toilets"), ("amenity", "bicycle_parking"), ("amenity", "vending_machine"), ("amenity", "atm"),
        ("place", "city"), ("place", "county"), ("place", "state"), ("place", "country")}


def osm_elements():
    if OSM_CACHE.exists():
        return json.loads(OSM_CACHE.read_text(encoding="utf-8"))
    els = overpass(OSM_QUERY, timeout=300)
    OSM_CACHE.write_text(json.dumps(els, ensure_ascii=False), encoding="utf-8")
    return els


def osm_places():
    rows = []
    for e in osm_elements():
        t = e.get("tags", {})
        name = t.get("name:zh") or t.get("name")
        if not name or any((k, t.get(k)) in SKIP for k in ("amenity", "place")):
            continue
        lon, lat = (e["lon"], e["lat"]) if "lon" in e else (e["center"]["lon"], e["center"]["lat"])
        if t.get("railway") in ("station", "halt") or t.get("public_transport") == "station":
            if t.get("station") == "subway" or "捷運" in t.get("network", ""):
                name = name if name.startswith("捷運") else "捷運" + name
            name = name if name.endswith("站") else name + "站"
            kind = "station"
        elif t.get("amenity") in ("school", "kindergarten", "university", "college"):
            kind = "osm_school"
        elif LANDMARK_KEYS & t.keys():
            kind = "landmark"
        else:
            kind = "poi"
        addr = "".join(t.get(k, "") for k in ("addr:district", "addr:street", "addr:housenumber"))
        rows.append({"name": name.strip(), "kind": kind, "address": addr or None, "lon": lon, "lat": lat})
    df = pd.DataFrame(rows)
    # 同名且相距很近的視為同一地點（OSM 常同時有節點與建物）
    df["k"] = df["name"] + (df["lon"] * 1000).round().astype(str) + (df["lat"] * 1000).round().astype(str)
    df["prio"] = df["kind"].map({"station": 0, "landmark": 1, "poi": 2, "osm_school": 3})
    return df.sort_values("prio").drop_duplicates("k").drop(columns=["k", "prio"])


def roads(doorplates):
    """街路段／巷／弄各一筆，代表點取最接近該群門牌中心的那個門牌（彎曲道路也會落在路上）。"""
    d = doorplates
    out = []
    for keys, label in (([], "road"), (["lane"], "lane"), (["lane", "alley"], "alley")):
        cols = ["district", "road"] + keys
        g = d[(d[keys] > 0).all(axis=1)] if keys else d
        c = g.groupby(cols)[["x", "y"]].transform("mean")
        g = g.assign(dist=(g.x - c.x) ** 2 + (g.y - c.y) ** 2).sort_values("dist").drop_duplicates(cols)
        g = g.assign(name=g.road + (g.lane.astype(str) + "巷" if "lane" in keys else "")
                     + (g.alley.astype(str) + "弄" if "alley" in keys else ""))
        out.append(g[["name", "district", "x", "y"]])
    r = pd.concat(out)
    pts = gpd.GeoSeries(gpd.points_from_xy(r.x, r.y), crs=TWD97).to_crs(WGS84)
    return pd.DataFrame({"name": r.name.values, "kind": "road", "address": r.district.values, "lon": pts.x.values, "lat": pts.y.values})


def from_db(engine):
    q = """
    SELECT name, 'school' AS kind, address, ST_X(geom) AS lon, ST_Y(geom) AS lat FROM opendata.schools
    UNION ALL SELECT name, 'police', address, ST_X(geom), ST_Y(geom) FROM opendata.police
    UNION ALL SELECT brand || ' ' || branch, 'store', address, ST_X(geom), ST_Y(geom) FROM opendata.stores
    """
    return pd.read_sql(q, engine)


def taipei_boundary():
    """臺北市行政界線（OSM），用來判斷地點是否在服務範圍內；快取於 data/cache/taipei_boundary.geojson。"""
    path = CACHE / "taipei_boundary.geojson"
    if path.exists():
        return gpd.read_file(path)
    import osmnx as ox
    gdf = osmnx_call(ox.geocode_to_gdf, "臺北市, 臺灣")[["geometry"]]
    gdf.to_file(path, driver="GeoJSON")
    return gdf


def main():
    engine = create_engine(DATABASE_URL)
    idx = DoorplateIndex()
    d = idx.table
    pts = gpd.GeoSeries(gpd.points_from_xy(d.x, d.y), crs=TWD97).to_crs(WGS84)
    addresses = gpd.GeoDataFrame(d.drop(columns=["x", "y"]), geometry=pts.values, crs=WGS84)
    addresses.rename_geometry("geom").to_postgis("addresses", engine, schema="opendata", if_exists="replace", index=False)

    osm = osm_places()
    db = from_db(engine)
    # OSM 的學校與我們的學校資料重複（名稱寫法不同），只保留不在任何校園圍籬內的
    fences = gpd.read_postgis("SELECT geom FROM opendata.school_geofences", engine, geom_col="geom")
    osm_g = gpd.GeoDataFrame(osm, geometry=gpd.points_from_xy(osm.lon, osm.lat), crs=WGS84)
    inside = gpd.sjoin(osm_g[osm_g.kind == "osm_school"], fences, predicate="within").index
    osm = osm.drop(index=inside).replace({"kind": {"osm_school": "poi"}})

    places = pd.concat([db, osm, roads(d)], ignore_index=True)
    places["rank"] = places["kind"].map(RANK).fillna(3).astype(int)
    places["search"] = places["name"].map(normalize)
    places = gpd.GeoDataFrame(places, geometry=gpd.points_from_xy(places.lon, places.lat), crs=WGS84).drop(columns=["lon", "lat"])
    places.rename_geometry("geom").to_postgis("places", engine, schema="opendata", if_exists="replace", index=False)
    taipei_boundary().rename_geometry("geom").to_postgis("taipei_boundary", engine, schema="opendata", if_exists="replace", index=False)

    with engine.begin() as conn:
        conn.execute(text("CREATE INDEX ON opendata.addresses (road, lane, alley, no)"))
        conn.execute(text("CREATE INDEX ON opendata.addresses USING gist (geom)"))
        conn.execute(text("CREATE INDEX ON opendata.places USING gist (geom)"))
    print(f"addresses {len(addresses):,} 筆；places {len(places):,} 筆：{places.kind.value_counts().to_dict()}")


def normalize(s):
    """搜尋用字串：台→臺、去空白、英文小寫，讓「台北101」也找得到「臺北101」。"""
    return re.sub(r"\s+", "", str(s)).replace("台", "臺").lower()


if __name__ == "__main__":
    main()
