"""第一步：清理所有「已有座標」的開放資料，統一轉為 WGS84，寫入 data/processed/safewalk.gpkg。

執行：.venv/Scripts/python etl/clean.py
"""
import json

import geopandas as gpd
import pandas as pd
from shapely.geometry import shape

from common import (GPKG, PROCESSED, RAW, TWD97, WGS84, in_taipei,
                    read_csv_auto, roc_to_date)


def points(df, x, y, crs):
    gdf = gpd.GeoDataFrame(df, geometry=gpd.points_from_xy(df[x], df[y]), crs=crs)
    return in_taipei(gdf.to_crs(WGS84)).reset_index(drop=True)


def accidents():
    df = read_csv_auto(RAW / "114年臺北市道路交通事故斑點圖.csv")
    df.columns = ["occurred_at", "severity", "address", "x", "y"]
    df["occurred_at"] = pd.to_datetime(df["occurred_at"], errors="coerce")
    # 處理別：1 = A1（24 小時內死亡）、2 = A2（受傷）
    df["severity"] = pd.to_numeric(df["severity"], errors="coerce").astype("Int64")
    return points(df, "x", "y", WGS84).drop(columns=["x", "y"])


def streetlights():
    df = pd.read_csv(RAW / "TaipeiLight.csv", skipinitialspace=True, low_memory=False)
    df = df.rename(columns={"SerialNumber": "serial", "Dist": "district",
                            "Quantity": "quantity", "LightWatt1": "watt"})
    df["quantity"] = pd.to_numeric(df["quantity"], errors="coerce").fillna(1).astype(int)
    df = df[(df["TWD97X"] > 0) & (df["TWD97Y"] > 0)]
    return points(df[["serial", "district", "quantity", "watt", "TWD97X", "TWD97Y"]],
                  "TWD97X", "TWD97Y", TWD97).drop(columns=["TWD97X", "TWD97Y"])


def cctv():
    df = read_csv_auto(RAW / "臺北市CCTV設備.csv")
    df = df.rename(columns={"攝影機編號": "camera_id"})
    return points(df[["camera_id", "WGSX", "WGSY"]], "WGSX", "WGSY", WGS84).drop(columns=["WGSX", "WGSY"])


def signals():
    df = read_csv_auto(RAW / "號誌路口經緯度一覽20230706.csv", sep="\t")
    df.columns = ["serial", "location", "district", "lon", "lat"]
    # 原始地點名稱以全形空白分隔兩條路名
    df["location"] = df["location"].str.replace("　+", " / ", regex=True).str.strip(" /")
    return points(df, "lon", "lat", WGS84).drop(columns=["lon", "lat"])


def construction(today=None):
    """只保留今天仍在施工期間內的案件；優先使用路段線形，沒有線形才用點。

    原始資料含承辦人姓名與手機，不需要也不應保存，故只挑選必要欄位。
    """
    today = today or pd.Timestamp.today().normalize()
    raw = json.loads((RAW / "臺北市今日施工資訊.json").read_text(encoding="utf-8-sig"))
    rows = []
    for f in raw["features"]:
        p = f["properties"]
        start, end = roc_to_date(p.get("Cb_Da")), roc_to_date(p.get("Ce_Da"))
        if pd.notna(start) and start > today or pd.notna(end) and end < today:
            continue
        geom = shape(f["geometry"])
        if p.get("Positions_type") and p.get("Positions"):
            try:
                coords = p["Positions"]
                if isinstance(coords, str):
                    coords = json.loads(coords)
                area = shape({"type": p["Positions_type"], "coordinates": coords})
                if not area.is_empty:
                    geom = area if area.is_valid else area.buffer(0)
            except (ValueError, TypeError, IndexError):
                pass
        rows.append({"case_no": p.get("Ac_no"), "district": p.get("C_Name"),
                     "address": p.get("Addr"), "purpose": p.get("NPurp"),
                     "time_note": p.get("Co_Ti"), "start_date": start, "end_date": end,
                     "geometry": geom})
    gdf = gpd.GeoDataFrame(rows, crs=TWD97).to_crs(WGS84)
    return gdf[gdf.geometry.is_valid].reset_index(drop=True)


def road_markings(folder_glob, kind_from_folder=True):
    frames = []
    for shp in sorted(RAW.glob(folder_glob)):
        g = gpd.read_file(shp)[["keyid", "licode", "geometry"]]
        g["kind"] = shp.parent.name if kind_from_folder else None
        frames.append(g)
    gdf = gpd.GeoDataFrame(pd.concat(frames, ignore_index=True), crs=frames[0].crs)
    gdf["geometry"] = gdf.geometry.make_valid()
    return gdf.to_crs(WGS84)


def police():
    df = pd.read_excel(next(RAW.glob("各警察*.ods")), engine="odf")
    df = df[df["縣市"] == "臺北市"].rename(columns={
        "中文單位名稱": "name", "單位": "unit_type", "地址": "address", "電話": "phone"})
    df["phone"] = df["phone"].astype(str).str.replace(" ", "-", n=1)
    return points(df[["name", "unit_type", "address", "phone", "POINT_X", "POINT_Y"]],
                  "POINT_X", "POINT_Y", TWD97).drop(columns=["POINT_X", "POINT_Y"])


LAYERS = {
    "accidents": accidents,
    "streetlights": streetlights,
    "cctv": cctv,
    "signals": signals,
    "construction": construction,
    "crosswalks": lambda: road_markings("(交工處)行人穿越線圖資_*/*/*.shp"),
    "sidewalks": lambda: road_markings("(交工處)標線型人行道圖資_*/*/*.shp"),
    "police": police,
}


def main():
    PROCESSED.mkdir(parents=True, exist_ok=True)
    for name, fn in LAYERS.items():
        gdf = fn()
        gdf.to_file(GPKG, layer=name, driver="GPKG", engine="pyogrio")
        print(f"{name:13s} {len(gdf):>7,d} 筆  {sorted(gdf.geom_type.unique())}")


if __name__ == "__main__":
    main()
