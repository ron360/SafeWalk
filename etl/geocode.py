"""第二步：把「只有名稱或地址」的資料轉為座標，寫入 safewalk.gpkg。

- schools：OSM 校地多邊形（校名相符）→ 門牌資料比對地址 → Nominatim 校名／路段。
- women_child_zones：婦幼安全警示地點只有地名，定位後以半徑 300 m 畫成「區域」，
  不呈現精確點位（系統概述的隱私設計）。
- stores：經濟部商業登記（四大超商、營業中、排除全聯）以「臺北市門牌位置數值資料」
  比對地址取得座標；比對不到的地址輸出到 data/manual/unmatched_stores.csv，
  人工修正後填入 etl/store_address_fixes.csv（每次執行會覆寫 unmatched 檔）。

查詢結果快取於 data/cache/geocode.json，重跑不會重複呼叫 API。
執行：.venv/Scripts/python etl/geocode.py
"""
import json
import re
import time
from pathlib import Path

import geopandas as gpd
import pandas as pd
import requests
from shapely.geometry import Point

from common import CACHE, GPKG, RAW, ROOT, TAIPEI_BBOX, TWD97, WGS84, osmnx_call, overpass
from doorplate import DoorplateIndex, parse_address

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
MOEA_BRANDS = {"統一超商股份有限公司": "7-ELEVEN", "全家便利商店股份有限公司": "全家",
               "萊爾富國際股份有限公司": "萊爾富", "富達零售股份有限公司": "OK"}
UNMATCHED_STORES = ROOT / "data" / "manual" / "unmatched_stores.csv"
# 人工修正的登記地址（依分公司統一編號）；修正地址留空代表不採用該店
STORE_FIXES = Path(__file__).with_name("store_address_fixes.csv")
OSM_NAME_RADIUS_M = 50
OSM_STORES_CACHE = CACHE / "osm_stores.geojson"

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


