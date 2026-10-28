"""第二步：把「只有名稱或地址」的資料轉為座標，寫入 safewalk.gpkg。

- schools：以校名查 Nominatim（限定臺北市範圍），校名查不到再退回路段層級。
- women_child_zones：婦幼安全警示地點只有地名，定位後以半徑 300 m 畫成「區域」，
  不呈現精確點位（系統概述的隱私設計）。
- stores：門牌地址 Nominatim 幾乎查不到；在取得 TGOS 金鑰前，
  暫以 OpenStreetMap 上的四大 24 小時超商為來源，並標註 source。

查詢結果快取於 data/cache/geocode.json，重跑不會重複呼叫 API。
執行：.venv/Scripts/python etl/geocode.py
"""
import json
import re
import time

import geopandas as gpd
import pandas as pd
import requests
from shapely.geometry import Point

from common import CACHE, GPKG, RAW, TAIPEI_BBOX, TWD97, WGS84, osmnx_call

HEADERS = {"User-Agent": "SafeWalk-school-route-research/0.1"}
CACHE_FILE = CACHE / "geocode.json"
ZONE_RADIUS_M = 300
GEOFENCE_FALLBACK_M = 150
# 官方地名在 OSM 上叫法不同，改用通稱查詢（皆為區域層級，配合 300 m 半徑）
ZONE_ALIASES = {
    "中正區臺灣民主紀念園區": "中正紀念堂",
    "信義區松廉路段(松仁路至松智路區塊內之廊道及空橋)": "松廉路",
    "信義區松壽路段(松智路至松仁路)": "松壽路",
    "文山區指南路道南橋下涵洞附近": "道南橋",
    "內湖區潭美公園公車站": "潭美公園",
}
STORE_BRANDS = {"7-Eleven": "7-ELEVEN", "全家便利商店": "全家", "萊爾富": "萊爾富", "OK超商": "OK"}

_session = requests.Session()
_session.headers.update(HEADERS)
_cache = json.loads(CACHE_FILE.read_text(encoding="utf-8")) if CACHE_FILE.exists() else {}


def nominatim(text):
    """限定臺北市範圍查詢；遵守 Nominatim 每秒一次的使用規範。"""
    if text in _cache:
        return _cache[text]
    minx, miny, maxx, maxy = TAIPEI_BBOX
    r = _session.get("https://nominatim.openstreetmap.org/search", timeout=30, params={
        "q": text, "format": "jsonv2", "limit": 1, "countrycodes": "tw",
        "viewbox": f"{minx},{maxy},{maxx},{miny}", "bounded": 1})
    time.sleep(1.1)
    r.raise_for_status()
    hit = r.json()
    _cache[text] = [float(hit[0]["lon"]), float(hit[0]["lat"]), hit[0]["addresstype"]] if hit else None
    CACHE_FILE.write_text(json.dumps(_cache, ensure_ascii=False, indent=1), encoding="utf-8")
    return _cache[text]


def street_of(address):
    """'臺北市大安區通化里光復南路616號1樓' → '臺北市大安區光復南路'"""
    a = re.sub(r"^(臺北市|台北市)", "", address)
    a = re.sub(r"^(\S{2}區)\S{1,3}里(\d+鄰)?", r"\1", a)
    return "臺北市" + re.split(r"\d", a, maxsplit=1)[0]


def osm_features(tags):
    import osmnx as ox
    gdf = osmnx_call(ox.features_from_place, "臺北市, 臺灣", tags=tags)
    return gdf[gdf.geom_type.isin(["Polygon", "MultiPolygon"])].reset_index()


def name_keys(name):
    # OSM 多用全銜，例如「民權國小」登錄為「臺北市松山區民權國民小學」
    s = re.sub(r"^(市立|私立|國立|本市)", "", name)
    return {s, re.sub(r"國小$", "國民小學", s), re.sub(r"國中$", "國民中學", s),
            re.sub(r"高中$", "高級中學", s), re.sub(r"女中$", "女子高級中學", s)}


