/* SafeWalk 互動原型：學生端串接後端 API，家長端與分享／SOS 先在前端模擬（之後接 Firebase）。 */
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
const HOLD_MS = 3000, COOLDOWN_MS = 180000;
const FENCE_BUFFER_M = 50;  // 進入校園圍籬 50 公尺內即視為到校（路網通常只到校門外的馬路）
// 示範用地點；正式版「我的位置」來自 GPS，「家」由使用者儲存
const PRESETS = [
  { name: '家', addr: '中山區松江路 170 巷（示範）', glyph: '家', lon: 121.5330, lat: 25.0560 },
  { name: '我的位置', addr: '模擬 GPS：長安東路一段', glyph: '定', lon: 121.5262, lat: 25.0490 },
];
const DEPARTS = [
  { key: 'now', label: '現在' },
  { key: '07:20', label: '上學 07:20' },
  { key: '17:30', label: '放學 17:30' },
  { key: '19:30', label: '晚上 19:30' },
];
const SPEEDS = { 慢: 20, 一般: 40, 快: 90 };  // 模擬時每秒前進公尺數
const ARROW = {
  right: ['m15 14 5-5-5-5', 'M4 20v-7a4 4 0 0 1 4-4h12'],
  left: ['m9 14-5-5 5-5', 'M20 20v-7a4 4 0 0 0-4-4H4'],
  uturn: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
  up: ['m5 12 7-7 7 7', 'M12 19V5'],
};

const S = {
  from: { ...PRESETS[0] }, to: null,
  routes: null, night: false, mode: 'friendly', loading: false, error: '',
  spots: [], hotspots: [], depart: 'now', speed: '一般',
  screen: 'plan', overlay: null, spot: null, picking: null,
  search: { field: 'to', from: '', to: '', results: [] },
  layerOn: true, nearOnly: false,
  autoShare: false, contacts: [{ id: 'mom', name: '媽媽', phone: '0912-345-678', on: true }, { id: 'dad', name: '爸爸', phone: '0933-222-111', on: true }],
  arriveNotify: true, voice: true, remind: true, edit: null,
  nav: null, shared: false, toast: null, arrived: false,
  sos: { hold: 0, sheet: null, type: null, note: '', until: 0, place: '' },
  pView: 'lock', pStatus: 'idle', events: [], banner: null,
};

/* ---------- 幾何工具（公尺，臺北緯度的平面近似） ---------- */
const KX = 111320 * Math.cos(25.05 * Math.PI / 180), KY = 110540;
const dist = (a, b) => Math.hypot((a[0] - b[0]) * KX, (a[1] - b[1]) * KY);
function lineOf(route) {
  const g = route.geometry;
  return g.type === 'LineString' ? g.coordinates : g.coordinates.flat();
}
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
function polysOf(g) { return !g ? [] : g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : []; }
function inFence(p, g) {
  return polysOf(g).some(poly => inRing(p, poly[0]) && !poly.slice(1).some(h => inRing(p, h)));
}
// 回傳到圍籬的距離（公尺），在圍籬內為 0
function fenceDistance(p, g) {
  if (inFence(p, g)) return 0;
  return Math.min(Infinity, ...polysOf(g).map(poly => project(poly[0], cumulative(poly[0]), p).d));
}

/* ---------- 時間 ---------- */
function departDate() {
  const d = new Date();
  if (S.depart !== 'now') { const [h, m] = S.depart.split(':'); d.setHours(+h, +m, 0, 0); }
  return d;
}
const pad = n => String(n).padStart(2, '0');
const hhmm = d => pad(d.getHours()) + ':' + pad(d.getMinutes());
function simNow() {
  const d = departDate();
  if (S.nav) d.setMinutes(d.getMinutes() + Math.round(S.nav.pos / WALK_M_PER_MIN));
  return d;
}
function eta(r) { const d = departDate(); d.setMinutes(d.getMinutes() + Math.round(r.minutes)); return hhmm(d); }
function isoLocal(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; }

/* ---------- API ---------- */
async function api(path, params) {
  const url = API + path + '?' + new URLSearchParams(params);
  const res = await fetch(url);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || res.statusText);
  return res.json();
}

