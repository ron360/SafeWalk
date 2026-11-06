/* SafeWalk 使用者版。路線、據點、學校、熱點皆來自後端 API；
   分享與 SOS 先用手機內建的分享／簡訊功能送出（不需後端），之後再接 Firebase 推播。
   網址加上 ?sim 可在電腦上模擬步行測試導航。 */
'use strict';

const API = '';  // 與後端同源（FastAPI 以 /app 提供本頁）
const ORDER = ['fastest', 'balanced', 'friendly'];
const STYLE = {
  fastest:  { stroke: '#7a7a7d', dash: '9 6', text: '#5d5d60', fit: '白天、趕時間、家長陪同', at: 0.3 },
  balanced: { stroke: '#749dc4', dash: null,  text: '#416180', fit: '一般日常通學', at: 0.5 },
  friendly: { stroke: '#2c455d', dash: null,  text: '#1d2d3d', fit: '低年級、夜間、獨自通學', at: 0.7 },
};
const RED = 'oklch(0.56 0.19 27)', STEEL = '#416180';
const WALK_M_PER_MIN = 66.7;
const HOLD_MS = 3000;
const FENCE_BUFFER_M = 50;   // 進入校園圍籬 50 公尺內即視為到校（路網通常只到校門外的馬路）
const OFF_ROUTE_M = 40;      // 連續 3 次 GPS 定位離路線超過此距離就重新規劃
const SIM_M_PER_S = 14;      // 模擬步行：約 10 倍速
const TAIPEI_BBOX = [121.45, 24.95, 121.67, 25.22];
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const SIM = new URLSearchParams(location.search).has('sim');
const ARROW = {
  right: ['m15 14 5-5-5-5', 'M4 20v-7a4 4 0 0 1 4-4h12'],
  left: ['m9 14-5-5 5-5', 'M20 20v-7a4 4 0 0 0-4-4H4'],
  uturn: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
  up: ['m5 12 7-7 7 7', 'M12 19V5'],
};

/* ---------- 偏好設定（只存在這支手機） ---------- */
const PREF_KEY = 'safewalk.prefs.v1';
const LAYER_DEFAULT = { police: true, store: true, hot: true, fence: true };
const P = loadPrefs();
function loadPrefs() {
  const base = { contacts: [], places: [], recent: [], voice: true, remind: true, layers: { ...LAYER_DEFAULT } };
  let p;
  try { p = { ...base, ...JSON.parse(localStorage.getItem(PREF_KEY) || '{}') }; } catch (e) { p = base; }
  // 舊版只存一個「家」：搬進常用地點
  if (p.home) {
    if (!p.places.some(x => x.id === 'home')) p.places.unshift({ id: 'home', label: '家', name: p.home.addr || '自訂的位置', addr: '', lon: p.home.lon, lat: p.home.lat });
    delete p.home;
  }
  p.layers = { ...LAYER_DEFAULT, ...p.layers };
  for (const x of p.places) x.addr = (x.addr || '').replace(/^地址 · /, '');  // 舊格式的地址前綴
  return p;
}
// toCloud：登入時同步到帳號（account.js 設定 SafeWalk.onSave）
function savePrefs(toCloud = true) {
  try { localStorage.setItem(PREF_KEY, JSON.stringify(P)); } catch (e) { /* 私密模式等情況無法儲存 */ }
  if (toCloud && window.SafeWalk && window.SafeWalk.onSave) window.SafeWalk.onSave();
}

const S = {
  from: null, to: null, routes: null, mode: 'friendly', night: false, depart: null,
  loading: false, error: '', spots: [], hotspots: [],
  view: 'home', panel: null, spot: null, picking: null, sheetMin: false,
  edit: { field: 'to', from: '', to: '', fromSel: null, toSel: null, results: [], msg: '' },
  nearOnly: false,
  near: null,     // 還沒查路線時，目前位置 500 公尺內的據點與事故熱點：{ center, spots, hotspots }
  placeEdit: null,  // 常用地點編輯中的資料
  nav: null, arrived: false, toast: null,
  invite: null,     // 新增緊急聯絡人：{ q, msg, ok, notFound, busy }
  sharePick: null,  // 開始導航前選擇分享對象：{ route, key, dest, sel: Set(uid) }
  share: null,      // 導航中的行程分享：{ names }
  family: null,     // 正在看的家人行程 id
  prevView: null,
  removing: null,   // 要解除的聯絡人或邀請 id（按兩次才刪除）
  sos: { hold: 0, type: null, police: null, pos: null },
  gps: null,  // 最近一次定位 [lon, lat]
  pin: null,  // 在地圖上點選的地點（設為家／前往）
  follow: 'off',  // 導航時地圖跟隨：heading 朝前進方向、north 北方朝上、off 使用者自行拖動
};

/* ---------- 幾何工具（公尺，臺北緯度的平面近似） ---------- */
const KX = 111320 * Math.cos(25.05 * Math.PI / 180), KY = 110540;
const dist = (a, b) => Math.hypot((a[0] - b[0]) * KX, (a[1] - b[1]) * KY);
const lineOf = r => r.geometry.type === 'LineString' ? r.geometry.coordinates : r.geometry.coordinates.flat();
function cumulative(pts) {
  const c = [0];
  for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + dist(pts[i - 1], pts[i]));
  return c;
}
function pointAt(pts, cum, d) {
  for (let i = 1; i < pts.length; i++) {
    if (cum[i] >= d) {
      const t = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
      return { p: [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t], i };
    }
  }
  return { p: pts[pts.length - 1], i: pts.length };
}
function project(pts, cum, q) {
  let best = { d: Infinity, along: 0 };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const vx = (b[0] - a[0]) * KX, vy = (b[1] - a[1]) * KY, wx = (q[0] - a[0]) * KX, wy = (q[1] - a[1]) * KY;
    const l2 = vx * vx + vy * vy || 1;
    const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / l2));
    const d = Math.hypot(wx - vx * t, wy - vy * t);
    if (d < best.d) best = { d, along: cum[i - 1] + t * Math.sqrt(l2) };
  }
  return best;
}
function inRing(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const polysOf = g => !g ? [] : g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
function fenceDistance(p, g) {
  const polys = polysOf(g);
  if (polys.some(poly => inRing(p, poly[0]) && !poly.slice(1).some(h => inRing(p, h)))) return 0;
  return Math.min(Infinity, ...polys.map(poly => project(poly[0], cumulative(poly[0]), p).d));
}
const inTaipei = p => p[0] >= TAIPEI_BBOX[0] && p[0] <= TAIPEI_BBOX[2] && p[1] >= TAIPEI_BBOX[1] && p[1] <= TAIPEI_BBOX[3];

/* ---------- 時間 ---------- */
const pad = n => String(n).padStart(2, '0');
const hhmm = d => pad(d.getHours()) + ':' + pad(d.getMinutes());
function departDate() {
  const d = new Date();
  if (S.depart) { const [h, m] = S.depart.split(':'); d.setHours(+h, +m, 0, 0); }
  return d;
}
function eta(minutes) { const d = S.nav ? new Date() : departDate(); d.setMinutes(d.getMinutes() + Math.round(minutes)); return hhmm(d); }
const isoLocal = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

/* ---------- API ---------- */
// body 有值時用 POST 送 JSON；timeout（毫秒）到了還沒回應就當成連不上
async function api(path, params, { body, timeout } = {}) {
  let res;
  const ctl = timeout ? new AbortController() : null, timer = ctl && setTimeout(() => ctl.abort(), timeout);
  try {
    res = await fetch(API + path + (params ? '?' + new URLSearchParams(params) : ''), body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl && ctl.signal }
      : { signal: ctl && ctl.signal });
  } catch (e) { throw new Error('無法連線到伺服器，請確認網路或稍後再試'); }
  finally { clearTimeout(timer); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || res.statusText);
  return res.json();
}

async function loadRoutes() {
  if (!S.from || !S.to) return;
  S.view = 'routes'; S.loading = true; S.error = ''; S.routes = null; S.spot = null;
  render(); drawMap(true);
  try {
    const q = { from_lat: S.from.lat, from_lon: S.from.lon, to_lat: S.to.lat, to_lon: S.to.lon };
    if (S.depart) q.depart_at = isoLocal(departDate());
    const res = await api('/routes', q);
    S.routes = Object.fromEntries(res.routes.map(r => [r.mode, r]));
    S.night = res.night;
    await loadContext();
  } catch (e) {
    S.error = e.message === 'Not Found' ? '這兩個地點之間找不到可步行的路線' : e.message;
  }
  S.loading = false;
  render(); drawMap(true);
}

// 沿線的安心據點與事故熱點
async function loadContext() {
  const all = ORDER.flatMap(m => lineOf(S.routes[m]));
  const lons = all.map(p => p[0]), lats = all.map(p => p[1]);
  const box = [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
  const c = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
  const radius = Math.min(2000, Math.round(Math.max(...all.map(p => dist(p, c))) + 250));
  const m = 0.003;
  const [spots, ov] = await Promise.all([
    api('/safe-spots', { lat: c[1], lon: c[0], radius_m: radius, limit: 500 }),
    api('/overlays', { min_lon: box[0] - m, min_lat: box[1] - m, max_lon: box[2] + m, max_lat: box[3] + m }),
  ]);
  S.spots = spots.map((s, i) => ({ ...s, id: 's' + i }));
  const lines = ORDER.map(k => { const pts = lineOf(S.routes[k]); return [pts, cumulative(pts)]; });
  S.hotspots = ov.accident_hotspots.map(h => ({ n: h.n, p: h.geometry.coordinates }))
    .filter(h => lines.some(([pts, cum]) => project(pts, cum, h.p).d < 150));
}

// 還沒查路線時：目前位置 500 公尺內的派出所、超商與事故熱點；走超過 150 公尺再重新抓
const NEAR_M = 500, NEAR_REFRESH_M = 150;
let nearLoading = false;
async function loadNear(p) {
  if (nearLoading || (S.near && dist(S.near.center, p) < NEAR_REFRESH_M)) return;
  nearLoading = true;
  try {
    const dx = NEAR_M / KX, dy = NEAR_M / KY;
    const [spots, ov] = await Promise.all([
      api('/safe-spots', { lat: p[1], lon: p[0], radius_m: NEAR_M, limit: 200 }),
      api('/overlays', { min_lon: p[0] - dx, min_lat: p[1] - dy, max_lon: p[0] + dx, max_lat: p[1] + dy }),
    ]);
    S.near = {
      center: p,
      spots: spots.map((x, i) => ({ ...x, id: 'n' + i })),
      hotspots: ov.accident_hotspots.map(h => ({ n: h.n, p: h.geometry.coordinates })).filter(h => dist(h.p, p) <= NEAR_M),
    };
    if (!S.routes && !S.nav && S.view !== 'family') drawMap();
  } catch (e) { /* 沒網路或伺服器休眠：下次定位再試 */ }
  nearLoading = false;
}

/* ---------- 定位 ---------- */
function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('這個裝置不支援定位'));
    navigator.geolocation.getCurrentPosition(
      p => resolve([p.coords.longitude, p.coords.latitude]),
      e => reject(new Error(e.code === 1 ? '沒有定位權限，請在瀏覽器設定允許定位' : '暫時無法取得目前位置')),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 });
  });
}
// 臺北市以外（目前位置、地圖點選、搜尋）一律顯示這句
const OUTSIDE_MSG = 'SafeWalk 目前僅支援臺北市的路網與安全資料';
// 是否在臺北市：後端用行政界線判斷；連不到後端時退回粗略的經緯度範圍
async function placeAt(p) {
  try { return await api('/reverse', { lat: p[1], lon: p[0] }); }
  catch (e) { return { name: '地圖上選的位置', kind: 'point', lon: p[0], lat: p[1], outside: !inTaipei(p) }; }
}
async function myLocationPlace() {
  const p = await getPosition();
  S.gps = p; drawMe();
  const r = await placeAt(p);
  if (r.outside) throw Object.assign(new Error(OUTSIDE_MSG), { outside: true });
  const addr = r.kind === 'point' ? '目前 GPS 定位' : `目前位置 · ${r.name}${r.address ? '（' + r.address + '）' : ''}`;
  return { name: '我的位置', addr, glyph: '定', kind: 'gps', lon: p[0], lat: p[1] };
}

/* ---------- 地圖 ---------- */
// leaflet-rotate：兩指旋轉（電腦上按住 Shift 拖曳）；指北針按鈕由我們自己畫
const map = L.map('map', { zoomControl: false, rotate: true, touchRotate: true, shiftKeyRotate: true, rotateControl: false, bearing: 0 })
  .setView([25.045, 121.535], 13);
