/* 主程式的帳號同步：登入後把常用地點、緊急聯絡人存到 Firestore（users/{uid}），換手機也不會不見。
   app.js 透過 window.SafeWalk 提供偏好設定與重新繪製；這裡負責登入狀態與雲端讀寫。 */
import { onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import { accountLabel, auth, loadUser, saveUser } from './firebase.js';

const SW = window.SafeWalk;

// Firestore 不支援陣列裡再放陣列，校園範圍（GeoJSON 多邊形）先轉成字串
const encodePlaces = places => places.map(p => ({ ...p, fence: p.fence ? JSON.stringify(p.fence) : null }));
const decodePlaces = places => (places || []).map(p => ({ ...p, fence: typeof p.fence === 'string' ? JSON.parse(p.fence) : p.fence || null }));

// 合併：雲端為主，手機上有、雲端沒有的（例如登入前新增的）也保留
function merge(cloud, local) {
  const ids = new Set(cloud.map(x => x.id));
  return [...cloud, ...local.filter(x => !ids.has(x.id))];
}

let uid = null, saveTimer = null;
function pushToCloud() {
  if (!uid) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveUser(uid, { places: encodePlaces(SW.prefs.places), contacts: SW.prefs.contacts })
      .catch(e => { console.warn('雲端同步失敗', e); SW.toast('無法同步到帳號，資料暫存在這支手機'); });
  }, 800);
}
SW.onSave = pushToCloud;

SW.logout = async () => {
  await signOut(auth);
  SW.toast('已登出；常用地點與聯絡人仍保留在這支手機');
};

onAuthStateChanged(auth, async user => {
  uid = user ? user.uid : null;
  if (!user) { SW.account = null; return SW.refresh(); }
  SW.account = { name: user.displayName || '', label: accountLabel(user), syncing: true };
  SW.refresh();
  try {
    const doc = (await loadUser(user.uid)) || {};
    const P = SW.prefs;
    P.places = merge(decodePlaces(doc.places), P.places);
    P.contacts = merge(doc.contacts || [], P.contacts);
    SW.account = { name: doc.name || user.displayName || '', label: accountLabel(user), syncing: false };
    SW.save(false);   // 只存手機，不觸發再上傳
    pushToCloud();    // 把合併結果寫回雲端
  } catch (e) {
    console.warn('讀取帳號資料失敗', e);
    SW.account = { ...SW.account, syncing: false, error: true };
  }
  SW.refresh();
});