async function loadRoutes() {
  if (!S.from || !S.to) return;
  S.loading = true; S.error = ''; S.routes = null; render();
  try {
    const q = { from_lat: S.from.lat, from_lon: S.from.lon, to_lat: S.to.lat, to_lon: S.to.lon };
    if (S.depart !== 'now') q.depart_at = isoLocal(departDate());
    const res = await api('/routes', q);
    S.routes = Object.fromEntries(res.routes.map(r => [r.mode, r]));
    S.night = res.night;
    await loadContext();
  } catch (e) {
    S.error = '無法取得路線：' + e.message;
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
  // 只留三條路線附近（150 公尺內）的熱點，避免畫面被整區的熱點蓋滿
  const lines = ORDER.map(m => { const pts = lineOf(S.routes[m]); return [pts, cumulative(pts)]; });
  S.hotspots = ov.accident_hotspots.map(h => ({ n: h.n, p: h.geometry.coordinates }))
    .filter(h => lines.some(([pts, cum]) => project(pts, cum, h.p).d < 150));
}

/* ---------- 地圖 ---------- */
const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([25.056, 121.53], 15);
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
L.tileLayer(TILES, { attribution: '© OpenStreetMap', maxZoom: 19 }).addTo(map);
const layers = { fence: L.layerGroup().addTo(map), routes: L.layerGroup().addTo(map), hot: L.layerGroup().addTo(map),
  spots: L.layerGroup().addTo(map), labels: L.layerGroup().addTo(map), me: L.layerGroup().addTo(map) };
const icon = (html, cls = '') => L.divIcon({ html, className: cls, iconSize: null });
let meMarker = null;

map.on('click', e => {
  if (!S.picking) return;
  const p = { name: '地圖選取位置', addr: `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`, glyph: '點', lon: e.latlng.lng, lat: e.latlng.lat };
  if (S.picking === 'from') S.from = p; else S.to = { ...p, fence: null };
  S.picking = null; loadRoutes();
});

function currentRoute() { return S.nav ? S.nav.route : S.routes && S.routes[S.mode]; }

function spotDistances() {
  const r = currentRoute();
  if (!r) return S.spots;
  const pts = lineOf(r), cum = cumulative(pts);
  return S.spots.map(s => ({ ...s, toRoute: Math.round(project(pts, cum, [s.lon, s.lat]).d) }));
}
function visibleSpots() {
  if (!S.layerOn) return [];
  // 預設顯示路線 150 公尺內的據點；開啟篩選後只留 100 公尺內
  return spotDistances().filter(s => s.toRoute <= (S.nearOnly ? 100 : 150));
}

function drawMap(fit) {
  for (const k of ['fence', 'routes', 'hot', 'spots', 'labels']) layers[k].clearLayers();
  if (S.to) {
    if (S.to.fence) L.geoJSON(S.to.fence, { style: { color: '#94bce3', weight: 1, dashArray: '3 3', fillColor: '#e0e6ee', fillOpacity: .7 }, interactive: false }).addTo(layers.fence);
    L.marker([S.to.lat, S.to.lon], { icon: icon(`<div class="m-school"><div>${S.to.fence ? '校' : '終'}</div><i></i><span>${esc(S.to.name)}</span></div>`), interactive: false }).addTo(layers.fence);
  }
  const navRoute = S.nav && S.nav.route;
  if (S.routes || navRoute) {
    const list = navRoute ? [[S.nav.key, navRoute]] : [...ORDER.filter(m => m !== S.mode), S.mode].map(m => [m, S.routes[m]]);
    for (const [m, r] of list) {
      const sel = navRoute || m === S.mode, st = STYLE[m] || STYLE.friendly;
      const ll = lineOf(r).map(p => [p[1], p[0]]);
      L.polyline(ll, { color: '#fff', weight: sel ? 12 : 8, opacity: 1, interactive: false }).addTo(layers.routes);
      const line = L.polyline(ll, { color: sel ? st.stroke : '#b9c6d3', weight: sel ? 7 : 4.5, dashArray: st.dash, opacity: 1, lineJoin: 'round' }).addTo(layers.routes);
      if (!navRoute) line.on('click', () => { S.mode = m; S.spot = null; render(); drawMap(); });
    }
    if (navRoute) S.nav.doneLine = L.polyline([], { color: '#b7b7ba', weight: 7, interactive: false }).addTo(layers.routes);
    if (!navRoute) {
      for (const m of ORDER) {
        const r = S.routes[m], pts = lineOf(r), cum = cumulative(pts);
        const p = pointAt(pts, cum, cum[cum.length - 1] * STYLE[m].at).p, on = m === S.mode;
        const st = on ? `background:${STYLE[m].text};color:#fff;border-color:${STYLE[m].text}` : '';
        L.marker([p[1], p[0]], { icon: icon(`<div class="m-label" style="${st}"><b>${Math.round(r.minutes)} 分</b><span>${r.label}</span></div>`), zIndexOffset: on ? 900 : 800 })
          .on('click', () => { S.mode = m; render(); drawMap(); }).addTo(layers.labels);
      }
    }
    const r = currentRoute(), pts = lineOf(r), cum = cumulative(pts);
    for (const h of S.hotspots) {
      const near = project(pts, cum, h.p).d < 20;
      L.marker([h.p[1], h.p[0]], { icon: icon(`<div class="m-hot ${near ? '' : 'dim'}" title="事故熱點"><span><b>!</b></span></div>`), interactive: false }).addTo(layers.hot);
    }
    for (const s of visibleSpots()) {
      const kind = s.kind === 'police' ? 'police' : 'store';
      L.marker([s.lat, s.lon], { icon: icon(`<div class="m-spot ${kind}">${kind === 'police' ? '警' : '店'}<span class="h24">24H</span></div>`) })
        .on('click', () => { S.spot = s.id; renderOverlay(); }).addTo(layers.spots);
    }
    if (fit) {
      const b = L.latLngBounds(list.flatMap(([, r]) => lineOf(r).map(p => [p[1], p[0]])));
      map.fitBounds(b, { paddingTopLeft: [30, 120], paddingBottomRight: [70, sheetHeight() + 30], maxZoom: 17 });
    }
  }
  drawMe();
}

function mePos() {
  if (S.nav) return S.nav.me;
  return S.from ? [S.from.lon, S.from.lat] : null;
}
function drawMe() {
  const p = mePos();
  if (!p) { layers.me.clearLayers(); meMarker = null; return; }
  if (!meMarker) meMarker = L.marker([p[1], p[0]], { icon: icon('<div class="m-me"><i></i></div>'), interactive: false, zIndexOffset: 1000 }).addTo(layers.me);
  else meMarker.setLatLng([p[1], p[0]]);
}

/* ---------- 導航模擬 ---------- */
function buildPrompts(route, dest) {
  const pts = lineOf(route), cum = cumulative(pts), list = [];
  for (const s of route.steps || []) {
    if (s.action === 'depart') list.push({ at: 0, text: s.instruction });
    else if (s.action !== 'arrive' && s.action !== 'straight') list.push({ at: s.start_m - 30, text: '前方 30 公尺' + s.instruction });
  }
  for (const h of route.hotspot_points || []) {
    const q = project(pts, cum, [h.lon, h.lat]);
    list.push({ at: q.along - 45, warn: true, text: '前方路口是事故熱點，請停、看、聽再通過' });
  }
  if (S.remind) {
    for (const s of [...(route.police || []).map(p => ({ ...p, t: '派出所' })), ...(route.stores || []).map(p => ({ ...p, t: '超商' }))]) {
      const q = project(pts, cum, [s.lon, s.lat]);
      const name = s.t === '派出所' ? s.name : s.brand + (s.name ? ' ' + s.name : '');
      list.push({ at: q.along - 60, text: `前方有${name}，需要時可以進去求助` });
    }
  }
  list.push({ at: cum[cum.length - 1] - 60, text: dest.fence ? `即將抵達${dest.name}，請從校門口進入` : `即將抵達${dest.name}` });
  return list.map(p => ({ ...p, at: Math.max(0, p.at) })).sort((a, b) => a.at - b.at);
}

function startNav(route, key, dest) {
  stopNav();
  const pts = lineOf(route), cum = cumulative(pts);
  S.nav = { route, key, dest, pts, cum, total: cum[cum.length - 1], pos: 0, me: pts[0], prompts: buildPrompts(route, dest), fired: 0, caption: '', warn: false };
  S.screen = 'nav'; S.overlay = null; S.spot = null; S.arrived = false;
  render(); drawMap(false);
  map.setView([pts[0][1], pts[0][0]], 16);
  S.nav.timer = setInterval(tick, 100);
  tick();
}
function stopNav() {
  if (S.nav && S.nav.timer) clearInterval(S.nav.timer);
  try { speechSynthesis.cancel(); } catch (e) { /* 部分瀏覽器不支援 */ }
}
function tick() {
  const n = S.nav;
  n.pos = Math.min(n.total, n.pos + SPEEDS[S.speed] / 10);
  const { p, i } = pointAt(n.pts, n.cum, n.pos);
  n.me = p;
  while (n.fired < n.prompts.length && n.prompts[n.fired].at <= n.pos) {
    const q = n.prompts[n.fired++];
    n.caption = q.text; n.warn = !!q.warn; speak(q.text);
  }
  if (n.doneLine) n.doneLine.setLatLngs([...n.pts.slice(0, i), p].map(c => [c[1], c[0]]));
  drawMe();
  if (!map.getBounds().pad(-0.25).contains([p[1], p[0]])) map.panTo([p[1], p[0]], { animate: true });
  // 到校以地理圍籬判斷：進入校園 50 公尺內就算抵達；非學校目的地則走到終點
  const inside = n.dest.fence && fenceDistance(p, n.dest.fence) <= FENCE_BUFFER_M;
  if (inside) n.viaFence = true;
  if (inside || n.pos >= n.total) { clearInterval(n.timer); n.timer = null; setTimeout(arrive, 400); }
  renderNavTop(); updateNavSheet(); renderClock();
  if (S.pView === 'app') renderParent();
}
// 導航中只更新文字，不重建按鈕，避免點擊落空
function updateNavSheet() {
  const n = S.nav;
  if (!$('navRemain')) return renderSheet();
  $('navRemain').textContent = remainMin() + ' 分鐘';
  $('navMeters').textContent = Math.round((n.total - n.pos) / 10) * 10;
}
function speak(t) {
  if (!S.voice) return;
  try { const u = new SpeechSynthesisUtterance(t); u.lang = 'zh-TW'; u.rate = 1.05; speechSynthesis.cancel(); speechSynthesis.speak(u); } catch (e) { /* 無語音引擎 */ }
}
function nextTurn() {
  const n = S.nav;
  return (n.route.steps || []).find(s => ['left', 'right', 'uturn'].includes(s.action) && s.start_m > n.pos);
}
function remainMin() { return S.nav ? Math.max(0, Math.ceil((S.nav.total - S.nav.pos) / WALK_M_PER_MIN)) : 0; }

function arrive() {
  const n = S.nav; if (!n) return;
  S.arrived = true;
  const t = hhmm(simNow());
  if (n.dest.fence && n.viaFence) {
    S.pStatus = S.arriveNotify && S.shared ? 'arrived' : S.pStatus;
    speak('已抵達學校' + (S.arriveNotify && S.shared ? '，已通知家長' : ''));
    if (S.arriveNotify && S.shared) addEvent({ kind: 'arrive', title: '小安已安全到校', body: `${t} 進入${n.dest.name}校園 ${FENCE_BUFFER_M} 公尺範圍（地理圍籬偵測）` });
  } else {
    speak('已抵達' + n.dest.name);
    if (S.shared) addEvent({ kind: 'arrive', title: '小安已抵達' + n.dest.name, body: t + ' 抵達' });
  }
  render();
}
function endNav() {
  stopNav();
  S.nav = null; S.screen = 'plan'; S.arrived = false; S.shared = false; S.overlay = null;
  if (S.pStatus === 'enroute') S.pStatus = 'idle';
  render(); drawMap(true);
}

/* ---------- 分享與家長端事件 ---------- */
function names() { const n = S.contacts.filter(c => c.on).map(c => c.name); return n.length ? n.join('、') : '家長'; }
function momOn() { return S.contacts.some(c => c.id === 'mom' && c.on); }
function addEvent(ev) {
  if (!momOn()) return;
  const e = { ...ev, id: Date.now() + Math.random(), time: hhmm(simNow()) };
  S.events = [e, ...S.events].slice(0, 6);
  S.banner = e; clearTimeout(S.bannerT);
  S.bannerT = setTimeout(() => { S.banner = null; renderParent(); }, 4200);
  renderParent();
}
function share(route, label) {
  S.shared = true; S.pStatus = 'enroute';
  S.toast = { title: '已傳送給' + names(), sub: `${label}路線 · 預計 ${eta(route)} 到校` };
  clearTimeout(S.toastT); S.toastT = setTimeout(() => { S.toast = null; renderOverlay(); }, 3600);
  addEvent({ kind: 'share', title: '小安出發了', body: `${label}路線 · 預計 ${eta(route)} 抵達${S.to.name}` });
}
function go(withShare) {
  const r = S.routes[S.mode];
  if (withShare) share(r, r.label);
  startNav(r, S.mode, S.to);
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
    if (v >= 1) { clearInterval(holdT); S.sos.hold = 0; openSos(); }
  }, 30);
});
for (const ev of ['pointerup', 'pointerleave']) sosBtn.addEventListener(ev, () => { clearInterval(holdT); if (S.sos.hold) { S.sos.hold = 0; renderSos(); } });
sosBtn.addEventListener('contextmenu', e => e.preventDefault());

