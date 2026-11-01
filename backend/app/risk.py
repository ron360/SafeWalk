"""路段通學風險指標與三種路線模式的權重。

路段成本 = 長度 × (1 + λ × 線性風險) + λ × 點狀風險
  - 線性風險（0~1）：沿路段持續存在的風險，例如車流暴露、照明不足，與長度成正比
  - 點狀風險（公尺當量）：在某個點發生一次的風險，例如穿越無號誌大路口、經過事故熱點，
    不隨路段長短變化，避免長路段被過度懲罰
  - λ 決定「願意為安全多走多少路」：最快 = 0，通學友善最大
  - 每種模式有繞路上限：先用最大的 λ 算，若比最快路線多走超過上限，就改用較小的 λ 重算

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


# 一般權重：最快以外的模式共用的基準，安全指數也用它計算
DAY = Weights(traffic=0.40, accident=0.25, darkness=0.05, construction=0.15,
              women_child=0.10, cctv=0.02, safe_spot=0.03)
NIGHT = Weights(traffic=0.30, accident=0.15, darkness=0.25, construction=0.10,
                women_child=0.15, cctv=0.03, safe_spot=0.05)
# 通學友善：加重「走在沒有人行空間的車道上」，低年級最需要避免
FRIENDLY_DAY = Weights(traffic=0.55, accident=0.20, darkness=0.05, construction=0.10,
                       women_child=0.05, cctv=0.02, safe_spot=0.03)
FRIENDLY_NIGHT = Weights(traffic=0.45, accident=0.12, darkness=0.25, construction=0.08,
                         women_child=0.10, cctv=0.03, safe_spot=0.05)


@dataclass(frozen=True)
class Mode:
    label: str
    lambdas: tuple       # 由大到小依序嘗試；繞路超過上限就改用下一個
    day: Weights
    night: Weights
    crossing_m: float    # 點狀風險：穿越一次無號誌大路口相當於多走幾公尺
    hotspot_m: float     # 點狀風險：經過一處事故熱點相當於多走幾公尺
    cap_pct: float       # 繞路上限：比最快路線多 cap_pct 或 cap_min 分鐘，取較大者
    cap_min: float


# 參數由 backend/calibrate.py 以 300 趟模擬通學行程校準（150 所國小 × 2 個 400～1500 m 的家）
MODES = {
    "fastest": Mode("最快", (0,), DAY, NIGHT, 0, 0, 0, 0),
    # 略為繞道換取明顯風險降低：中位數多走約 3%，避開約 9 成事故熱點與無號誌穿越
    "balanced": Mode("平衡", (1, 0.5), DAY, NIGHT, crossing_m=200, hotspot_m=120, cap_pct=0.30, cap_min=5),
    # 安全優先：再多降低車道暴露，但繞路不超過 35% 或 6 分鐘
    "friendly": Mode("通學友善", (6, 4, 3, 2, 1.5, 1), FRIENDLY_DAY, FRIENDLY_NIGHT,
                     crossing_m=200, hotspot_m=120, cap_pct=0.35, cap_min=6),
}
MODE_LABELS = {k: m.label for k, m in MODES.items()}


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


def cost_sql(mode: str, night: bool, lam: float) -> str:
    if lam == 0:
        return "length_m"
    m = MODES[mode]
    w = m.night if night else m.day
    return (f"length_m * (1 + {lam} * {linear_risk_sql(w)})"
            f" + {lam} * (unsafe_crossing * {m.crossing_m} + hotspot_n * {m.hotspot_m})")


def detour_limit_m(mode: str, fastest_m: float) -> float:
    m = MODES[mode]
    return fastest_m + max(fastest_m * m.cap_pct, m.cap_min * WALK_SPEED_M_PER_MIN)
