"""以「臺北市門牌位置數值資料」把地址轉成座標（取代逐筆查詢 TGOS）。

門牌資料把地址拆成 區代碼／街路段／巷／弄／號，號碼為全形數字，且「號」欄位含樓層
（例如「９５之１號六樓」）。輸入地址則可能帶里鄰、樓層、多個門牌、國字數字。
兩邊都整理成同一組鍵：(區, 街路段, 巷, 弄, 號, 之號) 後比對：

  1. doorplate      完全相同
  2. doorplate_main 忽略「之號」（95之1號 → 95號）
  3. nearby         同一條街路段／巷／弄上，號碼最接近者（同側優先，差距 ≤ NEARBY_MAX）
  4. 地址沒寫區或區名有誤時，改試該路名經過的其他區
"""
import sys

import geopandas as gpd
import pandas as pd

from common import RAW, ROOT, TWD97, WGS84

sys.path.insert(0, str(ROOT / "backend"))
from app.address import DISTRICTS, FULLWIDTH, VARIANTS, parse_address  # noqa: E402  與後端共用同一套地址解析

NEARBY_MAX = 20


class DoorplateIndex:
    def __init__(self, path=None):
        path = path or next(RAW.glob("臺北市門牌位置數值資料*.CSV"))
        d = pd.read_csv(path, dtype=str, encoding="utf-8",
                        usecols=["鄉鎮市區代碼", "街路段", "巷", "弄", "號", "橫座標", "縱座標"])
        no = d["號"].str.translate(FULLWIDTH).str.extract(r"^(\d+)(?:之(\d+))?號")
        d = pd.DataFrame({
            "district": d["鄉鎮市區代碼"].map(DISTRICTS),
            "road": d["街路段"].str.translate(VARIANTS),
            "lane": d["巷"].str.translate(FULLWIDTH).str.extract(r"(\d+)")[0].fillna(0).astype(int),
            "alley": d["弄"].str.translate(FULLWIDTH).str.extract(r"(\d+)")[0].fillna(0).astype(int),
            "no": pd.to_numeric(no[0], errors="coerce"), "sub": pd.to_numeric(no[1], errors="coerce").fillna(0),
            "x": d["橫座標"].astype(float), "y": d["縱座標"].astype(float),
        }).dropna(subset=["district", "road", "no"])
        d[["no", "sub"]] = d[["no", "sub"]].astype(int)
        # 同一門牌的各樓層座標相同，合併成一筆
        d = d.groupby(["district", "road", "lane", "alley", "no", "sub"], as_index=False)[["x", "y"]].mean()
        self.table = d  # 供 places.py 建立地址搜尋表
        self.exact = {k: (x, y) for k, x, y in zip(map(tuple, d.iloc[:, :6].values), d.x, d.y)}
        main = d.sort_values("sub").drop_duplicates(["district", "road", "lane", "alley", "no"])
        self.by_street = {k: g[["no", "x", "y"]].values for k, g in main.groupby(["district", "road", "lane", "alley"])}
        # 地址沒寫區或區名有誤時，改試該路名經過的每一個區
        self.road_districts = d.groupby("road")["district"].unique().to_dict()
        self.size = len(d)

    def _lookup(self, key):
        district, road, lane, alley, no, sub = key
        if key in self.exact:
            return self.exact[key], "doorplate"
        if sub and (district, road, lane, alley, no, 0) in self.exact:
            return self.exact[(district, road, lane, alley, no, 0)], "doorplate_main"
        street = self.by_street.get((district, road, lane, alley))
        if street is None:
            return None
        diff = abs(street[:, 0] - no) + (street[:, 0] % 2 != no % 2) * 1000  # 同側（同奇偶）優先
        i = diff.argmin()
        if abs(street[i, 0] - no) > NEARBY_MAX:
            return None
        return (street[i, 1], street[i, 2]), "nearby"

    def locate(self, address):
        """回傳 (lon, lat, precision)，找不到回傳 None。"""
        key = parse_address(address)
        if key is None:
            return None
        hit = self._lookup(key)
        for district in self.road_districts.get(key[1], []):
            if hit is not None:
                break
            if district != key[0]:
                hit = self._lookup((district,) + key[1:])
        if hit is None:
            return None
        (x, y), precision = hit
        pt = gpd.GeoSeries(gpd.points_from_xy([x], [y]), crs=TWD97).to_crs(WGS84).iloc[0]
        return pt.x, pt.y, precision