async function openSos() {
  try { navigator.vibrate && navigator.vibrate(80); } catch (e) { /* 不支援震動 */ }
  S.sos.type = null; S.sos.note = '';
  S.sos.sheet = Date.now() < S.sos.until ? 'limited' : 'confirm';
  S.overlay = 'sos'; render();
  // 附上最近的派出所，給家長與學生參考
  const p = mePos();
  try {
    const near = await api('/safe-spots', { lat: p[1], lon: p[0], radius_m: 2000, kind: 'police', limit: 1 });
    const police = near.find(s => s.kind === 'police');
    S.sos.place = police ? `最近的派出所：${police.name}（約 ${police.distance_m} 公尺${police.phone ? '，' + police.phone : ''}）` : '';
  } catch (e) { S.sos.place = ''; }
  renderOverlay();
}
function sendSos() {
  const type = S.sos.type === '其他' ? (S.sos.note.trim() || '其他') : (S.sos.type || '未說明');
  S.sos.sheet = 'sent'; S.sos.until = Date.now() + COOLDOWN_MS; S.pStatus = 'sos'; S.sos.sent = type;
  addEvent({ kind: 'sos', title: '小安發出緊急通報：' + type, body: '點開查看位置，或直接撥打電話' });
  renderOverlay();
}

/* ---------- 搜尋 ---------- */
let searchT = null;
function openSearch(field) {
  S.search = { field, from: S.from ? S.from.name : '', to: S.to ? S.to.name : '', results: [], fromSel: S.from, toSel: S.to };
  S.overlay = 'search'; renderOverlay(); searchSchools();
}
function searchSchools() {
  clearTimeout(searchT);
  const q = (S.search[S.search.field] || '').trim();
  if (!q || PRESETS.some(p => p.name === q)) { S.search.results = []; renderSearchList(); return; }
  searchT = setTimeout(async () => {
    try { S.search.results = (await api('/schools', { q })).map(s => ({ ...s, glyph: '校', addr: s.address, fence: s.geofence })); }
    catch (e) { S.search.results = []; }
    renderSearchList();
  }, 250);
}
function pickPlace(p) {
  const f = S.search.field;
  S.search[f] = p.name; S.search[f + 'Sel'] = p;
  S.search.field = f === 'from' ? 'to' : 'from';
  S.search.results = [];
  renderOverlay();
}

