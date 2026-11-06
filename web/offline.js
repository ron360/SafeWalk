/* 導航途中斷線也能繼續（不需要網路的部分）。
   - 開始導航時，後端 /corridor 給的「路線周圍 300 公尺路網」存在這支手機（IndexedDB）
   - 斷線時偏離路線：在這個小範圍路網上自己跑最短路徑（與伺服器相同的路段成本），並產生轉彎提示
   - 導航中重新整理或不小心關掉頁面：可以從手機裡存的行程繼續
   app.js 透過 window.Offline 使用。 */
'use strict';

window.Offline = (() => {
  /* ---------- 幾何（公尺，臺北緯度的平面近似，與 app.js 相同） ---------- */
  const KX = 111320 * Math.cos(25.05 * Math.PI / 180), KY = 110540;
  const dist = (a, b) => Math.hypot((a[0] - b[0]) * KX, (a[1] - b[1]) * KY);
  const bearing = (a, b) => (Math.atan2((b[0] - a[0]) * KX, (b[1] - a[1]) * KY) * 180 / Math.PI + 360) % 360;
  function lineDistance(pts, q) {
    let best = Infinity;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const vx = (b[0] - a[0]) * KX, vy = (b[1] - a[1]) * KY, wx = (q[0] - a[0]) * KX, wy = (q[1] - a[1]) * KY;
      const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy || 1)));
      best = Math.min(best, Math.hypot(wx - vx * t, wy - vy * t));
    }
    return best;
  }

  /* ---------- 最短路徑（無向圖，與後端 pgr_dijkstra directed => false 相同） ---------- */
  function graphOf(c) {
    if (c._adj) return c._adj;
    const adj = new Map();
    c.edges.forEach((e, i) => {
      for (const v of [e.s, e.t]) { if (!adj.has(v)) adj.set(v, []); adj.get(v).push(i); }
    });
    Object.defineProperty(c, '_adj', { value: adj });  // 不存進 IndexedDB
    return adj;
  }
  function nearestNode(c, p, maxM) {
    let best = null, bd = maxM;
    for (const [id, xy] of Object.entries(c.nodes)) {
      const d = dist(xy, p);
      if (d < bd) { bd = d; best = Number(id); }
    }
    return best;
  }
  function dijkstra(c, from, to) {
    const adj = graphOf(c), cost = new Map([[from, 0]]), prev = new Map(), heap = [[0, from]];
    const push = x => { heap.push(x); let i = heap.length - 1; while (i) { const j = (i - 1) >> 1; if (heap[j][0] <= heap[i][0]) break; [heap[i], heap[j]] = [heap[j], heap[i]]; i = j; } };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last; let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1; let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[i], heap[m]] = [heap[m], heap[i]]; i = m;
        }
      }
      return top;
    };
    while (heap.length) {
      const [d, v] = pop();
      if (v === to) break;
      if (d > cost.get(v)) continue;
      for (const i of adj.get(v) || []) {
        const e = c.edges[i], w = e.s === v ? e.t : e.s, nd = d + e.c;
        if (nd < (cost.has(w) ? cost.get(w) : Infinity)) { cost.set(w, nd); prev.set(w, [v, i]); push([nd, w]); }
      }
    }
    if (!cost.has(to)) return null;
    const path = [];  // [[出發節點, 路段索引], …] 依行走順序
    for (let v = to; v !== from; v = prev.get(v)[0]) path.push(prev.get(v));
    return path.reverse();
  }

  /* ---------- 轉彎提示（移植自 backend/app/navigation.py，規則相同） ---------- */
  const TURN_DEG = 35, UTURN_DEG = 150, MIN_STEP_M = 15;
  const UNNAMED = { footway: '人行道', pedestrian: '徒步區', path: '步道', steps: '階梯',
    residential: '巷弄', living_street: '巷弄', service: '通道' };
  const turnOf = (a, b) => ((b - a + 180) % 360 + 360) % 360 - 180;
  const labelOf = s => s.name || UNNAMED[s.highway] || '前方道路';
  const actionOf = a => Math.abs(a) < TURN_DEG ? 'straight' : Math.abs(a) >= UTURN_DEG ? 'uturn' : a > 0 ? 'right' : 'left';
  function instruction(s) {
    const road = s.road, d = s.distance_m;
    if (s.action === 'depart') return `開始導航，沿${road}走 ${d} 公尺`;
    if (s.action === 'straight') return `繼續直走，進入${road}`;
    if (s.action === 'uturn') return `迴轉，沿${road}走 ${d} 公尺`;
    return `${s.action === 'right' ? '右' : '左'}轉進入${road}，走 ${d} 公尺`;
  }
  function buildSteps(segments) {
    const steps = []; let along = 0;
    for (const seg of segments) {
      const length = seg.length_m;
      if (seg.az_in === null) { along += length; continue; }
      if (!steps.length) {
        steps.push({ action: 'depart', road: labelOf(seg), distance_m: length, start_m: 0, lon: seg.lon, lat: seg.lat, _az: seg.az_out });
      } else {
        const prev = steps[steps.length - 1], action = actionOf(turnOf(prev._az, seg.az_in));
        const sameRoad = seg.name !== null && seg.name === prev.road;
        if ((action === 'straight' && (sameRoad || length < MIN_STEP_M || prev.road === labelOf(seg)))
            || (length < MIN_STEP_M && prev.distance_m >= MIN_STEP_M)) {
          prev.distance_m += length;
          if (seg.az_out !== null) prev._az = seg.az_out;
        } else {
          steps.push({ action, road: labelOf(seg), distance_m: length, start_m: along, lon: seg.lon, lat: seg.lat,
            _az: seg.az_out !== null ? seg.az_out : prev._az });
        }
      }
      along += length;
    }
    for (const s of steps) {
      delete s._az;
      s.distance_m = Math.round(s.distance_m); s.start_m = Math.round(s.start_m);
      s.instruction = instruction(s);
    }
    if (steps.length) steps.push({ action: 'arrive', road: '', distance_m: 0, start_m: Math.round(along), lon: null, lat: null, instruction: '即將抵達目的地' });
    return steps;
  }

  /* ---------- 離線重新規劃 ---------- */
  // 從 from 到 to（[lon, lat]）；起點離路網超過 150 公尺（已走出下載範圍）時回傳 null
  function plan(c, from, to, base) {
    if (!c || !c.edges || !c.edges.length) return null;
    const s = nearestNode(c, from, 150), t = nearestNode(c, to, 400);
    if (s === null || t === null) return null;
    if (s === t) return null;
    const path = dijkstra(c, s, t);
    if (!path) return null;
    const coords = [], segments = [];
    let length = 0;
    for (const [v, i] of path) {
      const e = c.edges[i], at = c.nodes[v];
      // 路段幾何方向不一定與行走方向一致：哪一端靠近出發節點就從哪一端開始
      const g = dist(e.g[0], at) <= dist(e.g[e.g.length - 1], at) ? e.g : [...e.g].reverse();
      const ok = g.length >= 2 && dist(g[0], g[1]) > 0;
      segments.push({ name: e.n, highway: e.h, length_m: e.l, lon: g[0][0], lat: g[0][1],
        az_in: ok ? bearing(g[0], g[1]) : null, az_out: ok ? bearing(g[g.length - 2], g[g.length - 1]) : null });
      coords.push(...(coords.length ? g.slice(1) : g));
      length += e.l;
    }
    const near = (list, m) => (list || []).filter(x => lineDistance(coords, [x.lon, x.lat]) <= m);
    return {
      ...base, offline: true,
      geometry: { type: 'LineString', coordinates: coords },
      length_m: length, minutes: Math.round(length / 66.7 * 10) / 10,
      steps: buildSteps(segments),
      hotspot_points: near(c.hotspots, 20), stores: near(c.stores, 50), police: near(c.police, 100),
    };
  }

  /* ---------- 存在手機裡的行程（IndexedDB） ---------- */
  let dbp = null;
  function idb() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        const req = indexedDB.open('safewalk', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbp;
  }
  async function kv(mode, fn) {
    try {
      const db = await idb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', mode), req = fn(tx.objectStore('kv'));
        tx.oncomplete = () => resolve(req && req.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    } catch (e) { console.warn('離線資料存取失敗', e); return undefined; }  // 無痕模式等：導航照常，只是沒有離線備援
  }
  const RESUME_MS = 3 * 3600e3;  // 3 小時內的行程才提供「繼續導航」

  return {
    plan,
    saveTrip: trip => kv('readwrite', s => s.put({ ...trip, savedAt: Date.now() }, 'trip')),
    clearTrip: () => kv('readwrite', s => s.delete('trip')),
    async loadTrip() {
      const t = await kv('readonly', s => s.get('trip'));
      return t && Date.now() - t.savedAt < RESUME_MS ? t : null;
    },
  };
})();
