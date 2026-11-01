"""把路線的路段序列整理成語音導航的轉彎指示。

相鄰路段若路名相同、且轉角小於 TURN_DEG，就合併成同一步；
很短的路段（例如穿越道、路口連接段）併入前一步，避免指示太瑣碎。
"""
TURN_DEG = 35       # 小於此角度視為直行
UTURN_DEG = 150
MIN_STEP_M = 15     # 短於此長度的路段不單獨成為一步

UNNAMED = {
    "footway": "人行道", "pedestrian": "徒步區", "path": "步道", "steps": "階梯",
    "residential": "巷弄", "living_street": "巷弄", "service": "通道",
}


def _turn(az_from, az_to):
    """回傳轉角（−180~180，正值為右轉）。"""
    return (az_to - az_from + 180) % 360 - 180


def _label(seg):
    return seg["name"] or UNNAMED.get(seg["highway"], "前方道路")


def _action(angle):
    if abs(angle) < TURN_DEG:
        return "straight"
    if abs(angle) >= UTURN_DEG:
        return "uturn"
    return "right" if angle > 0 else "left"


def build_steps(segments):
    """segments 依行走順序排列，每段含 name、highway、length_m、az_in、az_out、lon、lat。

    回傳 [{action, road, distance_m, start_m, lon, lat, instruction}]；
    start_m 為該步起點距出發點的累計距離，前端用來在接近時播報。
    """
    steps, along = [], 0.0
    for seg in segments or []:
        length = seg["length_m"]
        if seg["az_in"] is None:  # 退化路段（起訖點相同）
            along += length
            continue
        if not steps:
            steps.append({"action": "depart", "road": _label(seg), "distance_m": length,
                          "start_m": 0.0, "lon": seg["lon"], "lat": seg["lat"], "_az": seg["az_out"]})
        else:
            prev = steps[-1]
            action = _action(_turn(prev["_az"], seg["az_in"]))
            same_road = seg["name"] is not None and seg["name"] == prev["road"]
            if action == "straight" and (same_road or length < MIN_STEP_M or prev["road"] == _label(seg)) \
                    or length < MIN_STEP_M and prev["distance_m"] >= MIN_STEP_M:
                prev["distance_m"] += length
                if seg["az_out"] is not None:
                    prev["_az"] = seg["az_out"]
            else:
                steps.append({"action": action, "road": _label(seg), "distance_m": length,
                              "start_m": along, "lon": seg["lon"], "lat": seg["lat"],
                              "_az": seg["az_out"] if seg["az_out"] is not None else prev["_az"]})
        along += length

    for s in steps:
        s.pop("_az")
        s["distance_m"] = round(s["distance_m"])
        s["start_m"] = round(s["start_m"])
        s["instruction"] = _instruction(s)
    if steps:
        steps.append({"action": "arrive", "road": "", "distance_m": 0, "start_m": round(along),
                      "lon": None, "lat": None, "instruction": "即將抵達目的地"})
    return steps


def _instruction(s):
    road, d = s["road"], s["distance_m"]
    if s["action"] == "depart":
        return f"開始導航，沿{road}走 {d} 公尺"
    if s["action"] == "straight":
        return f"繼續直走，進入{road}"
    if s["action"] == "uturn":
        return f"迴轉，沿{road}走 {d} 公尺"
    side = "右" if s["action"] == "right" else "左"
    return f"{side}轉進入{road}，走 {d} 公尺"