/* ---------- 動作 ---------- */
const A = {
  tab: m => { S.mode = m; S.spot = null; render(); drawMap(); },
  start: () => { if (!S.routes) return; if (S.autoShare) go(true); else { S.overlay = 'ask'; renderOverlay(); } },
  shareGo: () => go(true),
  noShare: () => go(false),
  manualShare: () => { if (S.routes) { share(S.routes[S.mode], S.routes[S.mode].label); render(); } },
  endNav, finish: endNav,
  toggleVoice: () => { if (S.voice) try { speechSynthesis.cancel(); } catch (e) { /* noop */ } S.voice = !S.voice; render(); },
  openLayers: () => { S.overlay = 'layers'; S.spot = null; renderOverlay(); },
  close: () => { S.overlay = null; S.spot = null; S.edit = null; render(); },
  layerOn: () => { S.layerOn = !S.layerOn; renderOverlay(); drawMap(); renderTopRight(); },
  nearOnly: () => { if (S.layerOn) { S.nearOnly = !S.nearOnly; renderOverlay(); drawMap(); } },
  closeSpot: () => { S.spot = null; renderOverlay(); },
  goSpot: async () => {
    const s = spotDistances().find(x => x.id === S.spot); if (!s) return;
    const p = mePos();
    S.spot = null; renderOverlay();
    try {
      const res = await api('/routes', { from_lat: p[1], from_lon: p[0], to_lat: s.lat, to_lon: s.lon, night: S.night });
      const r = res.routes.find(x => x.mode === 'friendly') || res.routes[0];
      if (S.shared || S.nav) addEvent({ kind: 'share', title: '小安正前往' + s.name, body: '預計 ' + eta(r) + ' 抵達安心據點' });
      startNav(r, 'friendly', { name: s.name, lon: s.lon, lat: s.lat, fence: null });
    } catch (e) { alert('無法規劃前往據點的路線：' + e.message); }
  },
  openFrom: () => openSearch('from'),
  openTo: () => openSearch('to'),
  focus: f => { S.search.field = f; renderSearchFocus(); searchSchools(); },
  pick: i => pickPlace(i < 0 ? PRESETS[-i - 1] : S.search.results[i]),
  swap: () => { const s = S.search; [s.from, s.to, s.fromSel, s.toSel] = [s.to, s.from, s.toSel, s.fromSel]; renderOverlay(); },
  mapPick: () => { S.picking = S.search.field; S.overlay = null; render(); },
  cancelPick: () => { S.picking = null; render(); },
  confirmSearch: () => {
    const s = S.search;
    if (!s.fromSel || !s.toSel || s.fromSel.name === s.toSel.name) return;
    S.from = s.fromSel; S.to = s.toSel; S.overlay = null; S.mode = 'friendly';
    loadRoutes();
  },
  openSettings: () => { S.overlay = 'settings'; renderOverlay(); },
  setShare: v => { S.autoShare = v === 'auto'; renderOverlay(); },
  toggle: k => { S[k] = !S[k]; renderOverlay(); render(); },
  contact: id => { const c = S.contacts.find(x => x.id === id); c.on = !c.on; renderOverlay(); },
  editContact: id => { const c = S.contacts.find(x => x.id === id); S.edit = c ? { ...c, err: '', del: false } : { id: null, name: '', phone: '', err: '', del: false }; renderOverlay(); },
  saveEdit: () => {
    const e = S.edit, name = e.name.trim(), digits = e.phone.replace(/\D/g, '');
    if (!name) { e.err = '請輸入稱呼'; return renderOverlay(); }
    if (!/^09\d{8}$/.test(digits)) { e.err = '請輸入 10 碼手機號碼，例如 0912-345-678'; return renderOverlay(); }
    const phone = digits.replace(/^(\d{4})(\d{3})(\d{3})$/, '$1-$2-$3');
    if (e.id) Object.assign(S.contacts.find(x => x.id === e.id), { name, phone });
    else S.contacts.push({ id: 'c' + Date.now(), name, phone, on: true });
    S.edit = null; renderOverlay();
  },
  delEdit: () => { if (!S.edit.del) { S.edit.del = true; return renderOverlay(); } S.contacts = S.contacts.filter(x => x.id !== S.edit.id); S.edit = null; renderOverlay(); },
  closeEdit: () => { S.edit = null; renderOverlay(); },
  sosType: t => { S.sos.type = S.sos.type === t ? null : t; renderOverlay(); },
  sosSend: sendSos,
  sosClose: () => { S.sos.sheet = null; S.overlay = null; render(); },
  pView: v => { S.pView = v; renderParent(); },
  depart: k => { S.depart = k; renderControls(); loadRoutes(); },
  speed: k => { S.speed = k; renderControls(); },
  jump: k => JUMPS[k].go(),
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
  if (k === 'from' || k === 'to') { S.search[k] = e.target.value; S.search[k + 'Sel'] = null; S.search.field = k; searchSchools(); renderSearchFocus(); }
  if (k === 'sosNote') S.sos.note = e.target.value;
  if (k === 'editName') { S.edit.name = e.target.value; }
  if (k === 'editPhone') { S.edit.phone = e.target.value; }
});

const JUMPS = [
  { label: '路線規劃', go: () => { if (S.nav) endNav(); S.overlay = null; render(); } },
  { label: '輸入起訖點', go: () => { if (S.nav) endNav(); openSearch('to'); } },
  { label: '出發前詢問分享', go: () => { if (S.nav) endNav(); S.overlay = 'ask'; renderOverlay(); } },
  { label: '語音導航中', go: () => { if (S.routes) go(true); } },
  { label: '一鍵通報確認', go: () => openSos() },
  { label: '安心據點圖層', go: () => A.openLayers() },
  { label: '個人設定', go: () => A.openSettings() },
];

/* ---------- 畫面 ---------- */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const corners = '<i class="corner tl"></i><i class="corner tr"></i><i class="corner bl"></i><i class="corner br"></i>';
const svg = (paths, size = 18, s = 24) => `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 ${s} ${s}">${paths}</svg>`;
const ICON = {
  nav: '<polygon points="3 11 22 2 13 21 11 13 3 11"/>',
  share: '<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>',
  back: '<path d="m15 18-6-6 6-6"/>', close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>',
  swap: '<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>',
  edit: '<path d="M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z"/><path d="m15 5 4 4"/>',
  speaker: '<path d="M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6A1.4 1.4 0 0 1 5.4 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5z"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
};

function sheetHeight() { return $('sheet').offsetHeight || 380; }

function render() {
  renderTop(); renderSheet(); renderOverlay(); renderSos(); renderTopRight(); renderParent(); renderClock();
}
function renderClock() {
  for (const el of document.querySelectorAll('.clock')) el.textContent = hhmm(simNow());
}

function renderTop() {
  if (S.screen === 'nav') return renderNavTop();
  $('top').innerHTML = S.picking
    ? `<div class="pickhint"><span>在地圖上點選${S.picking === 'from' ? '起點' : '終點'}</span><button data-act="cancelPick" style="color:#fff;font-weight:700">取消</button></div>`
    : `<div class="blueprint panel odbar">${corners}
        <div style="flex:1;min-width:0;display:flex;gap:9px;align-items:center;height:100%">
          <button class="from" data-act="openFrom"><span class="dot"></span><span class="ellip">${esc(S.from ? S.from.name : '選擇起點')}</span></button>
          <span style="color:var(--color-neutral-500);font-size:13px">→</span>
          <button class="to" data-act="openTo"><span class="sq"></span><span class="ellip">${esc(S.to ? S.to.name : '選擇學校')}</span></button>
        </div>
        <button class="avatar" data-act="openSettings" title="個人設定">安</button>
      </div>`;
}
function renderNavTop() {
  const n = S.nav; if (!n) return;
  const t = nextTurn();
  const ar = ARROW[t ? t.action : 'up'];
  const d = t ? Math.max(0, Math.round((t.start_m - n.pos) / 10) * 10) : Math.round((n.total - n.pos) / 10) * 10;
  const instr = t ? t.instruction.split('，')[0] : '直走抵達' + n.dest.name;
  $('top').innerHTML = `
    <div class="navcard">
      <div class="arrow"><svg width="36" height="36" viewBox="0 0 24 24"><path d="${ar[0]}"/><path d="${ar[1]}"/></svg></div>
      <div style="display:flex;flex-direction:column;gap:1px;min-width:0"><div class="dist">${d} 公尺</div><div class="instr">${esc(instr)}</div></div>
    </div>
    ${n.caption ? `<div class="caption ${n.warn ? 'warn' : ''}"><span style="color:${STEEL};line-height:0">${svg(ICON.speaker + '<path d="M16 9a5 5 0 0 1 0 6"/>', 20)}</span><div>${esc(n.caption)}</div></div>` : ''}`;
  $('layerBtn').style.top = (n.caption ? 214 : 158) + 'px';
}
function renderTopRight() {
  $('layerBtn').classList.toggle('off', !S.layerOn);
  if (S.screen !== 'nav') $('layerBtn').style.top = '114px';
}

