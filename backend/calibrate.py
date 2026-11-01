"""路線參數校準：用一批模擬的通學行程，比較不同參數下三種路線的繞路程度與安全效果。

評估指標刻意不使用被調整的權重，而是直接可解釋的量：
  - detour      比最快路線多走的比例
  - hotspots    經過的事故熱點數
  - unsafe      穿越無號誌、無行穿線大路口數
  - exposed_m   在沒有人行空間的車道上走的公尺數（依車流暴露加權）
  - dark_m      照明不足（每 100 m 路燈 < 2 盞）的公尺數
  - accidents   沿途事故權重（A1 × 5）

行程樣本：每所國小隨機取 2 個距離 400～1500 m 的路網節點當作「家」，固定亂數種子以便重現。

執行：cd backend && ../.venv/Scripts/python -X utf8 calibrate.py [current|grid]
  current 評估現行參數；grid 比較不同 λ、權重組合與繞路上限
"""
import statistics
import sys
import time

from app.risk import DAY, Weights, cost_sql, linear_risk_sql
from app.routing import SEARCH_MARGIN_DEG, connect

SEED = 0.42
PER_SCHOOL = 2

SCHOOLS_SQL = """
SELECT s.name, (SELECT n.id FROM routing.nodes n ORDER BY n.geom <-> s.geom LIMIT 1) AS target,
       ST_X(s.geom) AS lon, ST_Y(s.geom) AS lat, s.geom
FROM opendata.schools s WHERE s.level = '國小' ORDER BY s.name
"""
HOMES_SQL = """
SELECT n.id, ST_X(n.geom) AS lon, ST_Y(n.geom) AS lat FROM routing.nodes n
WHERE n.geom && ST_Expand(%(geom)s::geometry, 0.016)
  AND ST_DWithin(n.geom::geography, %(geom)s::geography, 1500)
  AND NOT ST_DWithin(n.geom::geography, %(geom)s::geography, 400)
ORDER BY random() LIMIT %(k)s
"""
METRICS_SQL = """
WITH p AS (SELECT edge FROM pgr_dijkstra(%(edges)s, %(s)s, %(t)s, directed => false) WHERE edge > 0)
SELECT SUM(length_m) AS length_m, SUM(hotspot_n) AS hotspots, SUM(unsafe_crossing) AS unsafe,
       SUM(accident_w) AS accidents,
       SUM(length_m * traffic_exposure * (1 - sidewalk_cover)) AS exposed_m,
       COALESCE(SUM(length_m) FILTER (WHERE light_n * 100.0 / GREATEST(length_m, 30) < 2), 0) AS dark_m,
       COALESCE(SUM(length_m) FILTER (WHERE construction), 0) AS construction_m,
       md5(string_agg(e.id::text, ',' ORDER BY e.id)) AS signature
FROM p JOIN routing.edges e ON e.id = p.edge
"""


def sample_pairs(conn):
    conn.execute("SELECT setseed(%s)", (SEED,))
    pairs = []
    for school in conn.execute(SCHOOLS_SQL).fetchall():
        for h in conn.execute(HOMES_SQL, {"geom": school["geom"], "k": PER_SCHOOL}).fetchall():
            pairs.append({"school": school["name"], "s": h["id"], "t": school["target"],
                          "box": (min(h["lon"], school["lon"]), min(h["lat"], school["lat"]),
                                  max(h["lon"], school["lon"]), max(h["lat"], school["lat"]))})
    return pairs


def cost_expr(lam, w, crossing_m, hotspot_m):
    if lam == 0:
        return "length_m"
    return (f"length_m * (1 + {lam} * {linear_risk_sql(w)})"
            f" + {lam} * (unsafe_crossing * {crossing_m} + hotspot_n * {hotspot_m})")


def run(conn, pairs, cost):
    out = []
    for p in pairs:
        x0, y0, x1, y1 = p["box"]
        m = SEARCH_MARGIN_DEG
        edges = (f"SELECT id, source, target, {cost} AS cost FROM routing.edges "
                 f"WHERE geom && ST_MakeEnvelope({x0 - m}, {y0 - m}, {x1 + m}, {y1 + m}, 4326) ORDER BY id")
        r = conn.execute(METRICS_SQL, {"edges": edges, "s": p["s"], "t": p["t"]}).fetchone()
        out.append(r if r and r["length_m"] else None)
    return out


