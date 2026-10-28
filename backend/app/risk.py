"""路段通學風險指標與三種路線模式的權重。

路段成本 = 長度 × (1 + λ × 線性風險) + λ × 點狀風險
  - 線性風險（0~1）：沿路段持續存在的風險，例如車流暴露、照明不足，與長度成正比
  - 點狀風險（公尺當量）：在某個點發生一次的風險，例如穿越無號誌大路口、經過事故熱點，
    不隨路段長短變化，避免長路段被過度懲罰
  - λ 決定「願意為安全多走多少路」：最快 = 0，通學友善最大

所有特徵由 etl/network.py 預先計算並存於 routing.edges。
"""
from dataclasses import dataclass

WALK_SPEED_M_PER_MIN = 66.7  # 兒童步行約 4 km/h


@dataclass(frozen=True)
class Weights:
    traffic: float       # 車流暴露 ×（1 − 人行空間覆蓋）
    accident: float      # 事故密度（A1 以 5 倍計）
    darkness: float      # 照明不足
    construction: float  # 施工中路段
    women_child: float   # 婦幼安全警示區域
    cctv: float          # 有監視器（降低風險）
    safe_spot: float     # 鄰近 24 小時超商或派出所（降低風險）


DAY = Weights(traffic=0.40, accident=0.25, darkness=0.05, construction=0.15,
              women_child=0.10, cctv=0.02, safe_spot=0.03)
NIGHT = Weights(traffic=0.30, accident=0.15, darkness=0.25, construction=0.10,
                women_child=0.15, cctv=0.03, safe_spot=0.05)

# 點狀風險（公尺當量）
UNSAFE_CROSSING_M = 120   # 穿越無號誌、無行穿線的大路口
HOTSPOT_M = 80            # 經過一處事故熱點

MODES = {
    "fastest": 0.0,
    "balanced": 1.5,
    "friendly": 4.0,
}
MODE_LABELS = {"fastest": "最快", "balanced": "平衡", "friendly": "通學友善"}


def linear_risk_sql(w: Weights) -> str:
    """回傳計算 0~1 線性風險的 SQL 運算式（欄位來自 routing.edges）。"""
    per100 = "100.0 / GREATEST(length_m, 30)"
    return f"""LEAST(1, GREATEST(0,
        {w.traffic}      * traffic_exposure * (1 - 0.7 * sidewalk_cover)
      + {w.accident}     * LEAST(accident_w * {per100} / 10.0, 1)
      + {w.darkness}     * (1 - LEAST(light_n * {per100} / 5.0, 1))
      + {w.construction} * construction::int
      + {w.women_child}  * women_child_zone::int
      - {w.cctv}         * LEAST(cctv_n, 1)
      - {w.safe_spot}    * LEAST(store_n + police_n, 1)
    ))"""


def point_risk_sql() -> str:
    return f"(unsafe_crossing * {UNSAFE_CROSSING_M} + hotspot_n * {HOTSPOT_M})"


def cost_sql(mode: str, night: bool) -> str:
    lam = MODES[mode]
    if lam == 0:
        return "length_m"
    w = NIGHT if night else DAY
    return f"length_m * (1 + {lam} * {linear_risk_sql(w)}) + {lam} * {point_risk_sql()}"
