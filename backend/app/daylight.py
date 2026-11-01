"""日出日落時間與夜間判斷。

用 NOAA 的太陽位置近似公式計算，誤差約 1～2 分鐘，不需要額外套件。
臺北市範圍小，固定用市中心座標即可。
"""
import math
from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

TAIPEI = ZoneInfo("Asia/Taipei")
TAIPEI_LAT, TAIPEI_LON = 25.04, 121.53
# 日落前 30 分鐘到日出後 30 分鐘視為夜間：涵蓋黃昏光線不足與路燈尚未全亮的時段
NIGHT_MARGIN = timedelta(minutes=30)


def sun_times(day: date, lat=TAIPEI_LAT, lon=TAIPEI_LON):
    """回傳該日的 (日出, 日落)，皆為臺北時間。"""
    g = 2 * math.pi / 365 * (day.timetuple().tm_yday - 1)
    eqtime = 229.18 * (0.000075 + 0.001868 * math.cos(g) - 0.032077 * math.sin(g)
                       - 0.014615 * math.cos(2 * g) - 0.040849 * math.sin(2 * g))
    decl = (0.006918 - 0.399912 * math.cos(g) + 0.070257 * math.sin(g)
            - 0.006758 * math.cos(2 * g) + 0.000907 * math.sin(2 * g)
            - 0.002697 * math.cos(3 * g) + 0.00148 * math.sin(3 * g))
    phi = math.radians(lat)
    # 90.833° 含大氣折射與太陽半徑：太陽上緣碰到地平線
    ha = math.degrees(math.acos(math.cos(math.radians(90.833)) / (math.cos(phi) * math.cos(decl))
                                - math.tan(phi) * math.tan(decl)))
    midnight = datetime.combine(day, time(), timezone.utc)
    rise = midnight + timedelta(minutes=720 - 4 * (lon + ha) - eqtime)
    set_ = midnight + timedelta(minutes=720 - 4 * (lon - ha) - eqtime)
    return rise.astimezone(TAIPEI), set_.astimezone(TAIPEI)


def is_night(when: datetime | None = None):
    """when 不帶時區時視為臺北時間；不指定則用現在。"""
    when = when or datetime.now(TAIPEI)
    when = when.replace(tzinfo=TAIPEI) if when.tzinfo is None else when.astimezone(TAIPEI)
    rise, set_ = sun_times(when.date())
    return when < rise + NIGHT_MARGIN or when >= set_ - NIGHT_MARGIN
