"""臺北市地址的解析與正規化（ETL 與後端共用）。

地址整理成 (區, 街路段, 巷, 弄, 號, 之號)：去掉里鄰與樓層、全形轉半形、國字轉數字、
`72-1號` 轉 `72之1號`、多個門牌取第一個、異體字統一。段號寫成國字（「四段」），與門牌資料相同。
"""
import re

DISTRICTS = {
    "63000010": "松山區", "63000020": "信義區", "63000030": "大安區", "63000040": "中山區",
    "63000050": "中正區", "63000060": "大同區", "63000070": "萬華區", "63000080": "文山區",
    "63000090": "南港區", "63000100": "內湖區", "63000110": "士林區", "63000120": "北投區",
}
CN_DIGITS = {"〇": 0, "零": 0, "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
FULLWIDTH = str.maketrans("０１２３４５６７８９－–—", "0123456789---")
# 異體字：門牌資料與商業登記可能用不同寫法
VARIANTS = str.maketrans({"台": "臺", "館": "舘", "嵋": "眉"})
CN = "〇零一二三四五六七八九十百"


def cn2num(s):
    """'三十二' → 32；'二七八' → 278（逐位寫法）；'一0一' → 101（國字與數字混寫）。"""
    if "十" not in s and "百" not in s:
        return int("".join(c if c.isdigit() else str(CN_DIGITS[c]) for c in s))
    total, cur = 0, 0
    for c in s:
        if c == "百":
            total += (cur or 1) * 100
            cur = 0
        elif c == "十":
            total += (cur or 1) * 10
            cur = 0
        else:
            cur = int(c) if c.isdigit() else CN_DIGITS[c]
    return total + cur


def num2cn(n):
    """段號 1~19 → 國字（門牌資料的寫法：「四段」）。"""
    units = "一二三四五六七八九"
    return units[n - 1] if n < 10 else "十" + (units[n - 11] if n > 10 else "")


def clean_address(text):
    s = str(text).translate(FULLWIDTH).translate(VARIANTS).replace(" ", "").replace("　", "")
    # 國字數字只在鄰／巷／弄／號／樓／之 的前後才轉換，避免動到路名（八德路、三民路）
    s = re.sub(fr"[{CN}\d]*[{CN}][{CN}\d]*(?=[鄰巷弄號樓之、-])", lambda m: str(cn2num(m.group())), s)
    s = re.sub(r"(?<=\d)-(?=\d)", "之", s)  # 72-1號 → 72之1號
    s = re.sub(f"(?<=之)[{CN}]+", lambda m: str(cn2num(m.group())), s)
    s = re.sub(r"(\d+)段", lambda m: num2cn(int(m.group(1))) + "段", s)
    return s


ADDRESS_RE = re.compile(
    r"^(?:臺北市)?(?P<district>\S{2}區)?"
    r"(?:[^\d路街段巷弄號]{1,4}里)?(?:\d+鄰)?"
    r"(?P<road>.+?(?:路|街|大道)(?:[一二三四五六七八九十]+段)?)"
    r"(?:(?P<lane>\d+)巷)?(?:(?P<alley>\d+)弄)?"
    r"(?P<no>\d+)(?:之(?P<sub>\d+))?(?:[、,及]\d+(?:之\d+)?)*號(?:之(?P<sub2>\d+)(?!樓))?")


def parse_address(text):
    """回傳 (區, 街路段, 巷, 弄, 號, 之號)；巷弄之號沒有時為 0。無法解析回傳 None。"""
    m = ADDRESS_RE.match(clean_address(text))
    if not m:
        return None
    g = m.groupdict()
    return (g["district"], g["road"], int(g["lane"] or 0), int(g["alley"] or 0),
            int(g["no"]), int(g["sub"] or g["sub2"] or 0))


# 搜尋框用：只要有路名即可，巷、弄、號都可省略（「松江路」「松江路170巷」「松江路170巷2號」）
PARTIAL_RE = re.compile(
    r"^(?:臺北市)?(?P<district>\S{2}區)?"
    r"(?:[^\d路街段巷弄號]{1,4}里)?(?:\d+鄰)?"
    r"(?P<road>[^\d]+?(?:路|街|大道)(?:[一二三四五六七八九十]+段)?)"
    r"(?:(?P<lane>\d+)巷)?(?:(?P<alley>\d+)弄)?"
    r"(?:(?P<no>\d+)(?:之(?P<sub>\d+))?號?)?")


def parse_partial(text):
    """回傳 dict(district, road, lane, alley, no, sub)，沒寫的為 None；不像地址回傳 None。"""
    m = PARTIAL_RE.match(clean_address(text))
    if not m:
        return None
    g = m.groupdict()
    return {k: (int(v) if v and v.isdigit() else v) for k, v in g.items()}


def address_label(district, road, lane, alley, no=None, sub=None):
    """組回顯示用地址：'中山區松江路170巷2號'。"""
    return ((district or "") + road + (f"{lane}巷" if lane else "") + (f"{alley}弄" if alley else "")
            + (f"{no}" + (f"之{sub}" if sub else "") + "號" if no else ""))