function renderSheet() {
  const sh = $('sheet');
  if (S.screen === 'nav' && S.nav) {
    const n = S.nav, r = n.route, label = STYLE[n.key] ? r.label : '前往據點';
    sh.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center">
        <div><div class="big" id="navRemain" style="font-size:30px;color:${(STYLE[n.key] || STYLE.friendly).text}">${remainMin()} 分鐘</div>
        <div class="sub"><span id="navMeters">${Math.round((n.total - n.pos) / 10) * 10}</span> 公尺 · ${eta(r)} 抵達 · ${esc(label)}路線</div></div>
        <button class="iconbtn ${S.voice ? 'on' : ''}" data-act="toggleVoice" title="語音">${svg(ICON.speaker + (S.voice ? '<path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.4 18.4a9 9 0 0 0 0-12.8"/>' : '<path d="m22 9-6 6"/><path d="m16 9 6 6"/>'), 22)}</button>
      </div>
      <div class="sharestate"><i class="${S.shared ? 'on' : ''}"></i>${S.shared ? esc(names()) + '正在掌握你的行程' : '這次行程未分享給家長'}</div>
      <button class="ghost full" data-act="endNav">結束導航</button>`;
  } else if (S.loading) {
    sh.innerHTML = `<div class="grab"></div><div class="loading">正在計算三種路線…</div>`;
  } else if (S.error) {
    sh.innerHTML = `<div class="grab"></div><div class="err">${esc(S.error)}</div>`;
  } else if (!S.routes) {
    sh.innerHTML = `<div class="grab"></div><div class="loading">選擇學校後會列出三種路線</div>
      <div class="btns"><button class="primary" data-act="openTo">${svg(ICON.nav)}選擇學校</button></div>`;
  } else {
    const r = S.routes[S.mode], st = STYLE[S.mode];
    const tabs = ORDER.map(m => `<button class="${m === S.mode ? 'on' : ''}" style="border-bottom-color:${m === S.mode ? STYLE[m].stroke : 'transparent'}" data-act="tab" data-arg="${m}">
        <span class="nm" style="color:${STYLE[m].text}">${S.routes[m].label}</span><span class="mn">${Math.round(S.routes[m].minutes)}<small> 分鐘</small></span></button>`).join('');
    const spots = (r.stores || []).length + (r.police || []).length;
    const metrics = [['事故熱點', r.hotspots, r.hotspots ? RED : ''], ['路燈', r.streetlights], ['監視器', r.cctv], ['安心據點', spots]]
      .map(([k, v, c]) => `<div><b style="color:${c || 'inherit'}">${v}</b><span>${k}</span></div>`).join('');
    sh.innerHTML = `<div class="grab"></div>
      <div class="tabs">${tabs}</div>
      <div class="row">
        <div><div class="big">${Math.round(r.minutes)} 分鐘 <span style="font-family:var(--cjk);font-size:13px;font-weight:400;color:var(--color-neutral-700)">步行 ${(r.length_m / 1000).toFixed(1)} 公里</span></div>
        <div class="sub">${eta(r)} 抵達 · 適合${st.fit}<span class="badge ${S.night ? 'night' : ''}">${S.night ? '夜間權重' : '日間權重'}</span></div></div>
        <div class="score"><span class="k">安全指數</span><span class="big" style="color:${st.text}">${r.safety_score}</span></div>
      </div>
      <div class="explain">${esc(r.explanation)}</div>
      <div class="metrics">${metrics}</div>
      <div class="btns">
        <button class="primary blueprint" data-act="start">${corners}${svg(ICON.nav)}開始導航</button>
        <button class="ghost" data-act="manualShare">${svg(ICON.share)}分享</button>
      </div>`;
  }
  requestAnimationFrame(() => { $('sos').style.bottom = (sheetHeight() + 16) + 'px'; });
}

function renderSos() {
  const h = S.sos.hold, cd = Math.max(0, Math.ceil((S.sos.until - Date.now()) / 1000));
  $('sos').classList.toggle('holding', h > 0);
  sosBtn.style.background = h > 0 ? `conic-gradient(#fff ${h * 360}deg, oklch(0.82 0.07 27) 0)` : '#fff';
  $('sosHint').textContent = h > 0 ? `繼續按住 ${Math.ceil(3 - h * 3)} 秒` : cd > 0 ? '已通報' : '長按 3 秒';
}

function toggleHtml(on, act, arg) { return `<button class="toggle ${on ? 'on' : ''}" data-act="${act}" ${arg ? `data-arg="${arg}"` : ''}></button>`; }

function renderOverlay() {
  const o = $('overlay');
  let html = '';
  if (S.toast) html += `<div class="toast blueprint" style="top:${S.screen === 'nav' ? 214 : 114}px">${corners}<div class="check">${svg(ICON.check, 24)}</div>
    <div><div style="font-size:15px;font-weight:700">${esc(S.toast.title)}</div><div class="sub" style="font-size:12px">${esc(S.toast.sub)}</div></div></div>`;

  const sp = S.spot && spotDistances().find(s => s.id === S.spot);
  if (sp) {
    const tel = sp.phone ? sp.phone.replace(/[^\d#]/g, '') : '';
    html += `<div class="popup blueprint">${corners}
      <div style="display:flex;justify-content:space-between;gap:8px"><div class="nm">${esc(sp.name)}</div><button data-act="closeSpot" style="color:var(--color-neutral-600);line-height:0">${svg(ICON.close, 16)}</button></div>
      <div class="sub" style="font-size:12px">${sp.kind === 'police' ? '警察局／派出所' : '便利商店'} · 24 小時</div>
      <div class="sub" style="font-size:12px">距目前路線約 ${sp.toRoute} 公尺${sp.phone ? ' · ' + esc(sp.phone) : ''}</div>
      <div class="grid2"><a class="call ${tel ? '' : 'dis'}" href="tel:${tel}">${svg(ICON.phone, 16)}撥打電話</a><button class="go" data-act="goSpot">${svg(ICON.nav, 16)}導航前往</button></div>
    </div>`;
  }

  if (S.overlay === 'ask' && S.routes) {
    const r = S.routes[S.mode];
    html += `<div class="scrim"></div><div class="center"><div class="modal blueprint">${corners}
      <div class="t2">要把行程分享給家長嗎？</div>
      <div class="body">${r.label}路線 · 預計 ${eta(r)} 到校。${esc(names())}會收到你的路線，到校時也會自動收到通知。</div>
      <button class="fill" data-act="shareGo">分享並出發</button>
      <button class="ghost full" style="height:46px;font-size:14px" data-act="noShare">這次不用</button>
      <button class="link" data-act="openSettings">想每次自動分享？到設定修改</button>
    </div></div>`;
  }

  if (S.overlay === 'layers') {
    const n = visibleSpots().length;
    html += `<div class="scrim" data-act="close"></div><div class="bottom">
      <div class="grab"></div>
      <div style="display:flex;justify-content:space-between;align-items:center"><div class="t2" style="font-size:22px">地圖圖層</div><button data-act="close" style="font-size:14px;font-weight:700;color:${STEEL}">完成</button></div>
      <div style="display:flex;align-items:center;gap:12px"><div style="flex:1"><div style="font-size:15px;font-weight:700">安心據點</div><div class="sub" style="font-size:12px">在地圖上標示可以進去求助的地方</div></div>${toggleHtml(S.layerOn, 'layerOn')}</div>
      <div class="legend" style="opacity:${S.layerOn ? 1 : .35}">
        <div><span class="m-spot police">警</span>警察局／派出所</div><div><span class="m-spot store">店</span>24 小時超商</div>
        <div><span class="m-hot" style="margin:0 9px"><span><b>!</b></span></span>&nbsp;事故熱點</div><div><span class="sw" style="background:#e0e6ee;border:1px dashed #94bce3;height:14px"></span>校園地理圍籬</div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;opacity:${S.layerOn ? 1 : .35}">
        <div class="ctl-label">篩選</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="chip ${S.nearOnly ? 'on' : ''}" data-act="nearOnly">路線 100 公尺內</button></div>
        <div class="sub" style="font-size:12px">目前顯示 ${n} 個據點 · 資料：臺北市警察局、經濟部超商登記（門牌定位）</div>
      </div>
    </div>`;
  }

  if (S.overlay === 'sos') {
    const sheet = S.sos.sheet, cd = Math.max(0, Math.ceil((S.sos.until - Date.now()) / 1000));
    html += `<div class="scrim red"></div><div class="bottom sos">`;
    if (sheet === 'confirm') {
      html += `<div style="font-size:11px;letter-spacing:.12em;color:oklch(0.5 0.19 27);font-weight:700">第二步 · 確認通報</div>
        <div class="t2" style="font-size:26px">確定要發送緊急通報？</div>
        <div class="body">會把你目前的位置傳給緊急聯絡人（${esc(names())}）。</div>
        <div style="display:flex;flex-direction:column;gap:8px">
          <div style="font-size:13px;font-weight:700">發生什麼事？<span style="font-weight:400;color:var(--color-neutral-600)">（可略過）</span></div>
          <div class="sostypes">${['被跟蹤', '受傷', '其他'].map(t => `<button class="${S.sos.type === t ? 'on' : ''}" data-act="sosType" data-arg="${t}">${t}</button>`).join('')}</div>
          ${S.sos.type === '其他' ? `<input class="input" data-input="sosNote" value="${esc(S.sos.note)}" placeholder="簡單描述發生的事，例如：迷路了">` : ''}
        </div>
        <button class="fill red" data-act="sosSend">確認通報</button>
        <button class="ghost full" data-act="sosClose">取消，我按錯了</button>`;
    } else {
      html += `<div class="t2" style="font-size:26px">${sheet === 'limited' ? '你剛剛已經送出通報' : '通報已送出'}</div>
        <div style="display:flex;flex-direction:column;gap:7px">
          <div class="ok"><b>✓</b>${esc(names())} 已收到你的位置</div>
          <div class="ok"><b class="r">!</b>通報類型：${esc(S.sos.sent || '未說明')}</div>
          ${S.sos.place ? `<div class="ok" style="color:var(--color-neutral-700)"><b style="color:inherit">⌖</b>${esc(S.sos.place)}</div>` : ''}
        </div>
        <div style="font-size:14px;font-weight:700">需要立即協助，請直接撥打：</div>
        <div class="calls"><a href="tel:110" style="background:#1d2d3d"><b>110</b><span>報警</span></a><a href="tel:119" style="background:oklch(0.52 0.19 27)"><b>119</b><span>救護／消防</span></a></div>
        <div class="note">為避免誤觸與騷擾，${Math.floor(cd / 60)}:${pad(cd % 60)} 後才能再次通報。</div>
        <button class="ghost full" data-act="sosClose">關閉</button>`;
    }
    html += `</div>`;
  }

  if (S.arrived && S.nav) {
    const d = S.nav.dest, t = hhmm(simNow());
    const text = d.fence && S.nav.viaFence
      ? (S.arriveNotify && S.shared ? `${t} 進入校園範圍，已自動通知${esc(names())}你安全到校。` : S.shared ? `${t} 進入校園範圍。到校通知已在設定中關閉。` : `${t} 進入校園範圍。這次行程沒有分享給家長。`)
      : `${t} 抵達${esc(d.name)}。`;
    html += `<div class="scrim"></div><div class="center"><div class="modal c blueprint" style="padding:28px 22px 18px">${corners}
      <div class="check" style="width:56px;height:56px">${svg(ICON.check, 30)}</div>
      <div class="t2" style="font-size:26px;margin-top:6px">已抵達${esc(d.name)}</div>
      <div class="body">${text}</div>
      <button class="fill dark" data-act="finish" style="margin-top:8px">完成</button>
    </div></div>`;
  }

  if (S.overlay === 'search') html += searchHtml();
  if (S.overlay === 'settings') html += settingsHtml();
  if (S.edit) html += editHtml();
  o.innerHTML = html;
  if (S.overlay === 'search') { renderSearchList(); renderSearchFocus(); }
}

function searchHtml() {
  const s = S.search;
  return `<div class="page">
    <div class="pagehead"><button class="back" data-act="close">${svg(ICON.back, 20)}</button><div class="t2" style="font-size:26px">規劃上學路線</div></div>
    <div class="od blueprint">${corners}
      <div class="rail"><span class="dot" style="width:10px;height:10px"></span><i></i><span class="sq" style="width:10px;height:10px"></span></div>
      <div class="fields">
        <div><div class="lbl">起點</div><input class="input" id="inFrom" data-input="from" value="${esc(s.from)}" placeholder="輸入起點，例如：家" onfocus="A.focus('from')"></div>
        <div><div class="lbl">終點</div><input class="input" id="inTo" data-input="to" value="${esc(s.to)}" placeholder="輸入學校名稱，例如：中山國小" onfocus="A.focus('to')"></div>
      </div>
      <button class="back" style="align-self:center;flex:none" data-act="swap" title="交換起訖點">${svg(ICON.swap, 20)}</button>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap">
      ${PRESETS.map((p, i) => `<button class="chip" style="font-weight:400" data-act="pick" data-arg="${-i - 1}"><b style="color:${STEEL}">${p.glyph}</b> ${p.name}</button>`).join('')}
      <button class="chip" style="font-weight:400" data-act="mapPick"><b style="color:${STEEL}">點</b> 在地圖上選</button>
    </div>
    <div id="searchList"></div>
    <button class="primary blueprint" id="searchGo" data-act="confirmSearch" style="margin-top:auto;flex:none">${corners}查看三種路線</button>
  </div>`;
}
function renderSearchFocus() {
  const f = S.search.field;
  $('inFrom') && $('inFrom').classList.toggle('focus', f === 'from');
  $('inTo') && $('inTo').classList.toggle('focus', f === 'to');
  const s = S.search, ok = s.fromSel && s.toSel && s.fromSel.name !== s.toSel.name;
  $('searchGo') && $('searchGo').classList.toggle('dis', !ok);
}
function renderSearchList() {
  const el = $('searchList'); if (!el) return;
  const s = S.search, q = (s[s.field] || '').trim();
  const same = s.fromSel && s.toSel && s.fromSel.name === s.toSel.name;
  let html;
  if (!q || s[s.field + 'Sel']) {
    html = `<div class="listtitle">${s.field === 'from' ? '選擇起點 · 常用地點' : '選擇終點 · 輸入校名搜尋'}</div>` +
      (s.field === 'from' ? PRESETS.map((p, i) => placeRow(p, -i - 1)).join('') : `<div class="note">學校資料來自「臺北市各級學校分布圖」，共 281 所已定位，並附上校園地理圍籬。</div>`);
  } else if (s.results.length) {
    html = `<div class="listtitle">搜尋結果</div>` + s.results.map((p, i) => placeRow(p, i)).join('');
  } else {
    html = `<div class="note" style="text-align:center;border-style:dashed">找不到符合的學校，試試「中山」「國小」等關鍵字</div>`;
  }
  if (same) html += `<div class="err" style="margin-top:10px">起點和終點不能相同</div>`;
  el.innerHTML = html;
  renderSearchFocus();
}
function placeRow(p, i) {
  return `<button class="place" data-act="pick" data-arg="${i}"><span class="g">${esc(p.glyph)}</span>
    <span style="flex:1;min-width:0;display:flex;flex-direction:column"><span class="nm">${esc(p.name)}</span><span class="ad ellip">${esc(p.addr)}</span></span></button>`;
}

function settingsHtml() {
  const opt = (on, act, arg, title, desc) => `<button class="opt ${on ? 'sel' : ''}" data-act="${act}" data-arg="${arg}"><span class="tx"><b>${title}</b><span>${desc}</span></span><span class="rdo ${on ? 'on' : ''}"></span></button>`;
  const row = (title, desc, key) => `<div class="opt"><span class="tx"><b>${title}</b><span>${desc}</span></span>${toggleHtml(S[key], 'toggle', key)}</div>`;
  return `<div class="page" style="gap:20px">
    <div class="pagehead"><button class="back" data-act="close">${svg(ICON.back, 20)}</button><div class="t2" style="font-size:26px">個人設定</div></div>
    <div style="display:flex;flex-direction:column;gap:8px"><div class="section-k">出發時分享行程</div><div class="box">
      ${opt(S.autoShare, 'setShare', 'auto', '每次自動分享', '按下開始導航就傳送路線與預計到校時間')}
      ${opt(!S.autoShare, 'setShare', 'ask', '每次都先詢問我', '出發前跳出確認視窗')}
    </div></div>
    <div style="display:flex;flex-direction:column;gap:8px"><div class="section-k">分享對象與到校通知</div><div class="box">
      ${S.contacts.map(c => `<div class="contact"><span class="ini">${esc(c.name.slice(0, 1))}</span>
        <span style="flex:1;min-width:0;display:flex;flex-direction:column"><b class="ellip" style="font-size:15px">${esc(c.name)}</b><span class="sub" style="font-size:12px">${esc(c.phone)}</span></span>
        <button data-act="editContact" data-arg="${c.id}" style="width:34px;height:34px;display:flex;align-items:center;justify-content:center;color:var(--color-neutral-700)">${svg(ICON.edit)}</button>
        ${toggleHtml(c.on, 'contact', c.id)}</div>`).join('')}
      <button class="opt" data-act="editContact" data-arg="new" style="color:${STEEL};font-weight:700;font-size:14px"><span class="ini" style="background:none;border:1px dashed var(--color-accent-500);font-weight:400;font-size:18px">+</span>新增分享對象</button>
      <div style="border-top:1px solid var(--color-divider)">${row('到校自動通知', `進入校園地理圍籬 ${FENCE_BUFFER_M} 公尺內時自動通知家長`, 'arriveNotify')}</div>
    </div></div>
    <div style="display:flex;flex-direction:column;gap:8px"><div class="section-k">導航</div><div class="box">
      ${row('語音提示', '轉彎方向、事故熱點與前方路況，不用一直看手機', 'voice')}
      ${row('安心據點提醒', '經過超商、派出所前主動提醒', 'remind')}
    </div></div>
    <div class="sub" style="font-size:12px;line-height:1.6">一鍵通報：長按 SOS 3 秒並再次確認才會送出；每 3 分鐘最多通報一次。</div>
  </div>`;
}
function editHtml() {
  const e = S.edit;
  return `<div class="scrim" style="z-index:860" data-act="closeEdit"></div><div class="bottom" style="z-index:870">
    <div class="t2">${e.id ? '編輯分享對象' : '新增分享對象'}</div>
    <div><div class="sub" style="font-size:12px;margin-bottom:4px">稱呼</div><input class="input" data-input="editName" value="${esc(e.name)}" placeholder="例如：媽媽、阿嬤、安親班老師"></div>
    <div><div class="sub" style="font-size:12px;margin-bottom:4px">手機號碼</div><input class="input" data-input="editPhone" value="${esc(e.phone)}" placeholder="09xx-xxx-xxx" inputmode="tel"></div>
    ${e.err ? `<div style="font-size:13px;color:oklch(0.48 0.18 27)">${esc(e.err)}</div>` : ''}
    <button class="fill" data-act="saveEdit">儲存</button>
    <div style="display:flex;gap:8px"><button class="ghost" style="flex:1;height:44px" data-act="closeEdit">取消</button>
      ${e.id ? `<button class="ghost" style="flex:1;height:44px;border-color:var(--red);${e.del ? 'background:oklch(0.52 0.19 27);color:#fff' : 'color:oklch(0.48 0.18 27)'}" data-act="delEdit">${e.del ? '確定刪除？' : '刪除'}</button>` : ''}</div>
  </div>`;
}

/* ---------- 家長端 ---------- */
let pmap = null, pLayers = null;
const EV = { sos: { edge: RED, bg: RED, g: '!' }, arrive: { edge: STEEL, bg: '#1d2d3d', g: '校' }, share: { edge: '#749dc4', bg: '#597ea3', g: '安' } };
function parentStatus() {
  const n = S.nav, r = n ? n.route : S.routes && S.routes[S.mode];
  if (S.pStatus === 'sos') return { k: '緊急通報', t: '小安發出緊急通報', b: `類型：${S.sos.sent || '未說明'} · 位置已附上${S.sos.place ? ' · ' + S.sos.place : ''}`, sos: true };
  if (S.pStatus === 'arrived') return { k: '已到校', t: '已安全到校', b: `進入${S.to.name}校園 ${FENCE_BUFFER_M} 公尺範圍（地理圍籬偵測）`, pct: 100 };
  if (S.pStatus === 'enroute' && r) {
    const pct = n ? Math.round(n.pos / n.total * 100) : 0;
    return { k: '通學中', t: n ? `剩約 ${remainMin()} 分鐘到校` : '已出發', b: `${r.label || '前往據點'}路線 · 預計 ${eta(r)} 到校`, pct };
  }
  return { k: '今日狀態', t: '尚未出發', b: '小安出發時會通知你，不需要一直查詢。' };
}
function renderParent() {
  const el = $('parent');
  const segHtml = ['lock', 'app'].map(v => `<button class="${S.pView === v ? 'on' : ''}" data-act="pView" data-arg="${v}">${v === 'lock' ? '鎖定畫面' : 'App 內追蹤'}</button>`).join('');
  $('parentSeg').innerHTML = segHtml;
  const now = simNow();
  const notif = e => { const st = EV[e.kind]; return `<div class="notif" data-act="pView" data-arg="app" style="border-left-color:${st.edge}">
      <div class="ic" style="background:${st.bg}">${st.g}</div>
      <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:1px"><div class="meta"><span>SafeWalk</span><span>${e.time}</span></div><div class="tt">${esc(e.title)}</div><div class="bd">${esc(e.body)}</div></div></div>`; };
  const bar = `<div class="statusbar" style="color:${S.pView === 'lock' ? '#fff' : 'inherit'}"><span class="clock">${hhmm(now)}</span><div class="notch"></div><span>5G 72%</span></div>`;
  if (S.pView === 'lock') {
    const wk = '日一二三四五六'[now.getDay()];
    el.innerHTML = bar + `<div class="lock"><div class="date">${now.getMonth() + 1}月${now.getDate()}日 星期${wk}</div><div class="time clock">${hhmm(now)}</div>
      ${S.events.length ? S.events.map(notif).join('') : '<div style="text-align:center;font-size:13px;opacity:.6;margin-top:40px">目前沒有新通知<br>在左邊按「開始導航」試試看</div>'}</div>`;
    pmap = null;
    return;
  }
  const st = parentStatus();
  if (!pmap || !$('pmap')) {
    el.innerHTML = bar + `<div class="papp">
      <div style="display:flex;align-items:center;justify-content:space-between"><div><div class="kicker">家長模式</div><div class="t2" style="font-size:26px">小安的通學</div></div>
        <div class="back" style="font-weight:700;color:${STEEL}">安</div></div>
      <div id="pstatus"></div>
      <div id="pmap"><div class="pnote" id="pnote"></div></div>
      <div style="display:flex;flex-direction:column;gap:6px"><div class="section-k">通知紀錄</div><div id="plog"></div></div>
    </div><div id="pbanner"></div>`;
    pmap = L.map('pmap', { zoomControl: false, attributionControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false, boxZoom: false, keyboard: false, touchZoom: false })
      .setView([25.056, 121.53], 15);
    L.tileLayer(TILES, { maxZoom: 19 }).addTo(pmap);
    pLayers = L.layerGroup().addTo(pmap);
    pmap._fitted = null;
  } else {
    $('parent').querySelector('.statusbar .clock').textContent = hhmm(now);
  }
  $('pstatus').outerHTML = `<div id="pstatus" class="status blueprint ${st.sos ? 'sos' : ''}">${corners}
    <div style="font-size:11px;letter-spacing:.1em;font-weight:700;color:${st.sos ? RED : STEEL}">${st.k}</div>
    <div class="t2" style="font-size:28px;color:${st.sos ? 'oklch(0.45 0.18 27)' : 'inherit'}">${st.t}</div>
    <div style="font-size:13px;color:var(--color-neutral-800)">${esc(st.b)}</div>
    ${st.pct !== undefined ? `<div style="display:flex;flex-direction:column;gap:4px;margin-top:4px"><div class="bar"><i style="width:${st.pct}%"></i></div>
      <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--color-neutral-700)"><span>${esc(S.from.name)}</span><span>${st.pct}%</span><span>${esc(S.to.name)}</span></div></div>` : ''}
    ${st.sos ? `<div class="calls" style="margin-top:4px"><a href="tel:0900000000" style="background:oklch(0.52 0.19 27);height:46px"><span style="font-size:14px;font-weight:700">打給小安</span></a><a href="tel:110" style="background:#1d2d3d;height:46px"><span style="font-size:14px;font-weight:700">撥打 110</span></a></div>` : ''}
  </div>`;
  $('plog').innerHTML = S.events.length
    ? S.events.map(e => `<div class="log"><div class="tm">${e.time}</div><i style="background:${EV[e.kind].edge}"></i><div><div style="font-size:14px;font-weight:700">${esc(e.title)}</div><div class="sub" style="font-size:12px">${esc(e.body)}</div></div></div>`).join('')
    : '<div class="note" style="text-align:center;border-style:dashed">今天還沒有通知</div>';
  $('pbanner').innerHTML = S.banner ? (() => { const st2 = EV[S.banner.kind]; return `<div class="banner" style="border-left-color:${st2.edge}"><div class="ic" style="width:44px;height:44px;background:${st2.bg};color:#fff;display:flex;align-items:center;justify-content:center;font-weight:900;font-size:20px;flex:none">${st2.g}</div>
    <div><div style="font-size:11px;color:var(--color-neutral-700)">SafeWalk · 現在</div><div style="font-size:14px;font-weight:700">${esc(S.banner.title)}</div><div style="font-size:12px">${esc(S.banner.body)}</div></div></div>`; })() : '';
  // 家長地圖：只有分享後才看得到路線與位置
  const show = S.pStatus !== 'idle' && (S.nav || S.routes);
  const r = S.nav ? S.nav.route : S.routes && S.routes[S.mode];
  $('pnote').textContent = !show ? '出發後顯示即時位置' : S.pStatus === 'arrived' ? '已抵達 · 停止追蹤' : S.pStatus === 'sos' ? '緊急通報位置' : '即時位置';
  pLayers.clearLayers();
  if (show && r) {
    const ll = lineOf(r).map(p => [p[1], p[0]]);
    L.polyline(ll, { color: (STYLE[S.nav ? S.nav.key : S.mode] || STYLE.friendly).stroke, weight: 6 }).addTo(pLayers);
    const me = mePos();
    L.circleMarker([me[1], me[0]], { radius: 8, color: '#fff', weight: 3, fillColor: S.pStatus === 'sos' ? '#c0392b' : STEEL, fillOpacity: 1 }).addTo(pLayers);
    const key = r.edge_ids ? r.edge_ids.length + ':' + r.length_m : 'x';
    if (pmap._fitted !== key) { pmap.fitBounds(L.latLngBounds(ll), { padding: [20, 20] }); pmap._fitted = key; }
  }
}

function renderControls() {
  $('jumps').innerHTML = JUMPS.map((j, i) => `<button data-act="jump" data-arg="${i}">${j.label}</button>`).join('');
  $('departSeg').innerHTML = DEPARTS.map(d => `<button class="${S.depart === d.key ? 'on' : ''}" data-act="depart" data-arg="${d.key}">${d.label}</button>`).join('');
  $('speedSeg').innerHTML = Object.keys(SPEEDS).map(k => `<button class="${S.speed === k ? 'on' : ''}" data-act="speed" data-arg="${k}">${k}</button>`).join('');
}

setInterval(() => { if (Date.now() < S.sos.until + 1500) { renderSos(); if (S.overlay === 'sos') renderOverlay(); } }, 1000);
window.A = A;

/* ---------- 啟動：預設從「家」到中山國小 ---------- */
(async function init() {
  renderControls(); render();
  try {
    const s = (await api('/schools', { q: '中山國小' }))[0];
    S.to = { name: s.name, addr: s.address, glyph: '校', lon: s.lon, lat: s.lat, fence: s.geofence };
  } catch (e) { S.error = '無法連線到後端 API：' + e.message; render(); return; }
  loadRoutes();
})();