def schools():
    """定位學校並建立到校地理圍籬。

    同名學校在新北市也有（例如汐止福德國小），所以任何候選位置都必須
    落在該校地址所寫的行政區內才採用：
      1. OSM 校地多邊形，校名相符  → precision=campus，圍籬即校地
      2. Nominatim 以校名／路段定位 → 圍籬取包含該點的校地，否則畫圓
    回傳 (學校點位, 地理圍籬)。
    """
    df = pd.read_csv(next(RAW.glob("臺北市各級學校*.csv")), encoding="utf-8-sig", dtype=str)
    df = df.rename(columns={"school": "level", "schoolname": "name", "postalcode": "postal_code",
                            "telephone": "phone"}).drop(columns=["項次"])

    districts = osm_features({"boundary": "administrative", "admin_level": "7"})
    districts = districts[districts["name"].str.endswith("區", na=False)].set_index("name").geometry
    campuses = osm_features({"amenity": ["school", "university", "college"]})
    campuses = campuses[["name", "geometry"]].fillna({"name": ""})
    campuses["center"] = campuses.geometry.representative_point()

    points, fences = [], []
    for _, r in df.iterrows():
        m = re.search(r"(?:臺北市|台北市)?(\S{2}區)", r["address"])
        area = districts.get(m.group(1)) if m else None
        area = area if area is not None else districts.union_all()
        keys = name_keys(r["name"])

        matched = campuses[campuses["name"].apply(lambda n: any(n.endswith(k) for k in keys))
                           & campuses["center"].within(area)]
        if len(matched):
            best = matched.loc[matched.to_crs(TWD97).area.idxmax()]
            points.append({**r, "precision": "campus", "fence_source": "osm_name", "geometry": best["center"]})
            fences.append(best.geometry)
            continue

        pt, precision = None, None
        for text, prec in [(k, "name") for k in sorted(keys)] + [(street_of(r["address"]), "street")]:
            hit = nominatim(text)
            if not hit or (prec == "name" and hit[2] in ("highway", "road")):
                continue
            candidate = Point(hit[0], hit[1])
            if candidate.within(area):
                pt, precision = candidate, prec
                break
        if pt is None:
            points.append({**r, "precision": None, "fence_source": None, "geometry": None})
            fences.append(None)
            continue
        containing = campuses[campuses.contains(pt)]
        if len(containing):
            fence, source = containing.geometry.iloc[0], "osm_contains"
        else:
            fence = gpd.GeoSeries([pt], crs=WGS84).to_crs(TWD97).buffer(GEOFENCE_FALLBACK_M).to_crs(WGS84).iloc[0]
            source = "circle"
        points.append({**r, "precision": precision, "fence_source": source, "geometry": pt})
        fences.append(fence)

    pts = gpd.GeoDataFrame(points, geometry="geometry", crs=WGS84)
    fen = gpd.GeoDataFrame(pts.drop(columns="geometry"), geometry=fences, crs=WGS84)
    return pts, fen


def women_child_zones():
    df = pd.read_csv(next(RAW.glob("資料大平台-*婦幼安全警示地點.csv")), encoding="utf-8-sig", dtype=str)
    df = df.rename(columns={"地點位置": "place", "管轄分局": "precinct", "備註": "note"})
    rows = []
    for _, r in df.iterrows():
        place = re.sub(r"^\S{2}區", "", r["place"])
        place = re.sub(r"\(.*?\)|（.*?）", "", place)
        mrt = re.search(r"\((捷運.+?站)\)", r["place"])
        candidates = ([ZONE_ALIASES[r["place"]]] if r["place"] in ZONE_ALIASES else []) + \
                     ([mrt.group(1)] if mrt else []) + \
                     [place, place.replace("捷運", ""), re.split(r"[、(（]", place)[0]]
        hit = next((h for h in map(nominatim, dict.fromkeys(candidates)) if h), None)
        rows.append({"place": r["place"], "precision": "area" if hit else None,
                     "lon": hit and hit[0], "lat": hit and hit[1], "precinct": r["precinct"], "note": r["note"]})
    out = pd.DataFrame(rows)
    located = out[out.lon.notna()]
    gdf = gpd.GeoDataFrame(located, geometry=gpd.points_from_xy(located.lon, located.lat), crs=WGS84)
    # 只輸出區域範圍，不輸出精確點位
    gdf["geometry"] = gdf.to_crs(TWD97).buffer(ZONE_RADIUS_M).to_crs(WGS84)
    return gdf.drop(columns=["lon", "lat"]), out[out.lon.isna()]["place"].tolist()


def stores_from_osm():
    query = """[out:json][timeout:90];area["name"="臺北市"]["admin_level"="4"]->.t;
    nwr["shop"="convenience"](area.t);out center tags;"""
    r = requests.post("https://overpass-api.de/api/interpreter", data={"data": query},
                      headers=HEADERS, timeout=120)
    r.raise_for_status()
    rows = []
    for e in r.json()["elements"]:
        t = e.get("tags", {})
        brand = STORE_BRANDS.get(t.get("brand"))
        if not brand:
            continue
        lon, lat = (e["lon"], e["lat"]) if "lon" in e else (e["center"]["lon"], e["center"]["lat"])
        rows.append({"brand": brand, "name": t.get("name"), "branch": t.get("branch"),
                     "open_24h": True, "source": "osm", "osm_id": f"{e['type']}/{e['id']}",
                     "lon": lon, "lat": lat})
    out = pd.DataFrame(rows)
    return gpd.GeoDataFrame(out, geometry=gpd.points_from_xy(out.lon, out.lat), crs=WGS84).drop(columns=["lon", "lat"])


def main():
    CACHE.mkdir(parents=True, exist_ok=True)

    s, fences = schools()
    ok = s.precision.notna()
    s[ok].to_file(GPKG, layer="schools", driver="GPKG", engine="pyogrio")
    fences[ok].to_file(GPKG, layer="school_geofences", driver="GPKG", engine="pyogrio")
    print(f"schools       {ok.sum():>5d}/{len(s)} 筆，精度：{s[ok].precision.value_counts().to_dict()}")
    print(f"geofences     {ok.sum():>5d} 筆，來源：{s[ok].fence_source.value_counts().to_dict()}")
    if (~ok).any():
        print("  未定位：", "、".join(s[~ok].name))

    z, failed = women_child_zones()
    z.to_file(GPKG, layer="women_child_zones", driver="GPKG", engine="pyogrio")
    print(f"women_child   {len(z):>5d} 區（半徑 {ZONE_RADIUS_M} m）")
    if failed:
        print("  未定位：", "、".join(failed))

    st = stores_from_osm()
    st.to_file(GPKG, layer="stores", driver="GPKG", engine="pyogrio")
    print(f"stores        {len(st):>5d} 筆（OSM 暫代），{st.brand.value_counts().to_dict()}")


if __name__ == "__main__":
    main()
