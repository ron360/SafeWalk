/* 主程式的帳號功能：
   1. 常用地點同步到 Firestore（users/{uid}），換手機也不會不見
   2. 緊急聯絡人：用對方的手機或 Email 送出邀請，對方確認後雙方互相加入（contactRequests）
   3. 行程即時分享：導航時把位置與狀態寫進 trips/{id}，被分享的緊急聯絡人即時看到（trips）
   app.js 透過 window.SafeWalk 提供偏好設定與重新繪製；這裡負責登入狀態與雲端讀寫。 */
import { onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import {
  collection, deleteDoc, doc, getDoc, getDocs, onSnapshot, query, serverTimestamp, setDoc, updateDoc, where,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';
import { accountLabel, auth, db, isGuest, loadUser, saveUser, setGuest } from './firebase.js';

const SW = window.SafeWalk;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isPhoneLoginEmail = e => !!e && e.includes('@phone.');
// +886958628730 → 0958-628-730
const localPhone = e164 => e164 ? e164.replace(/^\+886/, '0').replace(/^(\d{4})(\d{3})(\d{3})$/, '$1-$2-$3') : '';

/* ---------- 常用地點同步 ---------- */
// Firestore 不支援陣列裡再放陣列，校園範圍（GeoJSON 多邊形）先轉成字串
const encodePlaces = places => places.map(p => ({ ...p, fence: p.fence ? JSON.stringify(p.fence) : null }));
const decodePlaces = places => (places || []).map(p => ({ ...p, fence: typeof p.fence === 'string' ? JSON.parse(p.fence) : p.fence || null }));

// 合併：雲端為主，手機上有、雲端沒有的（例如登入前新增的）也保留
function merge(cloud, local) {
  const ids = new Set(cloud.map(x => x.id));
  return [...cloud, ...local.filter(x => !ids.has(x.id))];
}

let uid = null, myName = '', saveTimer = null;
function pushToCloud() {
  if (!uid) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveUser(uid, { places: encodePlaces(SW.prefs.places) })
      .then(() => { if (SW.account && SW.account.error) { SW.account = { ...SW.account, error: null }; SW.refresh(); } })
      .catch(e => { console.warn('雲端同步失敗', e); SW.account = { ...SW.account, error: e.code || 'unknown' }; SW.refresh(); });
  }, 800);
}
SW.onSave = pushToCloud;

/* ---------- 用手機或 Email 找帳號：accounts/{key} ---------- */
// 0912-345-678 → p_+886912345678；Email → e_小寫
function accountKey(input) {
  const s = String(input || '').trim();
  const digits = s.replace(/[\s-]/g, '');
  if (/^09\d{8}$/.test(digits)) return { key: 'p_+886' + digits.slice(1), display: digits.replace(/^(\d{4})(\d{3})(\d{3})$/, '$1-$2-$3') };
  if (EMAIL.test(s)) return { key: 'e_' + s.toLowerCase(), display: s.toLowerCase() };
  return null;
}
// 登入後登記自己的手機與 Email，別人才找得到（只能登記自己驗證過的，見 firestore.rules）
async function registerLookup(user) {
  const writes = [];
  if (user.phoneNumber) writes.push(setDoc(doc(db, 'accounts', 'p_' + user.phoneNumber), { uid: user.uid, name: myName }));
  if (user.email && !isPhoneLoginEmail(user.email)) writes.push(setDoc(doc(db, 'accounts', 'e_' + user.email.toLowerCase()), { uid: user.uid, name: myName }));
  const results = await Promise.allSettled(writes);
  results.filter(r => r.status === 'rejected').forEach(r => console.warn('無法登記帳號查詢資料', r.reason));
}

/* ---------- 緊急聯絡人邀請：contactRequests/{from}_{to} ---------- */
const requests = new Map();   // id → 邀請資料（我送出的與我收到的）
const seen = new Set();       // 已通知過的邀請，避免重複跳通知
let unsubs = [];
SW.contacts = { ready: false, incoming: [], outgoing: [], accepted: [] };

function rebuildContacts(initial) {
  const incoming = [], outgoing = [], accepted = [];
  for (const [id, d] of requests) {
    const mine = d.from === uid;
    const other = mine ? { uid: d.to, name: d.toName, account: d.toAccount, phone: d.toPhone || '' }
      : { uid: d.from, name: d.fromName, account: d.fromAccount, phone: d.fromPhone || '' };
    const item = { id, ...other, status: d.status, mine };
    if (d.status === 'accepted') accepted.push(item);
    else if (d.status === 'pending') (mine ? outgoing : incoming).push(item);
    else if (d.status === 'declined' && mine) outgoing.push(item);

    // 通知：收到新邀請、我的邀請被確認
    const tag = id + ':' + d.status;
    if (!seen.has(tag)) {
      seen.add(tag);
      // 待確認的邀請：每次開 App 都提醒一次；「已確認」只在使用中發生時才通知
      if (d.status === 'pending' && !mine) SW.toast(`${other.name || '有人'} 想把你加為緊急聯絡人，請到設定確認`);
      if (!initial && d.status === 'accepted' && mine) SW.toast(`${other.name || '對方'} 已確認，成為你的緊急聯絡人`);
    }
  }
  SW.contacts = { ready: true, incoming, outgoing, accepted };
  // 手機上保留一份已確認的聯絡人：沒網路、沒登入時求救簡訊也找得到
  SW.prefs.contacts = accepted.map(c => ({ id: c.id, name: c.name, phone: c.phone, account: c.account }));
  SW.save(false);
  SW.refresh();
}

