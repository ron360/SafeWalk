"""第三步：把 safewalk.gpkg 的所有圖層匯入 PostGIS 的 opendata schema。

先 docker compose up -d，再執行：.venv/Scripts/python etl/load_db.py
"""
import geopandas as gpd
import pyogrio
from sqlalchemy import create_engine, text

from common import DATABASE_URL, GPKG

SCHEMA = "opendata"


def main():
    engine = create_engine(DATABASE_URL)
    with engine.begin() as conn:
        conn.execute(text("CREATE EXTENSION IF NOT EXISTS postgis"))
        conn.execute(text("CREATE EXTENSION IF NOT EXISTS pgrouting"))
        conn.execute(text(f"CREATE SCHEMA IF NOT EXISTS {SCHEMA}"))
    for name, _ in pyogrio.list_layers(GPKG):
        gdf = gpd.read_file(GPKG, layer=name).rename_geometry("geom")
        # geoalchemy2 會自動建立 GiST 空間索引
        gdf.to_postgis(name, engine, schema=SCHEMA, if_exists="replace", index=False)
        print(f"{SCHEMA}.{name:18s} {len(gdf):>7,d} 筆")


if __name__ == "__main__":
    main()