L.tileLayer(TILES, { attribution: '© OpenStreetMap', maxZoom: 19 }).addTo(map);
const layers = { pin: L.layerGroup().addTo(map), fence: L.layerGroup().addTo(map), routes: L.layerGroup().addTo(map), hot: L.layerGroup().addTo(map),
  spots: L.layerGroup().addTo(map), labels: L.layerGroup().addTo(map), ends: L.layerGroup().addTo(map), me: L.layerGroup().addTo(map) };
const icon = html => L.divIcon({ html, className: '', iconSize: null });
let meMarker = null;

// 點地圖都先放大頭針並查出地址：一般時候可「設為家／前往」，選位置模式下按「確定」才採用
map.on('click', e => dropPin(e.latlng));

async function dropPin(ll) {
  if (S.view === 'nav' || S.panel) return;  // 開著面板（含確認位置）時不放大頭針
  const p = { lon: ll.lng, lat: ll.lat };
  if (!inTaipei([p.lon, p.lat])) { clearPin(); renderOverlay(); return toast(OUTSIDE_MSG); }
  S.spot = null;
  S.pin = { name: '查詢地點中…', addr: '', glyph: '點', kind: 'point', loading: true, ...p };
  drawPin(); renderOverlay();
  const r = await placeAt([p.lon, p.lat]);
  if (!S.pin || S.pin.lon !== p.lon) return;  // 已經點了別處
  if (r.outside) { clearPin(); renderOverlay(); return toast(OUTSIDE_MSG); }
  S.pin = { ...toPlace(r), ...p };
  renderOverlay();
}
function drawPin() {
  layers.pin.clearLayers();
  if (S.pin) L.marker([S.pin.lat, S.pin.lon], { icon: icon('<div class="m-pin"></div>'), interactive: false, zIndexOffset: 1100 }).addTo(layers.pin);
}
function clearPin() { S.pin = null; drawPin(); }

function currentRoute() { return S.nav ? S.nav.route : S.routes && S.routes[S.mode]; }
function spotDistances() {
  const r = currentRoute();
  if (!r) return S.near ? S.near.spots : [];
  const pts = lineOf(r), cum = cumulative(pts);
  return S.spots.map(s => ({ ...s, toRoute: Math.round(project(pts, cum, [s.lon, s.lat]).d) }));
}
// 預設顯示路線 150 公尺內的據點；開啟篩選後只留 100 公尺內
function visibleSpots() {
  return spotDistances().filter(s => P.layers[s.kind === 'police' ? 'police' : 'store'] && s.toRoute <= (S.nearOnly ? 100 : 150));
}

function wide() { return innerWidth >= 760; }
function fitPadding() {
  return wide() ? { paddingTopLeft: [440, 40], paddingBottomRight: [90, 40] }
    : { paddingTopLeft: [30, $('top').offsetHeight + 40], paddingBottomRight: [80, sheetHeight() + 30] };
}

let famMarker = null;
function drawFamily(fit) {
  for (const k of ['fence', 'routes', 'hot', 'spots', 'labels', 'ends']) layers[k].clearLayers();
  famMarker = null;
  const t = currentFamilyTrip(); if (!t) return;
  const ll = t.route.map(p => [p[1], p[0]]);
  if (ll.length) {
    L.polyline(ll, { color: '#fff', weight: 12, interactive: false }).addTo(layers.routes);
    L.polyline(ll, { color: STYLE.friendly.stroke, weight: 7, interactive: false }).addTo(layers.routes);
  }
  if (t.dest) L.marker([t.dest.lat, t.dest.lon], { icon: icon(`<div class="m-school"><div>終</div><i></i><span>${esc(t.dest.name)}</span></div>`), interactive: false }).addTo(layers.ends);
  if (t.pos) {
    famMarker = L.marker([t.pos.lat, t.pos.lon], { icon: icon(`<div class="m-fam">${esc((t.ownerName || '?').slice(0, 1))}</div>`), zIndexOffset: 1200, interactive: false }).addTo(layers.ends);
  }
  if (fit) {
    const pts = [...ll, ...(t.pos ? [[t.pos.lat, t.pos.lon]] : [])];
    if (pts.length) map.fitBounds(L.latLngBounds(pts), { ...fitPadding(), maxZoom: 17 });
  }
}

function drawMap(fit) {
  if (S.view === 'family') return drawFamily(fit);
  for (const k of ['fence', 'routes', 'hot', 'spots', 'labels', 'ends']) layers[k].clearLayers();
  if (S.to) {
    if (S.to.fence && P.layers.fence) L.geoJSON(S.to.fence, { style: { color: '#94bce3', weight: 1, dashArray: '3 3', fillColor: '#e0e6ee', fillOpacity: .7 }, interactive: false }).addTo(layers.fence);
    L.marker([S.to.lat, S.to.lon], { icon: icon(`<div class="m-school"><div>${S.to.fence ? '校' : '終'}</div><i></i><span>${esc(S.to.name)}</span></div>`), interactive: false }).addTo(layers.ends);
  }
  if (S.from && !S.nav) L.marker([S.from.lat, S.from.lon], { icon: icon('<div class="m-from"></div>'), interactive: false }).addTo(layers.ends);
  const navRoute = S.nav && S.nav.route;
  if (S.routes || navRoute) {
    const list = navRoute ? [[S.nav.key, navRoute]] : [...ORDER.filter(m => m !== S.mode), S.mode].map(m => [m, S.routes[m]]);
    for (const [m, r] of list) {
      const sel = navRoute || m === S.mode, st = STYLE[m] || STYLE.friendly;
      const ll = lineOf(r).map(p => [p[1], p[0]]);
      L.polyline(ll, { color: '#fff', weight: sel ? 12 : 8, opacity: 1, interactive: false }).addTo(layers.routes);
      const line = L.polyline(ll, { color: sel ? st.stroke : '#b9c6d3', weight: sel ? 7 : 4.5, dashArray: st.dash, opacity: 1, lineJoin: 'round', bubblingMouseEvents: false }).addTo(layers.routes);
      if (!navRoute) line.on('click', () => selectMode(m));
    }
    if (navRoute) S.nav.doneLine = L.polyline([], { color: '#b7b7ba', weight: 7, interactive: false }).addTo(layers.routes);
    else {
      for (const m of ORDER) {
        const r = S.routes[m], pts = lineOf(r), cum = cumulative(pts);
        const p = pointAt(pts, cum, cum[cum.length - 1] * STYLE[m].at).p, on = m === S.mode;
        const st = on ? `background:${STYLE[m].text};color:#fff;border-color:${STYLE[m].text}` : '';
        L.marker([p[1], p[0]], { icon: icon(`<div class="m-label" style="${st}"><b>${Math.round(r.minutes)} 分</b><span>${r.label}</span></div>`), zIndexOffset: on ? 900 : 800 })
          .on('click', () => selectMode(m)).addTo(layers.labels);
      }
    }
    const r = currentRoute(), pts = lineOf(r), cum = cumulative(pts);
    for (const h of P.layers.hot ? S.hotspots : []) {
      const near = project(pts, cum, h.p).d < 20;
      L.marker([h.p[1], h.p[0]], { icon: icon(`<div class="m-hot ${near ? '' : 'dim'}" title="事故熱點"><span><b>!</b></span></div>`), interactive: false }).addTo(layers.hot);
    }
    for (const s of visibleSpots()) {
      const kind = s.kind === 'police' ? 'police' : 'store';
      L.marker([s.lat, s.lon], { icon: icon(`<div class="m-spot ${kind}">${kind === 'police' ? '警' : '店'}</div>`) })
        .on('click', () => { S.spot = s.id; renderOverlay(); }).addTo(layers.spots);
    }
    if (fit && !S.nav) map.setBearing(0);
    if (fit) map.fitBounds(L.latLngBounds(list.flatMap(([, rr]) => lineOf(rr).map(p => [p[1], p[0]]))), { ...fitPadding(), maxZoom: 17 });
  } else {
    drawNear();
  }
  if (!S.routes && !navRoute && fit && (S.from || S.to)) {
    const pts = [S.from, S.to].filter(Boolean).map(p => [p.lat, p.lon]);
    if (pts.length === 1) map.setView(pts[0], 16); else map.fitBounds(pts, { ...fitPadding(), maxZoom: 16 });
  }
  drawMe();
}

// 還沒查路線時的據點與熱點（依圖層開關）
function drawNear() {
  if (!S.near) return;
  for (const h of P.layers.hot ? S.near.hotspots : []) {
    L.marker([h.p[1], h.p[0]], { icon: icon('<div class="m-hot" title="事故熱點"><span><b>!</b></span></div>'), interactive: false }).addTo(layers.hot);
  }
  for (const s of S.near.spots) {
    const kind = s.kind === 'police' ? 'police' : 'store';
    if (!P.layers[kind]) continue;
    L.marker([s.lat, s.lon], { icon: icon(`<div class="m-spot ${kind}">${kind === 'police' ? '警' : '店'}</div>`) })
      .on('click', () => { S.spot = s.id; renderOverlay(); }).addTo(layers.spots);
  }
}

function mePos() { return S.nav ? S.nav.me : S.gps; }
function drawMe() {
  const p = mePos();
  if (!p) { layers.me.clearLayers(); meMarker = null; return; }
  if (!meMarker) meMarker = L.marker([p[1], p[0]], { icon: icon('<div class="m-me"><span class="hd"></span><i></i></div>'), interactive: false, zIndexOffset: 1000 }).addTo(layers.me);
  else meMarker.setLatLng([p[1], p[0]]);
  refreshHeading();
}

/* ---------- 方向：站著用手機指南針，走動時用 GPS 行進方向 ---------- */
const H = { compass: null, course: null, courseAt: 0, value: null, compassOn: false, last: null };
const wrap180 = a => ((a % 360) + 540) % 360 - 180;
const bearingOf = (a, b) => (Math.atan2((b[0] - a[0]) * KX, (b[1] - a[1]) * KY) * 180 / Math.PI + 360) % 360;
function screenAngle() { return (screen.orientation && screen.orientation.angle) || window.orientation || 0; }
function onOrientation(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;   // iOS：已是順時針、以北為 0
  else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha;       // Android：alpha 為逆時針
  if (h === null) return;
  H.compass = (h + screenAngle()) % 360;
  setHeading();
}
// iOS 必須在使用者點擊時才能要求指南針權限，所以在「定位」「開始導航」「指北針」按鈕裡呼叫
async function enableCompass() {
  if (H.compassOn || typeof DeviceOrientationEvent === 'undefined') return;
  try {
    if (typeof DeviceOrientationEvent.requestPermission === 'function' && await DeviceOrientationEvent.requestPermission() !== 'granted') return;
  } catch (e) { return; }
  H.compassOn = true;
  addEventListener('ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation', onOrientation);
}
function setCourse(deg) { H.course = deg; H.courseAt = Date.now(); setHeading(); }
function setHeading() {
  const moving = H.course !== null && Date.now() - H.courseAt < 5000;
  const target = moving ? H.course : H.compass;
  if (target === null) return;
  // 平滑，避免指南針抖動
  H.value = H.value === null ? target : (H.value + 0.3 * wrap180(target - H.value) + 360) % 360;
  refreshHeading();
  if (S.nav && S.follow === 'heading') rotateMapTo(-H.value);
}
function refreshHeading() {
  const el = meMarker && meMarker.getElement() && meMarker.getElement().querySelector('.m-me');
  if (!el) return;
  el.classList.toggle('has-h', H.value !== null);
  // 標記不會跟著地圖轉，所以螢幕上的角度 = 面向 + 地圖旋轉角
  if (H.value !== null) el.querySelectorAll('.hd, i').forEach(x => { x.style.transform = `rotate(${H.value + map.getBearing()}deg)`; });
}
// 每個畫面最多轉一次地圖，用最新的目標角度（指南針事件一秒可達數十次）
let bearingFrame = null, bearingTarget = 0, rotatingByCode = false;
function rotateMapTo(deg) {
  bearingTarget = deg;
  if (bearingFrame) return;
  bearingFrame = requestAnimationFrame(() => {
    bearingFrame = null;
    if (Math.abs(wrap180(map.getBearing() - bearingTarget)) < 1) return;
    rotatingByCode = true; map.setBearing(bearingTarget); rotatingByCode = false;
  });
}
function renderCompass() {
  $('needle').style.transform = `rotate(${map.getBearing()}deg)`;
  $('compassBtn').classList.toggle('follow', !!S.nav && S.follow === 'heading');
  $('compassBtn').style.display = S.nav || Math.abs(wrap180(map.getBearing())) > 1 ? '' : 'none';
  $('locBtn').classList.toggle('recenter', !!S.nav && S.follow === 'off');
}
map.on('rotate', () => {
  refreshHeading(); renderCompass();
  if (!rotatingByCode && S.nav && S.follow === 'heading') S.follow = 'north';  // 使用者自己轉地圖
});
map.on('dragstart', () => { if (S.nav && S.follow !== 'off') { S.follow = 'off'; renderCompass(); } });