def schools(doorplates):
    """定位學校並建立到校地理圍籬。

    同名學校在新北市也有（例如汐止福德國小），所以任何候選位置都必須
    落在該校地址所寫的行政區內才採用：
      1. OSM 校地多邊形，校名相符  → precision=campus，圍籬即校地
      2. 門牌資料比對地址           → precision=doorplate
      3. Nominatim 以校名／路段定位 → 圍籬取包含該點的校地，否則畫圓（2、3 相同）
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
        hit = doorplates.locate(r["address"])
        if hit and Point(hit[0], hit[1]).within(area):
            pt, precision = Point(hit[0], hit[1]), "doorplate"
        for text, prec in [(k, "name") for k in sorted(keys)] + [(street_of(r["address"]), "street")]:
            if pt is not None:
                break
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


def stores_from_moea(doorplates):
    """經濟部四大超商登記資料，以門牌比對定位。回傳 (定位成功, 比對失敗的地址)。"""
    df = pd.read_csv(RAW / "全國5大超商資料集.csv", dtype=str, encoding="utf-8-sig")
    df = df[df["分公司地址"].str.match(r"(臺北市|台北市)", na=False) & (df["分公司狀態"] == "01")
            & df["公司名稱"].isin(MOEA_BRANDS)]
    fixes = pd.read_csv(STORE_FIXES, dtype=str, encoding="utf-8-sig")
    fixes = dict(zip(fixes["分公司統一編號"], fixes["修正地址"]))
    df = df[~df["分公司統一編號"].map(lambda i: i in fixes and pd.isna(fixes[i]))]
    df["分公司地址"] = [fixes.get(i) or a for i, a in zip(df["分公司統一編號"], df["分公司地址"])]
    rows, failed = [], []
    for _, r in df.iterrows():
        hit = doorplates.locate(r["分公司地址"])
        if hit is None:
            failed.append(r)
            continue
        rows.append({"brand": MOEA_BRANDS[r["公司名稱"]], "reg_name": r["分公司名稱"].strip(),
                     # 四大超商在臺北市幾乎全為 24 小時營業；登記資料沒有營業時間欄位
                     "open_24h": True, "source": "moea", "precision": hit[2],
                     "address": r["分公司地址"], "branch_id": r["分公司統一編號"], "lon": hit[0], "lat": hit[1]})
    out = pd.DataFrame(rows)
    gdf = gpd.GeoDataFrame(out, geometry=gpd.points_from_xy(out.lon, out.lat), crs=WGS84).drop(columns=["lon", "lat"])
    return name_stores(gdf), pd.DataFrame(failed)


def short_address(address):
    """'臺北市中山區松江路170巷2號1樓' → '松江路170巷2號'，作為沒有店名時的顯示名稱。"""
    k = parse_address(address)
    if k is None:
        return address
    _, road, lane, alley, no, sub = k
    return road + (f"{lane}巷" if lane else "") + (f"{alley}弄" if alley else "") + f"{no}" + (f"之{sub}" if sub else "") + "號"


def name_stores(stores):
    """登記的分公司名稱多為編號（「台北市第一二四分公司」），小朋友認不出來。
    改用 50 公尺內同品牌 OSM 超商的店名；找不到就用簡短地址。"""
    stores["branch"] = stores["address"].map(short_address)
    stores["name_source"] = "address"
    try:
        osm = stores_from_osm()
    except requests.RequestException as e:
        print(f"  OSM 店名查詢失敗，全部改用地址命名：{e}")
        return stores.assign(name=stores["branch"])
    osm["osm_branch"] = osm["branch"].fillna(osm["name"]).fillna("")
    osm["osm_branch"] = osm.apply(lambda r: re.sub(r"^\s*(7-ELEVEN|7-Eleven|全家便利商店|全家|萊爾富|OK超商|OK・?mart|OK)\s*", "",
                                                       r["osm_branch"], flags=re.I), axis=1)
    near = gpd.sjoin_nearest(stores.to_crs(TWD97), osm[["brand", "osm_branch", "geometry"]].rename(columns={"brand": "osm_brand"}).to_crs(TWD97),
                             max_distance=OSM_NAME_RADIUS_M, distance_col="osm_dist")
    near = near[(near.brand == near.osm_brand) & (near.osm_branch != "")].sort_values("osm_dist")
    near = near[~near.index.duplicated()]
    stores.loc[near.index, "branch"] = near["osm_branch"]
    stores.loc[near.index, "name_source"] = "osm"
    return stores.assign(name=stores["branch"])


def stores_from_osm():
    """OSM 上的四大超商（用來借店名）。結果快取於 data/cache/osm_stores.geojson；刪除快取即重新下載。"""
    if OSM_STORES_CACHE.exists():
        return gpd.read_file(OSM_STORES_CACHE)
    query = """[out:json][timeout:90];area["name"="臺北市"]["admin_level"="4"]->.t;
    nwr["shop"="convenience"](area.t);out center tags;"""
    rows = []
    for e in overpass(query):
        t = e.get("tags", {})
        brand = STORE_BRANDS.get(t.get("brand"))
        if not brand:
            continue
        lon, lat = (e["lon"], e["lat"]) if "lon" in e else (e["center"]["lon"], e["center"]["lat"])
        rows.append({"brand": brand, "name": t.get("name"), "branch": t.get("branch"),
                     "open_24h": True, "source": "osm", "osm_id": f"{e['type']}/{e['id']}",
                     "lon": lon, "lat": lat})
    out = pd.DataFrame(rows)
    gdf = gpd.GeoDataFrame(out, geometry=gpd.points_from_xy(out.lon, out.lat), crs=WGS84).drop(columns=["lon", "lat"])
    gdf.to_file(OSM_STORES_CACHE, driver="GeoJSON")
    return gdf


def main():
    CACHE.mkdir(parents=True, exist_ok=True)

    doorplates = DoorplateIndex()
    s, fences = schools(doorplates)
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

    st, failed = stores_from_moea(doorplates)
    st.to_file(GPKG, layer="stores", driver="GPKG", engine="pyogrio")
    print(f"stores        {len(st):>5d} 筆（經濟部＋門牌），{st.brand.value_counts().to_dict()}，"
          f"精度：{st.precision.value_counts().to_dict()}")
    UNMATCHED_STORES.parent.mkdir(parents=True, exist_ok=True)
    failed.to_csv(UNMATCHED_STORES, index=False, encoding="utf-8-sig")
    print(f"  比對失敗 {len(failed)} 筆 → {UNMATCHED_STORES}")


if __name__ == "__main__":
    main()
