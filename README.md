# SafeWalk – 兒童/學生上下學安全路線規劃

## 專案結構

```
data/raw/         原始開放資料（不進 git）
data/processed/   清理後的 safewalk.gpkg（可重新產生）
data/cache/       地理編碼與 OSM 下載快取
etl/              資料清理與定位腳本
backend/          FastAPI（待開發）
app/              Flutter App（待開發）
docs/             preview.html 等檢查用產物
```

## 環境

```bash
py -3.13 -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt
docker compose up -d        # PostGIS + pgRouting（需 WSL 2），對外埠 5433
```

本機已有 PostgreSQL 18 服務佔用 5432，所以容器開在 5433。連線字串可用環境變數 `DATABASE_URL` 覆寫。

## 資料處理流程

```bash
cd etl
../.venv/Scripts/python -X utf8 clean.py     # 有座標的 8 份資料 → gpkg
../.venv/Scripts/python -X utf8 geocode.py   # 學校、婦幼警示區、超商定位
../.venv/Scripts/python -X utf8 preview.py   # 產生 docs/preview.html 目視檢查
../.venv/Scripts/python -X utf8 load_db.py   # 匯入 PostGIS opendata schema
../.venv/Scripts/python -X utf8 network.py   # 步行路網＋路段風險特徵 → routing schema（約 4 分鐘）
```

## 後端 API

```bash
cd backend
../.venv/Scripts/python -m uvicorn app.main:app --reload   # http://localhost:8000/docs
```

| 端點 | 用途 |
|---|---|
| `GET /routes` | 三種路線＋推薦理由；`night` 不指定時依臺北時間自動判斷 |
| `GET /safe-spots` | 鄰近派出所與 24 小時超商 |
| `GET /overlays` | 施工、事故熱點、婦幼安全警示區域（範圍內） |
| `GET /schools` | 校名搜尋，含到校地理圍籬 |

### 路線模型

- 特徵（`etl/network.py`）：車流暴露（道路等級）、人行空間覆蓋、事故密度、事故熱點、路燈密度、CCTV、施工、婦幼區域、鄰近安心據點；路口則有號誌、行穿線、無號誌大路口。
- 權重與三種模式（`backend/app/risk.py`）：成本 = 長度 ×（1 + λ × 線性風險）+ λ × 點狀風險；λ 依序為最快 0、平衡 1.5、通學友善 4。夜間提高照明與婦幼區域權重。
- 推薦理由（`backend/app/explain.py`）：與最快路線相減後套用句型模板，不使用 AI 模型。

所有圖層統一為 WGS84（EPSG:4326）儲存；需要計算距離、面積時轉成 TWD97（EPSG:3826）。

| 圖層 | 筆數 | 說明 |
|---|---:|---|
| accidents | 22,760 | 114 年事故，severity 1=A1 死亡、2=A2 受傷 |
| streetlights | 145,919 | TWD97 轉換 |
| cctv | 425 | 多為快速道路與主要幹道的交通攝影機，巷弄覆蓋低 |
| signals | 2,698 | 號誌路口 |
| construction | 依日期 | 只保留今天仍在施工期間的案件；用路段線形或範圍；已移除承辦人姓名電話 |
| crosswalks / sidewalks | 19,643 / 3,526 | 交工處標線多邊形 |
| police | 105 | 臺北市警察局、分局、派出所 |
| schools / school_geofences | 281 | 定位結果須落在地址所寫的行政區內；圍籬優先用 OSM 校地多邊形 |
| women_child_zones | 22 | 以 300 m 半徑圓呈現區域，不輸出精確點位 |
| stores | 1,563 | **暫以 OSM 為來源**（見下方待辦） |

## 已知限制與待辦

- **超商**：經濟部資料只有地址，Nominatim 查不到臺灣門牌。取得 TGOS 金鑰後，改為地理編碼經濟部資料（約 3,100 家，排除全聯）。
- **學校**：16 所只定位到路段層級（多為私立或實驗學校），圍籬是 150 m 圓；滬江高中、開平餐飲尚未定位。TGOS 可一併解決。
- **施工**：目前是靜態快照，之後改為定期抓取臺北市 API。
- **權重待校準**：目前權重是初版。部分案例中，通學友善路線比平衡路線更長，但人行空間比例反而較低；臺北照明普遍充足，日夜路線差異很小。需要用更多實際學區路線來調整。
- **穿越路口的判斷是近似值**：路段兩端若是無號誌大路口就加罰，沿著大路走過路口（沒有真正穿越）也會被算到。