/* ---------- GPS 持續追蹤（定位點與導航共用） ---------- */
let watchId = null, gpsError = null;
function startWatch() {
  if (watchId !== null || SIM || !navigator.geolocation) return;
  watchId = navigator.geolocation.watchPosition(onFix, onGpsError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
}

function selectMode(m) { S.mode = m; S.spot = null; render(); drawMap(); }

/* ---------- 起訖點 ---------- */
let searchT = null;
function openEdit(field) {
  clearPin();
  S.edit = { field, from: S.from ? S.from.name : '', to: S.to ? S.to.name : '', fromSel: S.from, toSel: S.to, results: [], msg: '' };
  S.panel = 'edit'; S.spot = null; S.sharePick = null; renderOverlay();
  const el = $(field === 'from' ? 'inFrom' : 'inTo');
  if (el) { el.focus(); el.select(); }
}
function choosePlace(field, p) {
  const e = S.edit;
  e[field] = p.name; e[field + 'Sel'] = p; e.results = []; e.msg = '';
  const other = field === 'from' ? 'to' : 'from';
  if (e.fromSel && e.toSel) {
    if (dist([e.fromSel.lon, e.fromSel.lat], [e.toSel.lon, e.toSel.lat]) < 30) { e.msg = '起點和終點太近了，請重新選擇'; S.panel = 'edit'; return renderOverlay(); }
    S.from = e.fromSel; S.to = e.toSel; S.panel = null; S.mode = 'friendly';
    if (S.to.kind && !['point', 'saved', 'gps'].includes(S.to.kind)) rememberRecent(S.to);
    return loadRoutes();
  }
  // 另一欄還沒選：留在編輯頁，換填另一欄
  e.field = other; S.panel = 'edit';
  renderOverlay();
  const el = $(other === 'from' ? 'inFrom' : 'inTo');
  if (el) el.focus();
}
// 輸入的地點看起來在臺北市以外時提示（路線資料只涵蓋臺北市）
const TAIPEI_DISTRICTS = ['中正', '大同', '中山', '松山', '大安', '萬華', '信義', '士林', '北投', '內湖', '南港', '文山'];
const OTHER_CITIES = /(新北|基隆|桃園|新竹|苗栗|臺中|台中|彰化|南投|雲林|嘉義|臺南|台南|高雄|屏東|宜蘭|花蓮|臺東|台東|澎湖|金門|連江)[市縣]?/;
const NEW_TAIPEI = /(板橋|三重|中和|永和|新莊|新店|土城|蘆洲|汐止|樹林|淡水|林口|五股|泰山|鶯歌|三峽|深坑|石碇|坪林|烏來|八里|瑞芳|金山|萬里)/;
function outsideTaipei(q, hasResults) {
  const city = q.match(OTHER_CITIES);
  if (city) return city[0];
  const district = q.match(/(\S{2})區/);
  if (district && !TAIPEI_DISTRICTS.includes(district[1])) return district[0];
  // 新北市地名常與臺北市路名重疊（例如北投的中和街），沒有搜尋結果時才提示
  const nt = !hasResults && q.match(NEW_TAIPEI);
  return nt ? nt[0] : null;
}

const KIND = {
  school: ['校', '學校'], station: ['站', '車站'], road: ['路', '道路'], address: ['址', '地址'], landmark: ['景', '地標'],
  store: ['店', '超商'], police: ['警', '派出所'], poi: ['點', '地點'], point: ['點', '地圖上的位置'],
};
// API 回傳的地點 → 前端使用的格式
function toPlace(r) {
  const k = KIND[r.kind] || KIND.poi;
  // 地址、道路本身就是地址，只補行政區；其他地點標出類別
  const addr = ['address', 'road'].includes(r.kind) ? r.address : [k[1], r.address].filter(Boolean).join(' · ');
  return { name: r.name, addr: addr || '', glyph: k[0], kind: r.kind,
    lon: r.lon, lat: r.lat, fence: r.geofence || null };
}
// 常用地點 → 起訖點：名稱用稱呼（家、學校），地址放在說明
function savedEndpoint(sp) {
  return { name: sp.label, addr: [sp.name, sp.addr].filter(Boolean).join(' · '), glyph: sp.label.slice(0, 1), kind: 'saved',
    lon: sp.lon, lat: sp.lat, fence: sp.fence || null };
}
const homePlace = () => P.places.find(x => x.id === 'home');
function openPlaceEdit(id, opts = {}) {
  const sp = P.places.find(x => x.id === id);
  clearPin();
  S.placeEdit = {
    id: sp ? sp.id : id === 'home' ? 'home' : null, isNew: !sp, label: sp ? sp.label : id === 'home' ? '家' : '',
    q: '', sel: sp ? { name: sp.name, addr: sp.addr, lon: sp.lon, lat: sp.lat, fence: sp.fence || null, kind: sp.kind } : opts.sel || null,
    results: [], msg: '', del: false, returnTo: opts.returnTo || null, field: opts.field || null,
  };
  S.panel = 'place'; renderOverlay();
}
let placeSearchT = null;
function searchPlaceEdit() {
  clearTimeout(placeSearchT);
  const e = S.placeEdit, q = e.q.trim();
  if (!q) { e.results = []; return renderPlaceList(); }
  const c = S.gps || [map.getCenter().lng, map.getCenter().lat];
  placeSearchT = setTimeout(async () => {
    try {
      const res = await api('/places', { q, lon: c[0], lat: c[1], limit: 12 });
      if (S.placeEdit !== e || e.q.trim() !== q) return;
      e.results = res.map(toPlace); e.msg = '';
    } catch (err) { e.results = []; e.msg = err.message; }
    renderPlaceList();
  }, 200);
}
// 選好位置後到地圖上確認：大頭針就是要存的位置
function confirmPlace() {
  const e = S.placeEdit;
  if (!e.label.trim()) { e.msg = '請輸入名稱，例如：家、學校、補習班'; return renderOverlay(); }
  if (!e.sel) { e.msg = '請先選擇位置'; return renderOverlay(); }
  S.pin = { ...e.sel }; drawPin();
  S.panel = 'placeConfirm'; render();
  map.setView([e.sel.lat, e.sel.lon], 17);
}
function leavePlaceEdit(saved) {
  const e = S.placeEdit;
  S.placeEdit = null; clearPin();
  if (e.returnTo === 'edit') {
    S.panel = 'edit';
    if (saved && e.field) return choosePlace(e.field, savedEndpoint(saved));
    return renderOverlay();
  }
  S.panel = e.returnTo === 'settings' ? 'settings' : null;
  render();
}

function rememberRecent(p) {
  P.recent = [p, ...P.recent.filter(x => x.name !== p.name)].slice(0, 5);
  savePrefs();
}
function searchPlaces() {
  clearTimeout(searchT);
  const e = S.edit, q = (e[e.field] || '').trim();
  if (!q || e[e.field + 'Sel']) { e.results = []; renderEditList(); return; }
  // 同樣符合時，離目前位置（沒有就用地圖中心）近的排前面
  const c = S.gps || [map.getCenter().lng, map.getCenter().lat];
  searchT = setTimeout(async () => {
    try {
      const res = await api('/places', { q, lon: c[0], lat: c[1], limit: 15 });
      if ((e[e.field] || '').trim() !== q) return;  // 使用者已經改了字，丟掉過期結果
      e.results = res.map(toPlace); e.msg = '';
    } catch (err) { e.results = []; e.msg = err.message; }
    renderEditList();
  }, 200);
}
async function pickMyLocation(field) {
  S.edit.msg = '正在取得目前位置…'; renderEditList();
  try { choosePlace(field, await myLocationPlace()); }
  catch (err) { S.edit.msg = err.message; renderEditList(); }
}

/* ---------- 導航 ---------- */
function buildPrompts(route, dest) {
  const pts = lineOf(route), cum = cumulative(pts), list = [];
  for (const s of route.steps || []) {
    if (s.action === 'depart') list.push({ at: 0, text: s.instruction });
    else if (s.action !== 'arrive' && s.action !== 'straight') list.push({ at: s.start_m - 30, text: '前方 30 公尺' + s.instruction });
  }
  for (const h of route.hotspot_points || []) {
    list.push({ at: project(pts, cum, [h.lon, h.lat]).along - 45, warn: true, text: '前方路口是事故熱點，請停、看、聽再通過' });
  }
  if (P.remind) {
    for (const s of [...(route.police || []).map(p => ({ ...p, t: '派出所' })), ...(route.stores || []).map(p => ({ ...p, t: '超商' }))]) {
      const name = s.t === '派出所' ? s.name : s.brand + (s.name ? ' ' + s.name : '');
      list.push({ at: project(pts, cum, [s.lon, s.lat]).along - 60, text: `前方有${name}，需要時可以進去求助` });
    }
  }
  list.push({ at: cum[cum.length - 1] - 60, text: dest.fence ? `即將抵達${dest.name}，請從校門口進入` : `即將抵達${dest.name}` });
  return list.map(p => ({ ...p, at: Math.max(0, p.at) })).sort((a, b) => a.at - b.at);
}

function setNavRoute(route) {
  const n = S.nav, pts = lineOf(route), cum = cumulative(pts);
  Object.assign(n, { route, pts, cum, total: cum[cum.length - 1], pos: 0, me: pts[0], prompts: buildPrompts(route, n.dest), fired: 0, off: 0 });
}
// viewers：這次要分享的緊急聯絡人 uid；沒給且已在分享中（例如改去安心據點）就沿用並更新目的地
// saved：從手機裡存的行程繼續導航（重新整理或關掉頁面後）
function startNav(route, key, dest, viewers, saved) {
  stopNav();
  S.nav = { key, dest, caption: '', warn: false, gps: gpsError || (S.gps ? 'ok' : 'waiting'), timer: null, corridor: null };
  setNavRoute(route);
  if (S.gps) S.nav.me = S.gps;
  keepAwake(true);
  if (saved) resumeShare(saved); else shareStart(viewers);
  if (saved && saved.corridor) { S.nav.corridor = saved.corridor; S.nav.corridorRoute = route; saveNav(); } else loadCorridor(S.nav);
  S.view = 'nav'; S.panel = null; S.spot = null; S.arrived = false; S.follow = 'heading';
  render(); drawMap(false);
  map.setView([S.nav.me[1], S.nav.me[0]], 17);
  enableCompass();
  if (SIM) startSim();
  else if (navigator.geolocation) startWatch();
  else onGpsError({ code: 0 });
  update();
}
function onFix(pos) {
  const p = [pos.coords.longitude, pos.coords.latitude], c = pos.coords;
  gpsError = null;
  // 行進方向：GPS 有給且在走動時用它；否則用前後兩次定位算
  if (c.heading !== null && !Number.isNaN(c.heading) && c.speed > 0.7) setCourse(c.heading);
  else if (H.last && dist(H.last, p) > 8) setCourse(bearingOf(H.last, p));
  if (!H.last || dist(H.last, p) > 8) H.last = p;
  S.gps = p;
  const n = S.nav;
  if (!n && !S.routes) loadNear(p);
  if (!n || n.timer) return drawMe();
  if (n.gps !== 'ok') { n.gps = 'ok'; renderSheet(); }  // 收到定位後拿掉「正在取得 GPS」等提示
  n.me = p;
  const q = project(n.pts, n.cum, p);
  if (q.d > OFF_ROUTE_M) {
    if (++n.off >= 3 && !n.rerouting && Date.now() >= (n.retryAt || 0)) return reroute(p);
  } else {
    n.off = 0;
    if (n.caption && !n.rerouting) n.caption = '';  // 回到路線上：拿掉偏離、斷線的提示
    n.pos = Math.max(n.pos, q.along);  // GPS 飄移時不倒退
  }
  update();
}
function onGpsError(e) {
  gpsError = e.code === 1 ? 'denied' : 'unavailable';
  if (e.code === 1 && watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  if (!S.nav || S.nav.timer) return;
  S.nav.gps = gpsError;
  renderSheet();
}
function startSim() {
  const n = S.nav;
  n.gps = 'sim';
  n.timer = setInterval(() => {
    n.pos = Math.min(n.total, n.pos + SIM_M_PER_S / 10);
    n.me = pointAt(n.pts, n.cum, n.pos).p;
    setCourse(bearingOf(n.me, pointAt(n.pts, n.cum, Math.min(n.total, n.pos + 8)).p));
    update();
  }, 100);
  renderSheet();
}
// 偏離路線：有網路就請伺服器重新規劃；沒網路（或 8 秒沒回應）就用手機裡的路網自己算
async function reroute(p) {
  const n = S.nav;
  n.rerouting = true; n.caption = '已偏離路線，正在重新規劃…'; n.warn = false; speak('已偏離路線，重新規劃');
  renderTop();
  let r = null, online = navigator.onLine !== false;
  if (online) {
    try {
      const res = await api('/routes', { from_lat: p[1], from_lon: p[0], to_lat: n.dest.lat, to_lon: n.dest.lon, night: S.night }, { timeout: 8000 });
      r = res.routes.find(x => x.mode === n.route.mode) || res.routes.find(x => x.mode === 'friendly');
    } catch (e) { online = false; }
  }
  if (!r && !online) {
    r = window.Offline && Offline.plan(n.corridor, p, [n.dest.lon, n.dest.lat], { mode: n.route.mode, lambda: n.route.lambda, label: n.route.label });
    if (!r) {
      // 走出下載範圍，或還沒下載完：先請使用者回到原路線，20 秒後再試
      n.caption = n.corridor ? '目前沒有網路，已離開離線路網範圍。請先走回原路線，恢復網路後會自動重新規劃'
                             : '目前沒有網路，無法重新規劃。請先走回原路線';
      n.warn = true; speak('目前沒有網路，請先走回原路線');
      n.retryAt = Date.now() + 20000;
    }
  }
  if (r && S.nav === n) {
    setNavRoute(r); n.retryAt = 0;
    n.caption = r.offline ? '目前沒有網路，已用手機裡的離線路網重新規劃' : ''; n.warn = false;
    if (r.offline) setTimeout(() => { if (n.caption.startsWith('目前沒有網路，已用')) { n.caption = ''; renderTop(); } }, 8000);
    drawMap(false);
    if (S.share) window.SafeWalk.updateTrip({ route: n.pts });
    if (r.offline) saveNav(); else loadCorridor(n);
  }
  n.rerouting = false;
  update();
}

/* ---------- 離線備援：路線周圍的路網存在手機（offline.js） ---------- */
// 開始導航或改走新路線時下載；失敗不影響導航，只是斷線時無法自行重新規劃
async function loadCorridor(n) {
  saveNav();
  if (!window.Offline || navigator.onLine === false) return;
  const r = n.route;
  try {
    const c = await api('/corridor', null, { timeout: 30000, body: {
      coords: n.pts.map(p => [+p[0].toFixed(6), +p[1].toFixed(6)]),
      mode: ORDER.includes(r.mode) ? r.mode : 'friendly', night: !!S.night, lam: r.lambda || 0 } });
    if (S.nav !== n) return;
    n.corridor = c; n.corridorRoute = r;
    saveNav();
  } catch (e) { console.warn('離線路網下載失敗', e); }
}
// 存目前的導航到手機，重新整理或關掉頁面後可以繼續
function saveNav() {
  const n = S.nav;
  if (!n || !window.Offline || SIM || n.timer) return;  // 模擬步行不存
  Offline.saveTrip({
    route: n.route, key: n.key, dest: n.dest, night: !!S.night, corridor: n.corridor,
    tripId: S.share && window.SafeWalk.currentTrip ? window.SafeWalk.currentTrip() : null,
    shareNames: S.share ? S.share.names : null,
  });
}
// 繼續之前的導航：行程分享也接回原本那一筆
function resumeShare(saved) {
  S.share = null;
  const SW = window.SafeWalk;
  if (!saved.tripId || !SW || !SW.resumeTrip) return;
  SW.resumeTrip(saved.tripId);
  S.share = { names: saved.shareNames || [] };
  shareLast = { at: 0, p: null };
}
addEventListener('online', () => {
  if (!S.nav) return;
  if (S.nav.route.offline && S.nav.corridorRoute !== S.nav.route) loadCorridor(S.nav);  // 離線時改過路線：補下載新路線周圍
  renderSheet();
});
addEventListener('offline', () => { if (S.nav) renderSheet(); });
function stopNav() {
  const n = S.nav;
  if (n && n.timer) clearInterval(n.timer);
  keepAwake(false);
  try { speechSynthesis.cancel(); } catch (e) { /* 不支援語音 */ }
}

/* ---------- 導航中保持螢幕開啟（網頁在螢幕關閉後拿不到 GPS） ---------- */
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { /* 不支援或被拒絕：導航照常 */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.nav && !S.arrived) keepAwake(true); });

