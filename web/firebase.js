/* Firebase 連線（登入頁與主程式共用）。
   設定值是公開的專案識別碼，真正保護資料的是 Firestore 存取規則（firestore.rules）。 */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import { doc, getDoc, getFirestore, serverTimestamp, setDoc } from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js';

const firebaseConfig = {
  apiKey: 'AIzaSyDqGwror4urokAimnHrGQCIsyq0fisG23k',
  authDomain: 'safewalk-df48e.firebaseapp.com',
  projectId: 'safewalk-df48e',
  storageBucket: 'safewalk-df48e.firebasestorage.app',
  messagingSenderId: '865676838844',
  appId: '1:865676838844:web:c8279114b1d4538aba8db9',
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
auth.languageCode = 'zh-TW';  // 簡訊與 Google 登入畫面用中文
export const db = getFirestore(app);

// 「手機號碼＋密碼」：Firebase 的密碼登入只接受 Email，所以手機帳號另外綁一個只用來登入的內部 Email
// （手機號碼已先用簡訊驗證過，這個 Email 不會收發信）
export const phoneLoginEmail = digits => `${digits}@phone.${firebaseConfig.authDomain}`;
// 0912345678 → +886912345678
export const toE164 = digits => '+886' + digits.replace(/^0/, '');

// 「先不登入，直接使用」：記在這支手機，之後打開 App 就不再先跳到登入畫面
const GUEST_KEY = 'safewalk.guest';
export const isGuest = () => { try { return localStorage.getItem(GUEST_KEY) === '1'; } catch (e) { return false; } };
export const setGuest = on => { try { on ? localStorage.setItem(GUEST_KEY, '1') : localStorage.removeItem(GUEST_KEY); } catch (e) { /* 無法儲存時每次都會先看到登入畫面 */ } };

// 使用者資料：users/{uid}，只有本人能讀寫
export const userRef = uid => doc(db, 'users', uid);
export async function loadUser(uid) {
  const snap = await getDoc(userRef(uid));
  return snap.exists() ? snap.data() : null;
}
export function saveUser(uid, data) {
  return setDoc(userRef(uid), { ...data, updatedAt: serverTimestamp() }, { merge: true });
}

// 帳號顯示名稱：稱呼 → Email → 手機
export function accountLabel(user) {
  if (!user) return '';
  if (user.email && !user.email.includes('@phone.')) return user.email;
  if (user.phoneNumber) return user.phoneNumber.replace(/^\+886/, '0').replace(/^(\d{4})(\d{3})(\d{3})$/, '$1-$2-$3');
  return user.email || '';
}
