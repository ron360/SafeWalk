"""推薦理由：把路線與最快路線的差異，用句型模板組成看得懂的說明。

不使用 AI 模型；同樣的資料一定產生同樣的句子，可重現、可驗證。
"""
from .risk import MODE_LABELS


def _diff_phrases(route, base):
    """回傳「換到了什麼」的片語清單，依重要程度排序。"""
    out = []
    d = base["hotspots"] - route["hotspots"]
    if d > 0:
        out.append(f"避開 {d} 處事故熱點")
    d = base["unsafe_crossings"] - route["unsafe_crossings"]
    if d > 0:
        out.append(f"少穿越 {d} 個無號誌大路口")
    if route["construction_m"] < base["construction_m"] - 20:
        out.append(f"少走 {round(base['construction_m'] - route['construction_m'])} 公尺施工路段")
    d = base["women_child_zones"] - route["women_child_zones"]
    if d > 0:
        out.append(f"避開 {d} 處婦幼安全警示區域")
    d = route["sidewalk_share"] - base["sidewalk_share"]
    if d >= 0.1:
        out.append(f"有人行空間的路段比例提高 {round(d * 100)}%")
    d = base["accidents"] - route["accidents"]
    if d >= 3:
        out.append(f"沿途事故紀錄少 {d} 件")
    return out


def _passes_phrases(route):
    out = []
    if route["signalized"]:
        out.append(f"{route['signalized']} 個號誌化路口")
    if route["stores"]:
        out.append(f"{len(route['stores'])} 間 24 小時超商")
    if route["police"]:
        out.append(f"{len(route['police'])} 間派出所")
    return out


def explain(route, base):
    """route 與 base（最快路線）皆為 routing.plan() 的結果。"""
    label = MODE_LABELS[route["mode"]]
    passes = _passes_phrases(route)
    passes_text = f"途經 {'、'.join(passes)}" if passes else ""

    if route["mode"] == "fastest":
        parts = [f"最快路線，步行約 {round(route['minutes'])} 分鐘"]
        if route["hotspots"]:
            parts.append(f"會經過 {route['hotspots']} 處事故熱點")
        if route["unsafe_crossings"]:
            parts.append(f"需穿越 {route['unsafe_crossings']} 個無號誌大路口")
        if passes_text:
            parts.append(passes_text)
        return "，".join(parts) + "。"

    extra = round(route["minutes"] - base["minutes"])
    gains = _diff_phrases(route, base)
    if not gains:
        return f"{label}路線與最快路線相近，步行約 {round(route['minutes'])} 分鐘" + \
               (f"，{passes_text}" if passes_text else "") + "。"
    head = f"多走 {extra} 分鐘，換到：" if extra > 0 else "時間幾乎相同，但能："
    tail = f"。{passes_text}" if passes_text else ""
    return head + "、".join(gains) + tail + "。"