/* ---------- 行程即時分享（account.js 寫入 Firestore） ---------- */
let shareLast = { at: 0, p: null };
function tripInfo() {
  const n = S.nav;
  return {
    from: S.from ? S.from.name : '目前位置', dest: { name: n.dest.name, lat: n.dest.lat, lon: n.dest.lon },
    mode: STYLE[n.key] ? n.route.label : '前往安心據點', route: n.pts,
    pos: { lat: n.me[1], lon: n.me[0], at: Date.now() }, remainMin: remainMin(), eta: eta(remainMin()),
  };
}
function shareStart(viewers) {
  const SW = window.SafeWalk;
  if (!SW || !SW.startTrip) return;
  if (!viewers && S.share) { SW.updateTrip({ dest: tripInfo().dest, route: S.nav.pts, mode: tripInfo().mode }); return; }
  S.share = null;
  if (!viewers || !viewers.length) return;
  const names = SW.contacts.accepted.filter(c => viewers.includes(c.uid)).map(c => c.name);
  SW.startTrip(tripInfo(), viewers).then(id => {
    if (!id || !S.nav) return;
    S.share = { names }; shareLast = { at: Date.now(), p: S.nav.me };
    saveNav();
    renderSheet();
  });
}
// 每 10 秒或移動 30 公尺更新一次位置
function shareTick() {
  if (!S.share || !S.nav) return;
  const now = Date.now(), p = S.nav.me;
  if (now - shareLast.at < 10000 && shareLast.p && dist(shareLast.p, p) < 30) return;
  shareLast = { at: now, p };
  window.SafeWalk.updateTrip({ pos: { lat: p[1], lon: p[0], at: now }, remainMin: remainMin(), eta: eta(remainMin()) });
}
function shareStatus(status, extra = {}) {
  if (!S.share) return;
  const p = S.nav ? S.nav.me : null;
  window.SafeWalk.updateTrip({ status, ...(p ? { pos: { lat: p[1], lon: p[0], at: Date.now() } } : {}), ...extra });
}
function update() {
  const n = S.nav; if (!n) return;
  while (n.fired < n.prompts.length && n.prompts[n.fired].at <= n.pos) {
    const q = n.prompts[n.fired++];
    speak(q.text);  // 轉彎、熱點等提示只用語音；畫面上方的轉彎卡片已經有方向
  }
  const { i } = pointAt(n.pts, n.cum, n.pos);
  if (n.doneLine) n.doneLine.setLatLngs([...n.pts.slice(0, i), pointAt(n.pts, n.cum, n.pos).p].map(c => [c[1], c[0]]));
  drawMe();
  shareTick();
  if (S.follow !== 'off') map.panTo([n.me[1], n.me[0]], { animate: true, duration: 0.3 });
  // 到校：進入校園圍籬 50 公尺內；非學校目的地則走到終點附近
  const near = n.dest.fence ? fenceDistance(n.me, n.dest.fence) <= FENCE_BUFFER_M : false;
  if (near || n.pos >= n.total - 15) return arrive(near);
  renderTop(); updateNavSheet();
}
function speak(t) {
  if (!P.voice) return;
  try { const u = new SpeechSynthesisUtterance(t); u.lang = 'zh-TW'; u.rate = 1.05; speechSynthesis.cancel(); speechSynthesis.speak(u); } catch (e) { /* 無語音引擎 */ }
}
function nextTurn() { const n = S.nav; return (n.route.steps || []).find(s => ['left', 'right', 'uturn'].includes(s.action) && s.start_m > n.pos); }
function remainMin() { return S.nav ? Math.max(0, Math.ceil((S.nav.total - S.nav.pos) / WALK_M_PER_MIN)) : 0; }
function arrive(viaFence) {
  const n = S.nav;
  stopNav(); n.timer = null;
  S.arrived = true; n.viaFence = viaFence; n.arrivedAt = hhmm(new Date());
  n.sharedWith = S.share ? S.share.names : null;
  shareStatus('arrived', { remainMin: 0 }); S.share = null;
  if (window.Offline) Offline.clearTrip();
  speak('已抵達' + n.dest.name + (n.sharedWith ? '，已通知家人' : ''));
  render();
}
function endNav() {
  stopNav();
  shareStatus('ended'); S.share = null;
  if (window.Offline) Offline.clearTrip();
  S.nav = null; S.view = S.routes ? 'routes' : 'home'; S.arrived = false; S.panel = null; S.follow = 'off';
  map.setBearing(0);
  render(); drawMap(true);
}