def summarize(label, base, res):
    """與最快路線逐筆比較，回傳摘要。"""
    rows = [(b, r) for b, r in zip(base, res) if b and r]
    detour = [r["length_m"] / b["length_m"] - 1 for b, r in rows]
    extra_min = [(r["length_m"] - b["length_m"]) / 66.7 for b, r in rows]

    def total(k, xs):
        return sum(float(x[k]) for x in xs)
    bs, rs = [b for b, _ in rows], [r for _, r in rows]
    red = {k: 1 - total(k, rs) / max(total(k, bs), 1e-9) for k in ("hotspots", "unsafe", "exposed_m", "dark_m", "accidents")}
    s = {
        "label": label, "n": len(rows),
        "same_as_fastest": sum(b["signature"] == r["signature"] for b, r in rows) / len(rows),
        "detour_median": statistics.median(detour), "detour_p90": sorted(detour)[int(len(detour) * .9)],
        "extra_min_median": statistics.median(extra_min), "extra_min_p90": sorted(extra_min)[int(len(extra_min) * .9)],
        **{f"cut_{k}": v for k, v in red.items()},
        "per_km_exposed": total("exposed_m", rs) / total("length_m", rs) * 1000,
    }
    return s


def show(s):
    print(f"{s['label']:<28} n={s['n']:<4} 同最快 {s['same_as_fastest']:>4.0%}  繞路 中位 {s['detour_median']:>5.1%} p90 {s['detour_p90']:>5.1%}"
          f"（+{s['extra_min_median']:.1f}/{s['extra_min_p90']:.1f} 分）  減少：熱點 {s['cut_hotspots']:>4.0%} "
          f"無號誌穿越 {s['cut_unsafe']:>4.0%} 車道暴露 {s['cut_exposed_m']:>4.0%} 暗路 {s['cut_dark_m']:>4.0%} 事故 {s['cut_accidents']:>4.0%}")


def current(conn, pairs):
    """以 app/risk.py 現行參數（含繞路上限）評估日、夜兩種情況。"""
    from app.risk import MODES, WALK_SPEED_M_PER_MIN
    base = run(conn, pairs, "length_m")
    for night in (False, True):
        chosen = {}
        for mode in ("balanced", "friendly"):
            m = MODES[mode]
            ladder = [(lam, run(conn, pairs, cost_sql(mode, night, lam))) for lam in m.lambdas]
            chosen[mode] = capped(base, ladder, m.cap_pct, m.cap_min * WALK_SPEED_M_PER_MIN / 66.7)
            show(summarize(f"{'夜' if night else '日'} {m.label}", base, chosen[mode]))
        same = [b["signature"] == f["signature"] for b, f in zip(chosen["balanced"], chosen["friendly"]) if b and f]
        print(f"  通學友善與平衡走同一條路的比例：{sum(same) / len(same):.0%}")


# 權重組合：DAY 為現行；TRAFFIC 加重「走在車道上」，適合低年級
PROFILES = {
    "DAY": DAY,
    "TRAFFIC": Weights(traffic=0.55, accident=0.20, darkness=0.05, construction=0.10,
                       women_child=0.05, cctv=0.02, safe_spot=0.03),
}


def capped(base, ladder, cap_pct, cap_min):
    """繞路上限策略：依序嘗試 λ 由大到小，取第一個沒超過上限的結果（都超過就用最快路線）。
    ladder 為 [(λ, 該 λ 的結果)]。上限 = max(最快 × cap_pct, cap_min 分鐘)。"""
    out = []
    for i, b in enumerate(base):
        pick = b
        if b:
            limit = b["length_m"] + max(b["length_m"] * cap_pct, cap_min * 66.7)
            pick = next((res[i] for _, res in ladder if res[i] and res[i]["length_m"] <= limit), b)
        out.append(pick)
    return out


def grid(conn, pairs):
    base = run(conn, pairs, "length_m")
    results = {}
    for name, w in PROFILES.items():
        for crossing_m, hotspot_m in ((120, 80), (200, 120)):
            for lam in (1, 1.5, 2, 3, 4, 6, 8):
                res = run(conn, pairs, cost_expr(lam, w, crossing_m, hotspot_m))
                results[(name, crossing_m, lam)] = res
                show(summarize(f"{name} λ={lam} 穿越{crossing_m}/熱點{hotspot_m}", base, res))
    print("\n繞路上限策略（λ 由大到小，超過上限就降一級）")
    for name in PROFILES:
        for crossing_m in (120, 200):
            for top, cap_pct, cap_min in ((2, .15, 3), (3, .15, 3), (4, .35, 6), (6, .35, 6), (8, .35, 6)):
                ladder = [(lam, results[(name, crossing_m, lam)]) for lam in (8, 6, 4, 3, 2, 1.5, 1) if lam <= top]
                show(summarize(f"{name} 穿越{crossing_m} λ≤{top} 上限{cap_pct:.0%}/{cap_min}分", base, capped(base, ladder, cap_pct, cap_min)))


def main():
    what = sys.argv[1] if len(sys.argv) > 1 else "current"
    with connect() as conn:
        t0 = time.time()
        pairs = sample_pairs(conn)
        print(f"樣本：{len(pairs)} 趟通學行程（{len(pairs) // PER_SCHOOL} 所國小 × {PER_SCHOOL}）")
        {"current": current, "grid": grid}[what](conn, pairs)
        print(f"耗時 {time.time() - t0:.0f} 秒")


if __name__ == "__main__":
    main()