function listen() {
  const col = collection(db, 'contactRequests');
  for (const field of ['from', 'to']) {
    let first = true;
    unsubs.push(onSnapshot(query(col, where(field, '==', uid)), snap => {
      snap.docChanges().forEach(ch => {
        if (ch.type === 'removed') requests.delete(ch.doc.id);
        else requests.set(ch.doc.id, ch.doc.data());
      });
      rebuildContacts(first);   // 第一次載入的既有資料不算「剛發生」
      first = false;
    }, e => {
      console.warn('讀取緊急聯絡人失敗', e);
      SW.account = { ...SW.account, error: e.code || 'unknown' };
      SW.refresh();
    }));
  }
}
function stopListening() {
  unsubs.forEach(u => u()); unsubs = [];
  requests.clear(); seen.clear(); trips.clear(); tripState.clear();
  SW.contacts = { ready: false, incoming: [], outgoing: [], accepted: [] };
  SW.trips = []; tripId = null;
}

const FS_ERRORS = { 'permission-denied': '雲端拒絕存取（Firestore 規則尚未發布？）', unavailable: '網路連線中斷' };
const fsError = e => FS_ERRORS[e.code] || `發生錯誤（${e.code || e.message}）`;

// 送出邀請；回傳 { ok, msg }
SW.sendInvite = async input => {
  if (!uid) return { ok: false, msg: '請先登入' };
  const k = accountKey(input);
  if (!k) return { ok: false, msg: '請輸入 10 碼手機號碼或 Email' };
  try {
    const found = await getDoc(doc(db, 'accounts', k.key));
    if (!found.exists()) return { ok: false, notFound: true, msg: '找不到這個帳號。對方要先註冊 SafeWalk，並用這個手機或 Email 登入過一次' };
    const to = found.data().uid, toName = found.data().name || k.display;
    const C = SW.contacts;
    if (to === uid) return { ok: false, msg: '不能把自己加為緊急聯絡人' };
    if (C.accepted.some(c => c.uid === to)) return { ok: false, msg: `${toName} 已經是你的緊急聯絡人` };
    if (C.incoming.some(c => c.uid === to)) return { ok: false, msg: `${toName} 已經邀請你了，請直接在清單中按「確認」` };
    const prev = C.outgoing.find(c => c.uid === to);
    if (prev && prev.status === 'pending') return { ok: false, msg: `已經邀請過 ${toName}，正在等對方確認` };
    const ref = doc(db, 'contactRequests', `${uid}_${to}`);
    if (prev) await deleteDoc(ref);   // 之前被拒絕：刪掉舊邀請再送一次
    const me = auth.currentUser;
    await setDoc(ref, {
      from: uid, to, status: 'pending',
      fromName: myName || me.displayName || '', fromAccount: accountLabel(me), fromPhone: localPhone(me.phoneNumber),
      toName, toAccount: k.display, createdAt: serverTimestamp(),
    });
    return { ok: true, msg: `已送出邀請給 ${toName}，等對方確認` };
  } catch (e) {
    console.warn('送出邀請失敗', e);
    return { ok: false, msg: fsError(e) };
  }
};

// 被邀請方：確認或拒絕
SW.respondInvite = async (id, accept) => {
  try {
    const me = auth.currentUser;
    await updateDoc(doc(db, 'contactRequests', id), {
      status: accept ? 'accepted' : 'declined', toName: myName || me.displayName || '', toPhone: localPhone(me.phoneNumber),
      respondedAt: serverTimestamp(),
    });
    SW.toast(accept ? '已確認，你們已互相成為緊急聯絡人' : '已拒絕邀請');
  } catch (e) { console.warn(e); SW.toast(fsError(e)); }
};

// 取消邀請或解除聯絡人（雙方都會移除）
SW.removeContact = async id => {
  try { await deleteDoc(doc(db, 'contactRequests', id)); }
  catch (e) { console.warn(e); SW.toast(fsError(e)); }
};

/* ---------- 行程即時分享：trips/{id} ---------- */
// Firestore 不支援陣列裡再放陣列：路線存成平的數字陣列 [lon, lat, lon, lat, …]
const flatRoute = pts => pts.flatMap(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]);
const unflatRoute = arr => { const out = []; for (let i = 0; i + 1 < (arr || []).length; i += 2) out.push([arr[i], arr[i + 1]]); return out; };
const TRIP_SHOW_MS = 6 * 3600e3;   // 家人那邊顯示 6 小時內的行程
let tripId = null;