/* ---------- 分享（手機內建分享或簡訊，不經過伺服器） ---------- */
const mapLink = p => `https://maps.google.com/?q=${p[1].toFixed(6)},${p[0].toFixed(6)}`;
const smsContacts = () => P.contacts.filter(c => c.phone);
const phones = () => smsContacts().map(c => c.phone.replace(/\D/g, ''));
const smsHref = body => `sms:${phones().join(',')}?&body=${encodeURIComponent(body)}`;
async function shareText(text) {
  if (navigator.share) {
    try { await navigator.share({ text }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  if (smsContacts().length) { location.href = smsHref(text); return; }
  try { await navigator.clipboard.writeText(text); toast('已複製，可以貼到 LINE 傳給家人'); }
  catch (e) { toast('請先在設定新增緊急聯絡人'); }
}

/* ---------- SOS ---------- */
let holdT = null;
const sosBtn = document.getElementById('sosBtn');
sosBtn.addEventListener('pointerdown', e => {
  e.preventDefault(); clearInterval(holdT);
  const t0 = Date.now();
  holdT = setInterval(() => {
    const v = Math.min(1, (Date.now() - t0) / HOLD_MS);
    S.sos.hold = v; renderSos();
    if (v >= 1) { clearInterval(holdT); S.sos.hold = 0; renderSos(); openSos(); }
  }, 30);
});
for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) sosBtn.addEventListener(ev, () => { clearInterval(holdT); if (S.sos.hold) { S.sos.hold = 0; renderSos(); } });
sosBtn.addEventListener('contextmenu', e => e.preventDefault());

async function openSos() {
  try { navigator.vibrate && navigator.vibrate(80); } catch (e) { /* 不支援震動 */ }
  S.sos.type = null; S.sos.police = null; S.sos.pos = mePos();
  S.panel = 'sos'; renderOverlay();
  if (!S.sos.pos) { try { S.sos.pos = await getPosition(); S.gps = S.sos.pos; drawMe(); } catch (e) { S.sos.pos = S.from ? [S.from.lon, S.from.lat] : null; } }
  if (S.sos.pos) {
    try { S.sos.police = (await api('/safe-spots', { lat: S.sos.pos[1], lon: S.sos.pos[0], radius_m: 2000, kind: 'police', limit: 1 }))[0] || null; }
    catch (e) { S.sos.police = null; }
  }
  if (S.panel === 'sos') renderOverlay();
}
function sosText() {
  const type = S.sos.type ? `（${S.sos.type}）` : '';
  return `【SafeWalk 緊急求救】我需要幫忙${type}！我的位置：${S.sos.pos ? mapLink(S.sos.pos) : '無法取得'}`;
}

/* ---------- 動作 ---------- */
const A = {
  openEdit, back: () => { S.panel = null; S.picking = null; render(); },
  clearTrip: () => { S.sharePick = null; S.to = null; S.routes = null; S.view = 'home'; S.error = ''; S.spots = []; S.hotspots = []; render(); drawMap(false); },
  swapTrip: () => { S.sharePick = null; [S.from, S.to] = [S.to, S.from]; if (S.from && S.to) loadRoutes(); else render(); },
  focus: f => { S.edit.field = f; renderEditFocus(); searchPlaces(); },
  pick: i => choosePlace(S.edit.field, i >= 100 ? P.recent[i - 100] : S.edit.results[i]),
  myLoc: () => pickMyLocation(S.edit.field),
  saved: id => choosePlace(S.edit.field, savedEndpoint(P.places.find(x => x.id === id))),
  setHomeFromEdit: () => openPlaceEdit('home', { returnTo: 'edit', field: S.edit.field }),
  mapPick: () => { S.picking = S.edit.field; S.panel = null; clearPin(); render(); },
  // 地圖上點好位置後按「確定」
  pickConfirm: () => {
    const field = S.picking, p = S.pin;
    if (!p || p.loading) return;
    S.picking = null; clearPin();
    if (field === 'place') { S.placeEdit.sel = p; S.panel = 'place'; return render(); }
    choosePlace(field, p);
  },
  swapEdit: () => { const e = S.edit; [e.from, e.to, e.fromSel, e.toSel] = [e.to, e.from, e.toSel, e.fromSel]; if (e.fromSel && e.toSel) choosePlace(e.field, e[e.field + 'Sel']); else renderOverlay(); },
  cancelPick: () => { const f = S.picking; S.picking = null; clearPin(); S.panel = f === 'place' ? 'place' : 'edit'; render(); },
  tab: m => selectMode(m),
  toggleSheet: () => { S.sheetMin = !S.sheetMin; renderSheet(); },
  departNow: () => { S.depart = null; loadRoutes(); },
  departAt: () => { const d = new Date(Date.now() + 15 * 60000); S.depart = hhmm(d); loadRoutes(); },
  start: () => {
    if (!S.routes) return;
    const SW = window.SafeWalk, list = SW && SW.account && SW.contacts ? SW.contacts.accepted : [];
    if (!list.length) return startNav(S.routes[S.mode], S.mode, S.to);
    S.sharePick = { route: S.routes[S.mode], key: S.mode, dest: S.to, sel: new Set(list.map(c => c.uid)) };
    renderOverlay();
  },
  shareToggle: uid => { const sel = S.sharePick.sel; if (sel.has(uid)) sel.delete(uid); else sel.add(uid); renderOverlay(); },
  shareGo: () => { const sp = S.sharePick; S.sharePick = null; startNav(sp.route, sp.key, sp.dest, [...sp.sel]); },
  shareSkip: () => { const sp = S.sharePick; S.sharePick = null; startNav(sp.route, sp.key, sp.dest, []); },
  shareCancel: () => { S.sharePick = null; renderOverlay(); },
  // 家人行程
  openFamily: id => {
    if (S.view === 'nav') return;
    S.prevView = S.view === 'family' ? S.prevView : S.view; S.family = id; S.view = 'family'; S.panel = null; clearPin();
    render(); drawMap(true);
  },
  closeFamily: () => { S.family = null; S.view = S.prevView || 'home'; map.setBearing(0); render(); drawMap(true); },
  simulate: () => { if (S.nav) startSim(); },
  endNav, finish: endNav,
  resumeNav: () => {
    const t = S.resume; S.resume = null; S.panel = null;
    S.night = t.night; S.to = t.dest;
    startNav(t.route, t.key, t.dest, null, t);
  },
  resumeSkip: () => {
    const t = S.resume; S.resume = null; S.panel = null;
    const SW = window.SafeWalk;
    if (t.tripId && SW && SW.resumeTrip) { SW.resumeTrip(t.tripId); SW.updateTrip({ status: 'ended' }); }
    Offline.clearTrip();
    renderOverlay();
  },
  toggleVoice: () => { if (P.voice) try { speechSynthesis.cancel(); } catch (e) { /* noop */ } P.voice = !P.voice; savePrefs(); renderSheet(); },
  openLayers: () => { S.panel = 'layers'; S.spot = null; renderOverlay(); },
  close: () => { S.panel = null; S.spot = null; S.invite = null; S.removing = null; render(); },
  layer: k => { P.layers[k] = !P.layers[k]; savePrefs(); renderOverlay(); drawMap(); renderFabs(); },
  nearOnly: () => { S.nearOnly = !S.nearOnly; renderOverlay(); drawMap(); },
  closeSpot: () => { S.spot = null; renderOverlay(); },
  closePin: () => { clearPin(); renderOverlay(); },
  // 指北針：導航中切換「朝前進方向／北方朝上」，平時轉回北方朝上
  compass: () => {
    enableCompass();
    if (S.nav) {
      S.follow = S.follow === 'heading' ? 'north' : 'heading';
      if (S.follow === 'north') map.setBearing(0); else if (H.value !== null) rotateMapTo(-H.value);
      map.panTo([S.nav.me[1], S.nav.me[0]]);
    } else map.setBearing(0);
    renderCompass();
  },
  // 大頭針「設為家」：直接進入地圖確認步驟
  pinHome: () => { const sel = { ...S.pin }; openPlaceEdit('home', { sel }); S.placeEdit.sel = sel; confirmPlace(); },
  // 前往：從目前定位出發規劃路線；沒有定位就改從家出發，兩者都沒有就請使用者選起點
  pinGo: async () => {
    const dest = { ...S.pin }; clearPin();
    S.to = dest; S.panel = null; renderOverlay();
    try { S.from = await myLocationPlace(); }
    catch (err) {
      if (homePlace()) { S.from = savedEndpoint(homePlace()); toast(err.message + '，改從家出發'); }
      else { S.from = null; render(); openEdit('from'); S.edit.msg = err.message + '。請選擇起點。'; return renderEditList(); }
    }
    if (dest.kind && !['point', 'saved', 'gps'].includes(dest.kind)) rememberRecent(dest);
    S.mode = 'friendly'; loadRoutes();
  },
  goSpot: async () => {
    const s = spotDistances().find(x => x.id === S.spot); if (!s) return;
    const p = mePos() || (S.from && [S.from.lon, S.from.lat]);
    if (!p) return toast('需要先取得你的位置');
    S.spot = null; renderOverlay();
    try {
      const res = await api('/routes', { from_lat: p[1], from_lon: p[0], to_lat: s.lat, to_lon: s.lon, ...(S.routes ? { night: S.night } : {}) });
      startNav(res.routes.find(x => x.mode === 'friendly') || res.routes[0], 'spot', { name: s.name, lon: s.lon, lat: s.lat, fence: null });
    } catch (e) { toast('無法規劃前往據點的路線：' + e.message); }
  },
  locate: async () => {
    enableCompass();
    if (S.nav) {
      S.follow = 'heading'; renderCompass();
      map.setView([S.nav.me[1], S.nav.me[0]], Math.max(map.getZoom(), 17));
      if (H.value !== null) rotateMapTo(-H.value);
      return;
    }
    startWatch();
    try {
      const p = await getPosition(); S.gps = p; drawMe();
      map.setView([p[1], p[0]], Math.max(map.getZoom(), 16));
      if ((await placeAt(p)).outside) toast(OUTSIDE_MSG);
    } catch (e) { toast(e.message); }
  },
  openSettings: () => { S.panel = 'settings'; renderOverlay(); },
  pref: k => { P[k] = !P[k]; savePrefs(); renderOverlay(); },
  placeEdit: id => openPlaceEdit(id === 'new' ? null : id, { returnTo: 'settings' }),
  plLabel: v => { S.placeEdit.label = v; renderOverlay(); },
  plPick: i => { const e = S.placeEdit; e.sel = e.results[i]; e.q = ''; e.results = []; renderOverlay(); },
  plMyLoc: async () => {
    const e = S.placeEdit; e.msg = '正在取得目前位置…'; renderOverlay();
    try { const me = await myLocationPlace(); e.sel = { ...me, name: me.addr.replace(/^目前位置 · /, ''), addr: '目前位置' }; e.msg = ''; }
    catch (err) { e.msg = err.message; }
    renderOverlay();
  },
  plMapPick: () => { S.picking = 'place'; S.panel = null; clearPin(); render(); },
  plNext: () => confirmPlace(),
  plBack: () => { clearPin(); S.panel = 'place'; render(); },
  plClose: () => leavePlaceEdit(null),
  plSave: () => {
    const e = S.placeEdit;
    const rec = { id: e.id || 'p' + Date.now(), label: e.label.trim(), name: e.sel.name, addr: e.sel.addr || '',
      lon: e.sel.lon, lat: e.sel.lat, fence: e.sel.fence || null, kind: e.sel.kind || null };
    const i = P.places.findIndex(x => x.id === rec.id);
    if (i >= 0) P.places[i] = rec; else if (rec.id === 'home') P.places.unshift(rec); else P.places.push(rec);
    savePrefs(); toast(`已儲存「${rec.label}」`);
    leavePlaceEdit(rec);
  },
  plDelete: () => {
    const e = S.placeEdit;
    if (!e.del) { e.del = true; return renderOverlay(); }
    P.places = P.places.filter(x => x.id !== e.id); savePrefs(); toast(`已刪除「${e.label}」`);
    leavePlaceEdit(null);
  },
  // 緊急聯絡人：送出邀請 → 對方確認後雙方互相加入（account.js 處理雲端）
  invOpen: () => { S.invite = { q: '', msg: '', ok: false, notFound: false, busy: false }; renderOverlay(); const el = $('invQ'); if (el) el.focus(); },
  invClose: () => { S.invite = null; renderOverlay(); },
  invSend: async () => {
    const inv = S.invite;
    if (inv.busy) return;
    inv.busy = true; inv.msg = ''; renderOverlay();
    const r = await window.SafeWalk.sendInvite(inv.q);
    Object.assign(inv, { busy: false, msg: r.msg, ok: r.ok, notFound: !!r.notFound });
    if (r.ok) { S.invite = null; toast(r.msg); }
    renderOverlay();
  },
  invShare: () => shareText(`我想把你加為 SafeWalk 的緊急聯絡人，請先註冊帳號：${location.origin}${location.pathname.replace(/[^/]*$/, '')}auth.html`),
  inviteAccept: id => window.SafeWalk.respondInvite(id, true),
  inviteDecline: id => window.SafeWalk.respondInvite(id, false),
  contactRemove: id => {
    if (S.removing !== id) { S.removing = id; return renderOverlay(); }
    S.removing = null; window.SafeWalk.removeContact(id);
  },
  sosType: t => { S.sos.type = S.sos.type === t ? null : t; renderOverlay(); },
  sosShare: () => shareText(sosText()),
  sosClose: () => { S.panel = null; render(); },
  logout: () => { if (window.SafeWalk.logout) window.SafeWalk.logout().then(() => renderOverlay()); },
  arrivedShare: () => shareText(`我已經平安抵達${S.nav.dest.name}了（${S.nav.arrivedAt}）。`),
};
window.A = A;
// 給 account.js（帳號同步）使用的介面
window.SafeWalk = {
  prefs: P, account: null, onSave: null, logout: null,
  save: toCloud => savePrefs(toCloud),
  refresh: () => { if (S.view !== 'nav') renderTop(); if (S.panel === 'settings' || S.panel === 'edit') renderOverlay(); },
  toast: text => toast(text),
  trips: [], onTrips: null,
};
window.SafeWalk.onTrips = () => {
  if (S.view === 'family') {
    const t = currentFamilyTrip();
    if (t && t.pos && famMarker) famMarker.setLatLng([t.pos.lat, t.pos.lon]);
    else drawFamily(false);
    renderSheet(); renderTop();
  } else if (!S.nav && !S.picking) renderTop();
};
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const arg = el.dataset.arg;
  A[el.dataset.act](arg !== undefined && /^-?\d+$/.test(arg) ? +arg : arg);
});
document.addEventListener('input', e => {
  const k = e.target.dataset.input;
  if (!k) return;
  if (k === 'from' || k === 'to') { S.edit[k] = e.target.value; S.edit[k + 'Sel'] = null; S.edit.field = k; searchPlaces(); renderEditFocus(); }
  if (k === 'plLabel') {
    S.placeEdit.label = e.target.value;
    const next = document.querySelector('[data-act="plNext"]');
    if (next) next.classList.toggle('dis', !(S.placeEdit.label.trim() && S.placeEdit.sel));
  }
  if (k === 'plQ') { S.placeEdit.q = e.target.value; searchPlaceEdit(); }
  if (k === 'invQ') { S.invite.q = e.target.value; }
  if (k === 'departTime' && e.target.value) { S.depart = e.target.value; loadRoutes(); }
});
document.addEventListener('focusin', e => { const k = e.target.dataset.input; if (k === 'from' || k === 'to') A.focus(k); });

/* ---------- 畫面 ---------- */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const svg = (paths, size = 18) => `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24">${paths}</svg>`;
const ICON = {
  nav: '<polygon points="3 11 22 2 13 21 11 13 3 11"/>',
  share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>',
  back: '<path d="m15 18-6-6 6-6"/>', close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>',
  swap: '<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>',
  edit: '<path d="M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z"/><path d="m15 5 4 4"/>',
  speaker: '<path d="M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6A1.4 1.4 0 0 1 5.4 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5z"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  msg: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  pin: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/>',
};
const toggleHtml = (on, act, arg) => `<button class="toggle ${on ? 'on' : ''}" data-act="${act}" ${arg ? `data-arg="${arg}"` : ''}></button>`;
function sheetHeight() { const sh = $('sheet'); return sh.childElementCount ? sh.offsetHeight : 0; }
let toastT = null;
function toast(text) { S.toast = text; clearTimeout(toastT); toastT = setTimeout(() => { S.toast = null; renderOverlay(); }, 3200); renderOverlay(); }

