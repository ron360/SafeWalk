/* Service Worker：把網頁本身存在手機，導航途中斷線（地下道、訊號差）重新整理也打得開。
   - 本站網頁檔案：有網路時一律拿最新的（並更新手機裡的備份），連不上或 4 秒沒回應才用備份
   - 固定版本的外部程式庫（Leaflet、Firebase、字型）：先用手機裡的，沒有才下載
   - 路線 API、地圖圖磚、Firebase 資料：不經過這裡（離線路網由 offline.js 存在 IndexedDB） */
const CACHE = 'safewalk-v1';
const SHELL = ['./', 'index.html', 'auth.html', 'app.js', 'offline.js', 'account.js', 'auth.js', 'firebase.js',
  'app.css', 'styles.css'];
const LIBS = [
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
  'https://cdn.jsdelivr.net/npm/leaflet-rotate@0.2.8/dist/leaflet-rotate.js',
  'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js',
  'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js',
  'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js',
];
const LIB_HOSTS = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'www.gstatic.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const NETWORK_TIMEOUT_MS = 4000;

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    // 單一檔案失敗不影響其他檔案（之後瀏覽時會再補存）
    await Promise.allSettled([...SHELL, ...LIBS].map(u => c.add(new Request(u, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const scope = new URL(self.registration.scope);
  if (url.origin === location.origin && url.pathname.startsWith(scope.pathname)) e.respondWith(networkFirst(req));
  else if (LIB_HOSTS.includes(url.hostname) && !url.pathname.startsWith('/recaptcha')) e.respondWith(cacheFirst(req));
});

async function networkFirst(req) {
  const c = await caches.open(CACHE);
  try {
    const res = await Promise.race([
      fetch(req),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), NETWORK_TIMEOUT_MS)),
    ]);
    if (res.ok) c.put(req, res.clone());
    return res;
  } catch (err) {
    // 網址帶參數（例如 ?sim）也用同一頁的備份
    const hit = await c.match(req, { ignoreSearch: req.mode === 'navigate' });
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req) {
  const c = await caches.open(CACHE);
  const hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') c.put(req, res.clone());
  return res;
}