// 開始導航時建立行程；viewers 是這次要分享的緊急聯絡人 uid
SW.startTrip = async (info, viewers) => {
  if (!uid || !viewers.length) return null;
  try {
    // 清掉自己以前的行程，只留這一筆
    const old = await getDocs(query(collection(db, 'trips'), where('owner', '==', uid)));
    await Promise.allSettled(old.docs.map(d => deleteDoc(d.ref)));
    const ref = doc(collection(db, 'trips'));
    await setDoc(ref, {
      owner: uid, ownerName: myName || auth.currentUser.displayName || '', viewers, status: 'active',
      from: info.from, dest: info.dest, mode: info.mode, route: flatRoute(info.route),
      pos: info.pos, remainMin: info.remainMin, eta: info.eta,
      startedAt: serverTimestamp(), updatedAt: serverTimestamp(), arrivedAt: null,
    });
    tripId = ref.id;
    return tripId;
  } catch (e) { console.warn('建立行程分享失敗', e); SW.toast('無法分享行程：' + fsError(e)); return null; }
};
// 重新整理後繼續導航：接回原本那一筆行程，不另外建立
SW.currentTrip = () => tripId;
SW.resumeTrip = id => { tripId = id; };
// 更新位置或狀態（app.js 會節流，大約每 10 秒或走 30 公尺一次）
SW.updateTrip = patch => {
  if (!tripId) return;
  const data = { ...patch, updatedAt: serverTimestamp() };
  if (patch.route) data.route = flatRoute(patch.route);
  if (patch.status === 'arrived') data.arrivedAt = serverTimestamp();
  updateDoc(doc(db, 'trips', tripId), data).catch(e => console.warn('更新行程失敗', e));
  if (patch.status && patch.status !== 'active') tripId = null;   // 抵達或結束後不再更新
};

// 家人那邊：監看分享給我的行程
let trips = new Map();
SW.trips = [];
function rebuildTrips(initial) {
  const now = Date.now(), list = [];
  for (const [id, d] of trips) {
    const updated = d.updatedAt && d.updatedAt.toMillis ? d.updatedAt.toMillis() : now;
    if (now - updated > TRIP_SHOW_MS) continue;
    list.push({ id, ...d, route: unflatRoute(d.route), updatedMs: updated });
  }
  list.sort((a, b) => (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) || b.updatedMs - a.updatedMs);
  SW.trips = list;
  if (SW.onTrips) SW.onTrips(initial);
  SW.refresh();
}
const tripState = new Map();   // id → 上次看到的狀態，用來判斷要不要通知
function notifyTrip(id, d, initial) {
  const prev = tripState.get(id), name = d.ownerName || '家人', dest = d.dest ? d.dest.name : '目的地';
  const now = d.status;
  tripState.set(id, now);
  if (prev === now || initial) return;   // 剛打開 App 時不重複通知既有的行程
  if (now === 'active') SW.toast(`${name} 出發了，前往${dest}`);
  else if (now === 'arrived') SW.toast(`${name} 已平安抵達${dest}`);
  else if (now === 'ended') SW.toast(`${name} 結束了這次行程`);
}
function listenTrips() {
  let first = true;
  unsubs.push(onSnapshot(query(collection(db, 'trips'), where('viewers', 'array-contains', uid)), snap => {
    snap.docChanges().forEach(ch => {
      if (ch.type === 'removed') { trips.delete(ch.doc.id); tripState.delete(ch.doc.id); return; }
      const d = ch.doc.data();
      trips.set(ch.doc.id, d);
      notifyTrip(ch.doc.id, d, first);
    });
    rebuildTrips(first);
    first = false;
  }, e => console.warn('讀取家人行程失敗', e)));
}

/* ---------- 登入狀態 ---------- */
// 登出後回到登入畫面
SW.logout = async () => {
  setGuest(false);
  await signOut(auth);
  location.replace('auth.html');
};

// 預設從登入畫面開始：沒登入、也沒選過「先不登入」就先去登入畫面
onAuthStateChanged(auth, async user => {
  stopListening();
  uid = user ? user.uid : null;
  if (!user) {
    if (!isGuest()) return location.replace('auth.html');
    document.documentElement.classList.remove('auth-pending');
    SW.account = null; return SW.refresh();
  }
  document.documentElement.classList.remove('auth-pending');
  setGuest(false);
  myName = user.displayName || '';
  SW.account = { name: myName, label: accountLabel(user), syncing: true };
  SW.refresh();
  try {
    const data = (await loadUser(user.uid)) || {};
    myName = data.name || myName;
    const P = SW.prefs;
    P.places = merge(decodePlaces(data.places), P.places);
    SW.account = { name: myName, label: accountLabel(user), syncing: false };
    SW.save(false);   // 只存手機，不觸發再上傳
    pushToCloud();    // 把合併結果寫回雲端
  } catch (e) {
    console.warn('讀取帳號資料失敗', e);
    SW.account = { ...SW.account, syncing: false, error: e.code || 'unknown' };
  }
  registerLookup(user);
  listen();
  listenTrips();
  SW.refresh();
});