function render() { renderTop(); renderSheet(); renderOverlay(); renderSos(); renderFabs(); renderCompass(); }

const ago = ms => { const m = Math.round((Date.now() - ms) / 60000); return m < 1 ? '剛剛' : m < 60 ? `${m} 分鐘前` : `${Math.round(m / 60)} 小時前`; };
function tripLine(t) {
  const dest = t.dest ? t.dest.name : '目的地';
  if (t.status === 'arrived') return `已平安抵達${dest}`;
  if (t.status === 'ended') return `已結束前往${dest}的行程`;
  return `正在前往${dest} · 剩約 ${t.remainMin} 分鐘`;
}
// 首頁上方：最近 30 分鐘內有動態的家人行程
function familyChips() {
  const trips = ((window.SafeWalk && window.SafeWalk.trips) || [])
    .filter(t => t.status === 'active' || Date.now() - t.updatedMs < 30 * 60000);
  return trips.map(t => `<button class="famchip ${t.status}" data-act="openFamily" data-arg="${esc(t.id)}">
    <span class="ini">${esc((t.ownerName || '?').slice(0, 1))}</span><span class="ellip"><b>${esc(t.ownerName || '家人')}</b> ${esc(tripLine(t))}</span></button>`).join('');
}

function renderTop() {
  const t = $('top');
  if (S.view === 'family') {
    const trip = currentFamilyTrip();
    t.innerHTML = `<div class="panel trip" style="align-items:center">
        <div class="side"><button class="ibtn" style="border:0" data-act="closeFamily" title="返回">${svg(ICON.back, 20)}</button></div>
        <div class="rows"><b style="font-size:16px">家人行程</b><span class="sub small">${esc(trip ? trip.ownerName || '家人' : '')}</span></div></div>`;
    return renderFabs();
  }
  if (S.picking) {
    const what = S.picking === 'place' ? `「${esc(S.placeEdit.label || '常用地點')}」的位置` : S.picking === 'from' ? '起點' : '終點';
    t.innerHTML = `<div class="notice"><span>在地圖上點選${what}，確認地址後按「確定」</span><button data-act="cancelPick">取消</button></div>`;
  } else if (S.view === 'nav' && S.nav) {
    const n = S.nav, turn = nextTurn(), ar = ARROW[turn ? turn.action : 'up'];
    const d = turn ? Math.max(0, Math.round((turn.start_m - n.pos) / 10) * 10) : Math.round((n.total - n.pos) / 10) * 10;
    const instr = turn ? turn.instruction.split('，')[0] : '直走抵達' + n.dest.name;
    t.innerHTML = `<div class="navcard">
        <div class="arrow"><svg width="36" height="36" viewBox="0 0 24 24"><path d="${ar[0]}"/><path d="${ar[1]}"/></svg></div>
        <div style="min-width:0"><div class="dist">${d} 公尺</div><div class="instr">${esc(instr)}</div></div></div>
      ${n.caption ? `<div class="caption ${n.warn ? 'warn' : ''}"><span style="color:${STEEL};line-height:0">${svg(ICON.speaker + '<path d="M16 9a5 5 0 0 1 0 6"/>', 20)}</span><div>${esc(n.caption)}</div></div>` : ''}`;
  } else if (!S.to) {
    t.innerHTML = `<div class="panel searchbar">
        <button style="display:flex;align-items:center;gap:10px;flex:1;min-width:0;height:100%" data-act="openEdit" data-arg="to">
          <span style="color:${STEEL}">${svg(ICON.search, 20)}</span><span class="ph">要去哪裡？學校、地址、地點</span></button>
        <button class="avatar ${window.SafeWalk && window.SafeWalk.contacts && window.SafeWalk.contacts.incoming.length ? 'has-dot' : ''}" data-act="openSettings" title="設定">${esc(accountInitial())}</button></div>
      ${familyChips()}`;
  } else {
    t.innerHTML = `<div class="panel trip">
        <div class="side"><button class="ibtn" style="border:0" data-act="clearTrip" title="返回">${svg(ICON.back, 20)}</button></div>
        <div class="rows">
          <button class="r" data-act="openEdit" data-arg="from"><span class="dot"></span><span class="ellip" style="color:${S.from ? STEEL : 'var(--color-neutral-600)'}">${esc(S.from ? S.from.name : '選擇起點')}</span></button>
          <button class="r to" data-act="openEdit" data-arg="to"><span class="sq"></span><span class="ellip">${esc(S.to.name)}</span></button>
        </div>
        <div class="side"><button class="ibtn" style="border:0" data-act="swapTrip" title="交換起訖點">${svg(ICON.swap, 20)}</button></div>
      </div>`;
  }
  renderFabs();
}

function renderFabs() {
  $('layerBtn').classList.toggle('off', !Object.values(P.layers).some(Boolean));
  $('fabs').style.top = wide() ? '16px' : ($('top').offsetTop + $('top').offsetHeight + 10) + 'px';
}

function currentFamilyTrip() { return ((window.SafeWalk && window.SafeWalk.trips) || []).find(t => t.id === S.family); }
function familySheet() {
  const t = currentFamilyTrip();
  if (!t) return `<div class="loading">這個行程已結束分享</div><button class="ghost full" data-act="closeFamily">返回</button>`;
  const c = (window.SafeWalk.contacts.accepted || []).find(x => x.uid === t.owner);
  const tel = c && c.phone ? c.phone.replace(/\D/g, '') : '';
  const color = t.status === 'arrived' ? STEEL : 'inherit';
  return `<div class="grab"></div>
    <div class="row"><div style="min-width:0">
      <div class="big" style="font-size:24px;color:${color}">${esc(tripLine(t))}</div>
      <div class="sub">${esc(t.from || '')} → ${esc(t.dest ? t.dest.name : '')} · ${esc(t.mode || '')}${t.status === 'active' ? ` · 預計 ${esc(t.eta || '')} 抵達` : ''}</div></div></div>
    <div class="gpsstate"><i class="${t.status === 'active' ? 'on live' : ''}"></i>位置更新於 ${ago(t.pos ? t.pos.at : t.updatedMs)}
      ${t.status === 'active' && Date.now() - (t.pos ? t.pos.at : t.updatedMs) > 3 * 60000 ? '（可能是手機螢幕關閉或訊號不好）' : ''}</div>
    <div class="btns">${tel ? `<a class="primary" style="text-decoration:none" href="tel:${tel}">${svg(ICON.phone)}打給${esc(t.ownerName || '對方')}</a>` : ''}
      ${t.pos ? `<a class="ghost" style="flex:1;text-decoration:none;color:inherit" href="${mapLink([t.pos.lon, t.pos.lat])}" target="_blank" rel="noopener">${svg(ICON.nav)}Google 地圖</a>` : ''}</div>`;
}

function renderSheet() {
  const sh = $('sheet');
  if (S.picking || S.panel === 'placeConfirm') { sh.innerHTML = ''; }
  else if (S.view === 'family') { sh.innerHTML = familySheet(); }
  else if (S.view === 'nav' && S.nav) {
    const n = S.nav, label = STYLE[n.key] ? n.route.label + '路線' : '前往安心據點';
    const gps = { ok: ['on', '依 GPS 即時導航'], sim: ['on', '模擬步行中（測試用）'], waiting: ['', '正在取得 GPS 定位…'],
      denied: ['', '沒有定位權限，無法即時導航'], unavailable: ['', '暫時收不到 GPS 訊號'] }[n.gps];
    sh.innerHTML = `
      <div class="navstat">
        <div><div class="big" id="navRemain" style="font-size:30px;color:${(STYLE[n.key] || STYLE.friendly).text}">${remainMin()} 分鐘</div>
        <div class="sub"><span id="navMeters">${Math.round((n.total - n.pos) / 10) * 10}</span> 公尺 · <span id="navEta">${eta(remainMin())}</span> 抵達 · ${esc(label)}</div></div>
        <button class="iconbtn ${P.voice ? 'on' : ''}" data-act="toggleVoice" title="語音">${svg(ICON.speaker + (P.voice ? '<path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.4 18.4a9 9 0 0 0 0-12.8"/>' : '<path d="m22 9-6 6"/><path d="m16 9 6 6"/>'), 22)}</button>
      </div>
      ${n.gps === 'ok' ? '' : `<div class="gpsstate"><i class="${gps[0]}"></i>${gps[1]}${n.gps !== 'sim' ? '<button data-act="simulate">模擬步行</button>' : ''}</div>`}
      ${navigator.onLine === false ? `<div class="gpsstate"><i class="warn"></i>沒有網路：${n.corridor ? '偏離路線時會用手機裡的離線路網重新規劃' : '請沿原路線前進'}${S.share ? '，位置會在恢復連線後補傳' : ''}</div>` : ''}
      <div class="btns"><button class="ghost" style="flex:1" data-act="endNav">結束導航</button></div>`;
  } else if (S.view === 'routes') {
    sh.innerHTML = `<button class="grab" data-act="toggleSheet" title="展開／收合"></button>` + routesSheet();
  } else sh.innerHTML = '';
  requestAnimationFrame(() => { $('sos').style.bottom = (wide() ? 24 : sheetHeight() + 14) + 'px'; });
}
function updateNavSheet() {
  const n = S.nav;
  if (!$('navRemain')) return renderSheet();
  $('navRemain').textContent = remainMin() + ' 分鐘';
  $('navMeters').textContent = Math.round((n.total - n.pos) / 10) * 10;
  $('navEta').textContent = eta(remainMin());
}
function routesSheet() {
  const depart = `<div class="depart"><span class="sub">出發</span>
      <div class="segbar"><button class="${S.depart ? '' : 'on'}" data-act="departNow">現在</button><button class="${S.depart ? 'on' : ''}" data-act="departAt">指定時間</button></div>
      ${S.depart ? `<input class="timein" type="time" data-input="departTime" value="${S.depart}">` : ''}</div>`;
  if (S.loading) return depart + `<div class="loading">正在計算三種路線…</div>`;
  if (S.error) return depart + `<div class="err">${esc(S.error)}</div><button class="ghost full" data-act="openEdit" data-arg="to">重新選擇地點</button>`;
  if (!S.routes) return '';
  const r = S.routes[S.mode], st = STYLE[S.mode];
  const tabs = ORDER.map(m => `<button class="${m === S.mode ? 'on' : ''}" style="border-bottom-color:${m === S.mode ? STYLE[m].stroke : 'transparent'}" data-act="tab" data-arg="${m}">
      <span class="nm" style="color:${STYLE[m].text}">${S.routes[m].label}</span><span class="mn">${Math.round(S.routes[m].minutes)}<small> 分鐘</small></span></button>`).join('');
  const start = `<div class="btns"><button class="primary" data-act="start">${svg(ICON.nav)}開始導航</button></div>`;
  if (S.sheetMin) return `<div class="tabs">${tabs}</div>` + start;
  const spots = (r.stores || []).length + (r.police || []).length;
  const metrics = [['事故熱點', r.hotspots, r.hotspots ? RED : ''], ['路燈', r.streetlights], ['監視器', r.cctv], ['安心據點', spots]]
    .map(([k, v, c]) => `<div><b style="color:${c || 'inherit'}">${v}</b><span>${k}</span></div>`).join('');
  return depart + `<div class="tabs">${tabs}</div>
    <div class="row">
      <div><div class="big">${Math.round(r.minutes)} 分鐘 <span style="font-family:var(--cjk);font-size:13px;font-weight:400;color:var(--color-neutral-700)">步行 ${(r.length_m / 1000).toFixed(1)} 公里</span></div>
      <div class="sub">${eta(r.minutes)} 抵達 · 適合${st.fit}<span class="badge ${S.night ? 'night' : ''}">${S.night ? '夜間' : '日間'}</span></div></div>
      <div class="score"><span class="k">安全指數</span><span class="big" style="color:${st.text}">${r.safety_score}</span></div>
    </div>
    <div class="explain">${esc(r.explanation)}</div>
    <div class="metrics">${metrics}</div>` + start;
}

function renderSos() {
  const h = S.sos.hold;
  $('sos').classList.toggle('holding', h > 0);
  sosBtn.style.background = h > 0 ? `conic-gradient(#fff ${h * 360}deg, oklch(0.82 0.07 27) 0)` : '#fff';
  $('sosHint').textContent = h > 0 ? `繼續按住 ${Math.ceil(3 - h * 3)} 秒` : '長按 3 秒';
}

