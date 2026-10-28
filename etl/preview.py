"""產生 docs/preview.html：把清理後的圖層疊在地圖上，目視檢查座標是否對齊。

路燈與事故點太多，只取大安區附近範圍，方便瀏覽器開啟。
執行：.venv/Scripts/python etl/preview.py
"""
import folium
import geopandas as gpd
import pyogrio

from common import GPKG, ROOT

# 大安區附近（含師大附中、和平國小一帶）
VIEW = (121.525, 25.018, 121.555, 25.040)

STYLE = {
    "sidewalks":         {"color": "#2e7d32", "fill": True},
    "crosswalks":        {"color": "#1565c0", "fill": True},
    "construction":      {"color": "#ef6c00", "fill": True},
    "women_child_zones": {"color": "#ad1457", "fill": True},
    "school_geofences":  {"color": "#000000", "fill": True},
    "accidents":         {"color": "#c62828", "radius": 3},
    "streetlights":      {"color": "#f9a825", "radius": 1},
    "signals":           {"color": "#6a1b9a", "radius": 4},
    "cctv":              {"color": "#37474f", "radius": 5},
    "police":            {"color": "#0d47a1", "radius": 7},
    "stores":            {"color": "#00838f", "radius": 5},
    "schools":           {"color": "#000000", "radius": 7},
}


def main():
    minx, miny, maxx, maxy = VIEW
    m = folium.Map(location=[(miny + maxy) / 2, (minx + maxx) / 2], zoom_start=16, tiles="OpenStreetMap")
    available = {name for name, _ in pyogrio.list_layers(GPKG)}
    for name, style in STYLE.items():
        if name not in available:
            continue
        gdf = gpd.read_file(GPKG, layer=name, bbox=VIEW)
        group = folium.FeatureGroup(name=f"{name} ({len(gdf)})", show=name != "streetlights")
        if "radius" in style:
            for pt in gdf.geometry:
                folium.CircleMarker([pt.y, pt.x], radius=style["radius"], color=style["color"],
                                    fill=True, weight=1).add_to(group)
        else:
            folium.GeoJson(gdf[["geometry"]], style_function=lambda _, c=style["color"]: {
                "color": c, "weight": 1, "fillOpacity": 0.35}).add_to(group)
        group.add_to(m)
    folium.LayerControl(collapsed=False).add_to(m)
    out = ROOT / "docs" / "preview.html"
    m.save(out)
    print(out)


if __name__ == "__main__":
    main()