function renderOverlay() {
  let html = '';
  if (S.toast) html += `<div class="toast">${esc(S.toast)}</div>`;

  if (S.pin && S.picking) {
    html += `<div class="popup">
      <div class="nm">${esc(S.pin.name)}</div>
      <div class="sub small">${esc(S.pin.addr || '')}</div>
      <div class="sub small" style="margin-top:2px">位置不對？直接再點地圖其他地方。</div>
      <button class="fill" style="margin-top:8px;height:44px" data-act="pickConfirm">${svg(ICON.check, 18)}確定使用這個位置</button>
    </div>`;
  } else if (S.pin && !S.panel) {
    html += `<div class="popup">
      <div style="display:flex;justify-content:space-between;gap:8px"><div class="nm">${esc(S.pin.name)}</div><button data-act="closePin" style="color:var(--color-neutral-600);line-height:0">${svg(ICON.close, 18)}</button></div>
      <div class="sub small">${esc(S.pin.addr || '')}</div>
      <div class="grid2"><button class="call" data-act="pinHome">${svg(ICON.home, 16)}${homePlace() ? '改設為家' : '設為家'}</button><button class="go" data-act="pinGo">${svg(ICON.nav, 16)}前往</button></div>
    </div>`;
  }
  const sp = S.spot && spotDistances().find(s => s.id === S.spot);
  if (sp) {
    const tel = sp.phone ? sp.phone.replace(/[^\d#]/g, '') : '';
    html += `<div class="popup">
      <div style="display:flex;justify-content:space-between;gap:8px"><div class="nm">${esc(sp.name)}</div><button data-act="closeSpot" style="color:var(--color-neutral-600);line-height:0">${svg(ICON.close, 18)}</button></div>
      <div class="sub small">${sp.kind === 'police' ? '警察局／派出所' : '便利商店'} · 24 小時 · ${sp.toRoute != null ? '距路線約 ' + sp.toRoute : '距離約 ' + Math.round(S.gps ? dist(S.gps, [sp.lon, sp.lat]) : sp.distance_m)} 公尺${sp.phone ? ' · ' + esc(sp.phone) : ''}</div>
      <div class="grid2"><a class="call ${tel ? '' : 'dis'}" href="tel:${tel}">${svg(ICON.phone, 16)}撥打電話</a><button class="go" data-act="goSpot">${svg(ICON.nav, 16)}導航前往</button></div>
    </div>`;
  }

  if (S.panel === 'layers') {
    html += `<div class="scrim" data-act="close"></div><div class="bottom">
      <div class="grab"></div>
      <div style="display:flex;justify-content:space-between;align-items:center"><div class="t2" style="font-size:22px">地圖圖層</div><button data-act="close" style="font-size:14px;font-weight:700;color:${STEEL}">完成</button></div>
      <div class="box">${LAYERS.map(([k, mark, title, desc]) => `<div class="opt layer-row"><span class="mark">${mark}</span>
        <span class="tx"><b>${title}</b><span>${desc}</span></span>${toggleHtml(P.layers[k], 'layer', k)}</div>`).join('')}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="chip ${S.nearOnly ? 'on' : ''}" data-act="nearOnly">安心據點只顯示路線 100 公尺內</button></div>
    </div>`;
  }

  if (S.panel === 'sos') {
    const police = S.sos.police, ptel = police && police.phone ? police.phone.replace(/[^\d#]/g, '') : '';
    html += `<div class="scrim red"></div><div class="bottom sos">
      <div class="t2" style="font-size:26px">需要幫忙嗎？</div>
      <div class="body">先到附近的超商或派出所，或直接撥打電話。</div>
      <div class="calls"><a href="tel:110" style="background:#1d2d3d"><b>110</b><span>報警</span></a><a href="tel:119" style="background:oklch(0.52 0.19 27)"><b>119</b><span>救護／消防</span></a></div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <div style="font-size:13px;font-weight:700">發生什麼事？<span style="font-weight:400;color:var(--color-neutral-600)">（可略過）</span></div>
        <div class="sostypes">${['被跟蹤', '受傷', '迷路'].map(t => `<button class="${S.sos.type === t ? 'on' : ''}" data-act="sosType" data-arg="${t}">${t}</button>`).join('')}</div>
      </div>
      <button class="fill red" data-act="sosShare">${svg(ICON.msg, 20)}把我的位置傳給${smsContacts().length ? esc(smsContacts().map(c => c.name).join('、')) : '家人'}</button>
      ${smsContacts().length ? '' : '<div class="note">還沒有可以傳簡訊的緊急聯絡人，會改用手機的分享功能。可以到設定新增緊急聯絡人。</div>'}
      ${police ? `<div class="note" style="display:flex;justify-content:space-between;align-items:center;gap:10px"><span>最近的派出所：<b>${esc(police.name)}</b>（約 ${police.distance_m} 公尺）</span>${ptel ? `<a href="tel:${ptel}" style="color:${STEEL};font-weight:700;white-space:nowrap">撥打</a>` : ''}</div>` : ''}
      <button class="ghost full" data-act="sosClose">關閉</button>
    </div>`;
  }

  if (S.arrived && S.nav) {
    const d = S.nav.dest;
    html += `<div class="scrim"></div><div class="center"><div class="modal c">
      <div class="check" style="width:56px;height:56px">${svg(ICON.check, 30)}</div>
      <div class="t2" style="font-size:26px;margin-top:6px">已抵達${esc(d.name)}</div>
      <div class="body">${S.nav.arrivedAt} ${S.nav.viaFence ? '進入校園範圍' : '抵達目的地'}。${S.nav.sharedWith ? `已自動通知 ${esc(S.nav.sharedWith.join('、'))}。` : '要告訴家人你平安到了嗎？'}</div>
      <button class="fill" data-act="arrivedShare">${svg(ICON.msg, 20)}傳訊息給家人</button>
      <button class="ghost full" data-act="finish">完成</button>
    </div></div>`;
  }

  if (S.panel === 'resume' && S.resume) {
    const t = S.resume;
    html += `<div class="scrim"></div><div class="bottom">
      <div class="t2">繼續剛才的導航？</div>
      <div class="sub">前往 <b>${esc(t.dest.name)}</b> · ${esc(STYLE[t.key] ? t.route.label + '路線' : '前往安心據點')}${t.shareNames && t.shareNames.length ? ` · 分享給 ${esc(t.shareNames.join('、'))}` : ''}</div>
      <button class="fill" data-act="resumeNav">${svg(ICON.nav, 20)}繼續導航</button>
      <button class="ghost full" data-act="resumeSkip">不用了</button>
    </div>`;
  }
  if (S.panel === 'edit') html += editHtml();
  if (S.panel === 'settings') html += settingsHtml();
  if (S.panel === 'place') html += placeHtml();
  if (S.panel === 'placeConfirm') html += placeConfirmHtml();
  if (S.invite) html += inviteHtml();
  // 只在路線畫面、沒有開其他頁面時顯示（寬螢幕沒有遮罩，使用者可能直接去改起訖點）
  if (S.sharePick && S.view === 'routes' && !S.panel) html += sharePickHtml();
  $('overlay').innerHTML = html;
  if (S.panel === 'edit') { renderEditList(); renderEditFocus(); }
  if (S.panel === 'place') renderPlaceList();
}

function editHtml() {
  const e = S.edit;
  return `<div class="page">
    <div class="pagehead"><button class="ibtn" data-act="back">${svg(ICON.back, 20)}</button><div class="t2" style="font-size:24px">規劃路線</div></div>
    <div class="od box">
      <div class="rail"><span class="dot"></span><i></i><span class="sq"></span></div>
      <div class="fields">
        <div><input class="input" id="inFrom" data-input="from" value="${esc(e.from)}" placeholder="起點：地址、地點或我的位置" autocomplete="off">
          <div class="seladdr" id="selFrom"></div></div>
        <div><input class="input" id="inTo" data-input="to" value="${esc(e.to)}" placeholder="目的地：學校、地址、捷運站…" autocomplete="off">
          <div class="seladdr" id="selTo"></div></div>
      </div>
      <button class="ibtn" style="align-self:center" data-act="swapEdit" title="交換起訖點">${svg(ICON.swap, 20)}</button>
    </div>
    <div class="quick">
      <button class="chip" data-act="myLoc"><b>定</b>我的位置</button>
      ${P.places.map(sp => `<button class="chip" data-act="saved" data-arg="${sp.id}"><b>${esc(sp.label.slice(0, 1))}</b>${esc(sp.label)}</button>`).join('')}
      ${homePlace() ? '' : `<button class="chip" data-act="setHomeFromEdit"><b>家</b>設定家的位置</button>`}
      <button class="chip" data-act="mapPick">${svg(ICON.pin, 15)}在地圖上點選</button>
    </div>
    <div id="editList"></div>
  </div>`;
}
function renderEditFocus() {
  const e = S.edit, f = e.field;
  $('inFrom') && $('inFrom').classList.toggle('focus', f === 'from');
  $('inTo') && $('inTo').classList.toggle('focus', f === 'to');
  // 已選好的位置在輸入框下方顯示地址，確認沒有選錯
  for (const [k, id] of [['from', 'selFrom'], ['to', 'selTo']]) {
    const el = $(id), sel = e[k + 'Sel'];
    if (el) el.innerHTML = sel && sel.addr ? `${svg(ICON.pin, 12)}${esc(sel.addr)}` : '';
  }
}
function renderEditList() {
  const el = $('editList'); if (!el) return;
  const e = S.edit, q = (e[e.field] || '').trim();
  let html = e.msg ? `<div class="note" style="margin-bottom:10px">${esc(e.msg)}</div>` : '';
  if (q && !e[e.field + 'Sel']) {
    const outside = outsideTaipei(q, e.results.length > 0);
    if (outside) html += `<div class="err" style="margin-bottom:10px">${OUTSIDE_MSG}</div>`;
    html += e.results.length
      ? `<div class="listtitle">搜尋結果</div>` + e.results.map((p, i) => placeRow(p, i)).join('')
      : outside ? '' : `<div class="note" style="text-align:center;border-style:dashed">找不到「${esc(q)}」。可以試試地址（例如：松江路170巷）、學校、捷運站或地標名稱，或直接在地圖上點選。</div>`;
  } else if (P.recent.length) {
    html += `<div class="listtitle">最近去過</div>` + P.recent.map((p, i) => placeRow(p, 100 + i)).join('');
  }
  el.innerHTML = html;
}
const placeRow = (p, i) => `<button class="place" data-act="pick" data-arg="${i}"><span class="g">${esc(p.glyph)}</span>
  <span style="flex:1;min-width:0;display:flex;flex-direction:column"><span class="nm">${esc(p.name)}</span><span class="ad ellip">${esc(p.addr)}</span></span></button>`;

// 右上角頭像：登入後顯示稱呼的第一個字
function accountInitial() {
  const a = window.SafeWalk && window.SafeWalk.account;
  return a && a.name ? a.name.slice(0, 1) : '安';
}
function accountHtml() {
  const a = window.SafeWalk && window.SafeWalk.account;
  if (!a) {
    return `<div style="display:flex;flex-direction:column;gap:8px"><div class="section-k">帳號</div><div class="box">
      <div class="opt"><span class="tx"><b>尚未登入</b><span>登入後，常用地點與緊急聯絡人會存在帳號裡，換手機也不會不見</span></span>
        <a class="chip" href="auth.html" style="text-decoration:none;color:inherit">登入／註冊</a></div></div></div>`;
  }
  // 同步失敗時說明原因（Firestore 錯誤碼）
  const why = { 'permission-denied': 'Firestore 存取規則尚未發布或不允許', unavailable: '網路連線中斷',
    'not-found': 'Firestore 資料庫尚未建立', 'failed-precondition': 'Firestore 資料庫尚未建立', 'invalid-argument': '資料格式不符' }[a.error];
  const status = a.syncing ? '同步中…' : a.error ? `同步失敗（${why || a.error}），資料暫存在這支手機` : '常用地點與聯絡人已同步到帳號';
  return `<div style="display:flex;flex-direction:column;gap:8px"><div class="section-k">帳號</div><div class="box">
    <div class="contact"><span class="ini">${esc(accountInitial())}</span>
      <span style="flex:1;min-width:0;display:flex;flex-direction:column"><b class="ellip" style="font-size:15px">${esc(a.name || '（尚未設定稱呼）')}</b>
        <span class="sub small ellip">${esc(a.label)}</span><span class="sub small">${status}</span></span>
      <button class="chip" data-act="logout">登出</button></div></div></div>`;
}

function settingsHtml() {
  const row = (title, desc, key) => `<div class="opt"><span class="tx"><b>${title}</b><span>${desc}</span></span>${toggleHtml(P[key], 'pref', key)}</div>`;
  return `<div class="page" style="gap:20px">
    <div class="pagehead"><button class="ibtn" data-act="close">${svg(ICON.back, 20)}</button><div class="t2" style="font-size:24px">設定</div></div>
    ${accountHtml()}
    ${contactsHtml()}
    <div style="display:flex;flex-direction:column;gap:8px"><div class="section-k">常用地點</div><div class="box">
      ${homePlace() ? '' : `<div class="contact"><span class="ini">家</span><span style="flex:1;min-width:0;display:flex;flex-direction:column"><b style="font-size:15px">家</b><span class="sub small">尚未設定</span></span>
        <button class="chip" data-act="placeEdit" data-arg="home">設定</button></div>`}
      ${P.places.map(sp => `<div class="contact"><span class="ini">${esc(sp.label.slice(0, 1))}</span>
        <span style="flex:1;min-width:0;display:flex;flex-direction:column"><b class="ellip" style="font-size:15px">${esc(sp.label)}</b>
          <span class="sub small">${esc([sp.name, sp.addr].filter(Boolean).join(' · '))}</span></span>
        <button data-act="placeEdit" data-arg="${sp.id}" class="ibtn" style="border:0" title="修改">${svg(ICON.edit)}</button></div>`).join('')}
      <button class="opt" data-act="placeEdit" data-arg="new" style="color:${STEEL};font-weight:700;font-size:14px"><span class="ini" style="background:none;border:1px dashed var(--color-accent-500);font-weight:400;font-size:18px">+</span>新增常用地點</button>
    </div></div>
    <div style="display:flex;flex-direction:column;gap:8px"><div class="section-k">導航</div><div class="box">
      ${row('語音提示', '轉彎方向、事故熱點與前方路況，不用一直看手機', 'voice')}
      ${row('安心據點提醒', '經過超商、派出所前主動提醒', 'remind')}
    </div></div>
  </div>`;
}
const LAYERS = [
  ['police', '<span class="m-spot police">警</span>', '派出所', '警察局、分局與派出所'],
  ['store', '<span class="m-spot store">店</span>', '24 小時超商', '可以進去求助的便利商店'],
  ['hot', '<span class="m-hot" style="margin:0 9px"><span><b>!</b></span></span>', '事故熱點', '交通事故密集的路口與路段'],
  ['fence', '<span style="width:26px;height:14px;background:#e0e6ee;border:1px dashed #94bce3;display:inline-block"></span>', '校園範圍', '到校判斷用的校園範圍'],
];
const LABEL_SUGGEST = ['家', '學校', '補習班', '安親班', '外婆家'];
function placeHtml() {
  const e = S.placeEdit, ready = e.label.trim() && e.sel;
  return `<div class="page">
    <div class="pagehead"><button class="ibtn" data-act="plClose">${svg(ICON.back, 20)}</button>
      <div class="t2" style="font-size:24px">${e.isNew ? '新增常用地點' : `修改「${esc(e.label)}」`}</div></div>
    <div style="display:flex;flex-direction:column;gap:6px">
      <div class="section-k">名稱</div>
      <input class="input" data-input="plLabel" value="${esc(e.label)}" maxlength="10" ${e.id === 'home' ? 'readonly' : ''}>
      ${e.id === 'home' ? '' : `<div class="quick">${LABEL_SUGGEST.filter(x => x !== '家' || !homePlace()).map(x => `<button class="chip" data-act="plLabel" data-arg="${x}">${x}</button>`).join('')}</div>`}
    </div>
    <div style="display:flex;flex-direction:column;gap:6px">
      <div class="section-k">位置</div>
      ${e.sel ? `<div class="selcard"><span style="color:${STEEL};line-height:0">${svg(ICON.pin, 20)}</span>
        <div style="min-width:0"><div style="font-weight:700">${esc(e.sel.name)}</div><div class="sub small">${esc(e.sel.addr || '')}</div></div></div>` : ''}
      <input class="input" data-input="plQ" value="${esc(e.q)}" placeholder="${e.sel ? '重新輸入地址或地點' : '輸入地址或地點'}" autocomplete="off">
      <div class="quick">
        <button class="chip" data-act="plMyLoc"><b>定</b>使用目前位置</button>
        <button class="chip" data-act="plMapPick">${svg(ICON.pin, 15)}在地圖上點選</button>
      </div>
      <div id="plList"></div>
    </div>
    <div style="margin-top:auto;display:flex;flex-direction:column;gap:8px">
      <button class="primary ${ready ? '' : 'dis'}" data-act="plNext">下一步：在地圖上確認</button>
      ${e.isNew ? '' : `<button class="ghost full" style="border-color:var(--red);${e.del ? 'background:oklch(0.52 0.19 27);color:#fff' : 'color:oklch(0.48 0.18 27)'}" data-act="plDelete">${e.del ? '確定刪除？' : '刪除這個地點'}</button>`}
    </div>
  </div>`;
}
function renderPlaceList() {
  const el = $('plList'), e = S.placeEdit; if (!el || !e) return;
  let html = e.msg ? `<div class="note">${esc(e.msg)}</div>` : '';
  const q = e.q.trim();
  if (q) {
    const outside = outsideTaipei(q, e.results.length > 0);
    if (outside) html += `<div class="err">${OUTSIDE_MSG}</div>`;
    html += e.results.map((p, i) => `<button class="place" data-act="plPick" data-arg="${i}"><span class="g">${esc(p.glyph)}</span>
      <span style="flex:1;min-width:0;display:flex;flex-direction:column"><span class="nm">${esc(p.name)}</span><span class="ad ellip">${esc(p.addr)}</span></span></button>`).join('');
  }
  el.innerHTML = html;
}
// 地圖上確認：不蓋住地圖，只在下方顯示名稱、地址與按鈕
function placeConfirmHtml() {
  const e = S.placeEdit;
  return `<div class="bottom" style="z-index:830">
    <div class="t2">確認「${esc(e.label)}」的位置</div>
    <div class="selcard"><span style="color:var(--red);line-height:0">${svg(ICON.pin, 20)}</span>
      <div style="min-width:0"><div style="font-weight:700">${esc(e.sel.name)}</div><div class="sub small">${esc(e.sel.addr || '')}</div></div></div>
    <div class="sub small">地圖上的紅色大頭針就是要儲存的位置，請確認沒有選錯。</div>
    <button class="fill" data-act="plSave">${svg(ICON.check, 18)}確認儲存</button>
    <button class="ghost full" data-act="plBack">返回修改</button>
  </div>`;
}

// 緊急聯絡人：收到的邀請（確認／拒絕）、已確認的聯絡人、我送出待確認的邀請
function contactsHtml() {
  const SW = window.SafeWalk, C = SW.contacts || { incoming: [], outgoing: [], accepted: [] };
  const head = '<div class="section-k">緊急聯絡人</div>';
  if (!SW.account) {
    return `<div style="display:flex;flex-direction:column;gap:8px">${head}<div class="box">
      <div class="opt"><span class="tx"><b>登入後才能新增緊急聯絡人</b><span>用對方的手機號碼或 Email 送出邀請，對方確認後就會互相加入</span></span>
        <a class="chip" href="auth.html" style="text-decoration:none;color:inherit">登入</a></div>
      ${P.contacts.map(c => personRow(c, `<span class="sub small">${esc(c.phone || c.account || '')}</span>`, '')).join('')}
    </div></div>`;
  }
  const rm = (id, text) => `<button class="chip ${S.removing === id ? 'danger' : ''}" data-act="contactRemove" data-arg="${esc(id)}">${S.removing === id ? '確定？' : text}</button>`;
  const rows = [
    ...C.incoming.map(c => `<div class="contact invite-in"><span class="ini">${esc((c.name || '?').slice(0, 1))}</span>
      <span style="flex:1;min-width:0;display:flex;flex-direction:column"><b class="ellip" style="font-size:15px">${esc(c.name || c.account)}</b>
        <span class="sub small">想把你加為緊急聯絡人 · ${esc(c.account || '')}</span>
        <span style="display:flex;gap:6px;margin-top:6px"><button class="chip on" data-act="inviteAccept" data-arg="${esc(c.id)}">確認</button>
          <button class="chip" data-act="inviteDecline" data-arg="${esc(c.id)}">拒絕</button></span></span></div>`),
    ...C.accepted.map(c => personRow(c, `<span class="sub small">${esc(c.phone || c.account || '')}</span>
        ${c.phone ? '' : '<span class="sub small" style="color:oklch(0.48 0.18 27)">對方沒有綁定手機，求救簡訊傳不到</span>'}`, rm(c.id, '解除'))),
    ...C.outgoing.map(c => personRow(c, `<span class="sub small">${c.status === 'declined' ? '<b style="color:oklch(0.48 0.18 27)">對方已拒絕</b>' : '<span class="badge">待對方確認</span>'} ${esc(c.account || '')}</span>`,
        rm(c.id, c.status === 'declined' ? '移除' : '取消'))),
  ];
  return `<div style="display:flex;flex-direction:column;gap:8px">${head}<div class="box">
    ${SW.contacts && !SW.contacts.ready ? '<div class="opt"><span class="tx"><span>讀取中…</span></span></div>' : rows.join('')}
    <button class="opt" data-act="invOpen" style="color:${STEEL};font-weight:700;font-size:14px"><span class="ini" style="background:none;border:1px dashed var(--color-accent-500);font-weight:400;font-size:18px">+</span>新增緊急聯絡人</button>
  </div></div>`;
}
const personRow = (c, detail, action) => `<div class="contact"><span class="ini">${esc((c.name || '?').slice(0, 1))}</span>
  <span style="flex:1;min-width:0;display:flex;flex-direction:column"><b class="ellip" style="font-size:15px">${esc(c.name || c.account)}</b>${detail}</span>${action}</div>`;

function sharePickHtml() {
  const sp = S.sharePick, list = window.SafeWalk.contacts.accepted, n = sp.sel.size;
  return `<div class="scrim" style="z-index:860" data-act="shareCancel"></div><div class="bottom" style="z-index:870">
    <div class="t2">要分享這次行程給誰？</div>
    <div class="sub">勾選的人可以即時看到你的位置，抵達時會收到通知。</div>
    <div class="box">${list.map(c => `<button class="opt" data-act="shareToggle" data-arg="${esc(c.uid)}">
      <span class="ini">${esc((c.name || '?').slice(0, 1))}</span><span class="tx"><b>${esc(c.name || c.account)}</b><span>${esc(c.phone || c.account || '')}</span></span>
      <span class="checkbox ${sp.sel.has(c.uid) ? 'on' : ''}"></span></button>`).join('')}</div>
    <button class="fill" data-act="${n ? 'shareGo' : 'shareSkip'}">${svg(ICON.nav, 18)}${n ? `開始導航並分享給 ${n} 人` : '開始導航（不分享）'}</button>
    ${n ? '<button class="ghost full" data-act="shareSkip">這次不分享，直接開始</button>' : ''}
  </div>`;
}

function inviteHtml() {
  const inv = S.invite;
  return `<div class="scrim" style="z-index:860" data-act="invClose"></div><div class="bottom" style="z-index:870">
    <div class="t2">新增緊急聯絡人</div>
    <div class="sub">輸入對方註冊 SafeWalk 用的手機號碼或 Email。送出後對方會收到邀請，確認後你們就會互相成為緊急聯絡人。</div>
    <input class="input" id="invQ" data-input="invQ" value="${esc(inv.q)}" autocomplete="off">
    ${inv.msg ? `<div class="${inv.ok ? 'note' : 'err'}">${esc(inv.msg)}</div>` : ''}
    ${inv.notFound ? `<button class="ghost full" data-act="invShare">${svg(ICON.share)}傳註冊連結給對方</button>` : ''}
    <button class="fill ${inv.busy ? 'dis' : ''}" data-act="invSend">${inv.busy ? '送出中…' : '送出邀請'}</button>
    <button class="ghost full" data-act="invClose">取消</button>
  </div>`;
}

addEventListener('resize', () => { renderFabs(); renderSheet(); });

/* ---------- 啟動：有定位就以目前位置為起點，否則用「家」 ---------- */
(async function init() {
  if (homePlace()) S.from = savedEndpoint(homePlace());
  render();
  // 斷網也能開啟頁面（sw.js 把網頁檔案存在手機）
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn('離線功能無法啟用', e));
  // 上次導航還沒結束（重新整理、關掉頁面）：問要不要繼續
  const saved = window.Offline && !SIM && await Offline.loadTrip();
  if (saved && !S.nav) { S.resume = saved; S.panel = 'resume'; renderOverlay(); }
  try { const me = await myLocationPlace(); S.from = me; map.setView([me.lat, me.lon], 16); startWatch(); }
  catch (e) {
    if (e.outside) toast(OUTSIDE_MSG);  // 地圖留在臺北市
    else if (S.from) drawMap(true);
  }
  render();
})();
