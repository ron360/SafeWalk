/* 登入／註冊（Firebase Authentication）。
   三種登入方式：(Email 或手機) + 密碼、手機簡訊驗證碼、Google。
   以手機號碼註冊或重設密碼時，先用簡訊驗證碼確認號碼是本人的；
   手機帳號的密碼登入是綁一個內部 Email（見 firebase.js 的 phoneLoginEmail）。 */
import {
  EmailAuthProvider, GoogleAuthProvider, RecaptchaVerifier, createUserWithEmailAndPassword, getAdditionalUserInfo,
  linkWithCredential, onAuthStateChanged, sendEmailVerification, sendPasswordResetEmail, signInWithEmailAndPassword,
  signInWithPhoneNumber, signInWithPopup, signOut, updatePassword, updateProfile,
} from 'https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js';
import { accountLabel, auth, loadUser, phoneLoginEmail, saveUser, setGuest, toE164 } from './firebase.js';

const V = {
  view: 'login',          // login | register | smsReg | forgot | sms | code | newpw | done | account
  code: null,             // 簡訊驗證中：{ phone, purpose: login | register | reset }
  cd: 0,                  // 重新傳送驗證碼的倒數秒數
  busy: false,
  showPw: false,
  values: {},
  errors: {},
  doneText: '',
};

const $root = document.getElementById('root');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^09\d{8}$/;
const LOGO = '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s7-5.5 7-12a7 7 0 0 0-14 0c0 6.5 7 12 7 12Z"/><path d="m9 10 2 2 4-4"/></svg>';
const GOOGLE = '<svg width="18" height="18" viewBox="0 0 48 48"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
const CHECK = '<svg width="30" height="30" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const PHONE_IC = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/></svg>';
const RESEND_SEC = 60;

// 帳號欄位接受 Email 或手機號碼（手機可輸入 0912-345-678 或 0912 345 678）
const phoneDigits = s => String(s || '').replace(/[\s-]/g, '');
const accountKind = s => EMAIL.test(String(s || '').trim()) ? 'email' : PHONE.test(phoneDigits(s)) ? 'phone' : null;
const showPhone = d => d.replace(/^(\d{4})(\d{3})(\d{3})$/, '$1-$2-$3');

// Firebase 錯誤碼 → 給使用者看的說明
const ERRORS = {
  'auth/invalid-credential': '帳號或密碼不正確',
  'auth/wrong-password': '帳號或密碼不正確',
  'auth/user-not-found': '找不到這個帳號',
  'auth/email-already-in-use': '這個 Email 已經註冊過，請直接登入',
  'auth/credential-already-in-use': '這個手機號碼已經註冊過，請直接登入',
  'auth/provider-already-linked': '這個手機號碼已經設定過密碼，請直接登入',
  'auth/invalid-verification-code': '驗證碼不正確，請再確認一次',
  'auth/code-expired': '驗證碼已過期，請重新傳送',
  'auth/too-many-requests': '嘗試太多次了，請稍後再試',
  'auth/invalid-phone-number': '手機號碼格式不正確',
  'auth/quota-exceeded': '今天的簡訊額度已用完，請改用其他方式登入',
  'auth/billing-not-enabled': '目前無法傳送簡訊驗證碼（Firebase 專案尚未開啟簡訊付費方案），請改用 Email 或 Google',
  'auth/invalid-app-credential': '安全驗證失敗，請重新整理頁面後再試',
  'auth/captcha-check-failed': '安全驗證失敗，請重新整理頁面後再試',
  'auth/popup-blocked': '瀏覽器擋住了登入視窗，請允許彈出式視窗後再試',
  'auth/unauthorized-domain': '這個網址還沒加入 Firebase 的授權網域',
  'auth/operation-not-allowed': 'Firebase 尚未開啟這種登入方式',
  'auth/network-request-failed': '網路連線失敗，請檢查網路後再試',
  'auth/requires-recent-login': '為了安全，請重新登入後再試一次',
};
const errText = e => ERRORS[e.code] || `發生錯誤，請稍後再試（${e.code || e.message}）`;
// 使用者自己關掉 Google 登入視窗：不算錯誤
const CANCELLED = ['auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/user-cancelled'];

function field(name, label, type, placeholder, hint) {
  const err = V.errors[name];
  const pw = type === 'password';
  const input = `<input class="input ${err ? 'err' : ''}" data-f="${name}" type="${pw && V.showPw ? 'text' : type}"
    value="${esc(V.values[name] || '')}" placeholder="${esc(placeholder)}" autocomplete="${pw ? (V.view === 'login' ? 'current-password' : 'new-password') : name === 'account' ? 'username' : 'off'}">`;
  return `<div class="field"><label>${label}</label>
    ${pw ? `<div class="pw">${input}<button type="button" data-a="togglePw">${V.showPw ? '隱藏' : '顯示'}</button></div>` : input}
    ${err ? `<div class="bad">${esc(err)}</div>` : hint ? `<div class="hint2">${hint}</div>` : ''}</div>`;
}
const btn = (act, text, cls = 'primary') => `<button class="${cls} ${V.busy ? 'dis' : ''}" style="flex:none" data-a="${act}">${V.busy ? '處理中…' : text}</button>`;
const formError = () => V.errors.form ? `<div class="err">${esc(V.errors.form)}</div>` : '';

function render() {
  const brand = `<div class="brand"><div class="logo">${LOGO}</div><h1>SafeWalk</h1><p>安全上學路，家長更放心</p></div>`;
  let body = '';

  if (V.view === 'login') {
    body = brand + formError() + `
      ${field('account', 'Email 或手機號碼', 'text', 'name@example.com 或 0912345678')}
      ${field('password', '密碼', 'password', '請輸入密碼')}
      <div style="display:flex;justify-content:flex-end;margin-top:-8px"><button class="linkbtn" data-a="go" data-v="forgot">忘記密碼？</button></div>
      ${btn('login', '登入')}
      <div class="or">或</div>
      <button class="google" data-a="go" data-v="sms">${PHONE_IC}使用手機簡訊驗證碼登入</button>
      <button class="google" data-a="google">${GOOGLE}使用 Google 帳號登入</button>
      <div class="center-text">還沒有帳號？<button class="linkbtn" data-a="go" data-v="register">建立帳號</button></div>
      <button class="ghost full" data-a="guest">先不登入，直接使用</button>`;
  } else if (V.view === 'register') {
    body = brand + `<div class="t2">建立帳號</div>` + formError() + `
      ${field('name', '稱呼', 'text', '例如：小安', '家人收到通知時會顯示這個名字')}
      ${field('account', 'Email 或手機號碼', 'text', 'name@example.com 或 0912345678', '用來登入；使用手機號碼時，會先傳簡訊驗證碼確認號碼')}
      ${field('password', '密碼', 'password', '至少 8 個字元', '至少 8 個字元，需包含英文與數字')}
      ${field('password2', '再次輸入密碼', 'password', '再輸入一次密碼')}
      <label class="agree"><input type="checkbox" data-f="agree" ${V.values.agree ? 'checked' : ''}>
        <span>我已閱讀並同意<button class="linkbtn" data-a="noop">服務條款</button>與<button class="linkbtn" data-a="noop">隱私權政策</button>（位置資料只用於路線與通知家人）</span></label>
      ${V.errors.agree ? `<div class="bad" style="margin-top:-10px">${esc(V.errors.agree)}</div>` : ''}
      ${btn('register', '建立帳號')}
      <div class="or">或</div>
      <button class="google" data-a="go" data-v="smsReg">${PHONE_IC}使用手機號碼註冊</button>
      <button class="google" data-a="google">${GOOGLE}使用 Google 帳號註冊</button>
      <div class="center-text">已經有帳號？<button class="linkbtn" data-a="go" data-v="login">登入</button></div>`;
  } else if (V.view === 'smsReg') {
    body = brand + `
      <div class="t2">使用手機號碼註冊</div>
      <div class="hint">不用設定密碼，之後用手機簡訊驗證碼登入。</div>` + formError() + `
      ${field('name', '稱呼', 'text', '例如：小安', '家人收到通知時會顯示這個名字')}
      ${field('phone', '手機號碼', 'tel', '0912345678', '會傳 6 位數簡訊驗證碼，確認號碼是你的')}
      <label class="agree"><input type="checkbox" data-f="agree" ${V.values.agree ? 'checked' : ''}>
        <span>我已閱讀並同意<button class="linkbtn" data-a="noop">服務條款</button>與<button class="linkbtn" data-a="noop">隱私權政策</button>（位置資料只用於路線與通知家人）</span></label>
      ${V.errors.agree ? `<div class="bad" style="margin-top:-10px">${esc(V.errors.agree)}</div>` : ''}
      ${btn('smsRegister', '傳送驗證碼')}
      <button class="ghost full" data-a="go" data-v="register">使用其他方式註冊</button>`;
  } else if (V.view === 'forgot') {
    body = brand + `
      <div class="t2">忘記密碼</div>
      <div class="hint">輸入註冊時的 Email 或手機號碼。Email 會收到重設密碼的連結，手機會收到簡訊驗證碼。</div>` + formError() + `
      ${field('account', 'Email 或手機號碼', 'text', 'name@example.com 或 0912345678')}
      ${btn('forgot', '送出')}
      <button class="ghost full" data-a="go" data-v="login">返回登入</button>`;
  } else if (V.view === 'sms') {
    body = brand + `
      <div class="t2">手機簡訊登入</div>
      <div class="hint">不用密碼，輸入手機號碼後會收到 6 位數驗證碼。</div>` + formError() + `
      ${field('phone', '手機號碼', 'tel', '0912345678')}
      ${btn('sendSms', '傳送驗證碼')}
      <button class="ghost full" data-a="go" data-v="login">使用其他方式登入</button>`;
  } else if (V.view === 'code') {
    const c = V.code;
    const title = { login: '輸入驗證碼', register: '驗證手機號碼', smsReg: '驗證手機號碼', reset: '驗證手機號碼' }[c.purpose];
    body = brand + `
      <div class="t2">${title}</div>
      <div class="hint">已傳送 6 位數驗證碼到 <b>${esc(showPhone(c.phone))}</b>。</div>` + formError() + `
      <div class="field"><label>驗證碼</label>
        <input class="input code ${V.errors.code ? 'err' : ''}" data-f="code" value="${esc(V.values.code || '')}" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="••••••">
        ${V.errors.code ? `<div class="bad">${esc(V.errors.code)}</div>` : ''}</div>
      ${btn('verify', c.purpose === 'login' ? '登入' : '確認')}
      <div class="center-text">沒收到？${V.cd > 0 ? `<span id="cd">${V.cd}</span> 秒後可以重新傳送` : '<button class="linkbtn" data-a="resend">重新傳送驗證碼</button>'}</div>
      <button class="ghost full" data-a="go" data-v="${{ login: 'sms', register: 'register', smsReg: 'smsReg', reset: 'forgot' }[c.purpose]}">更改手機號碼</button>`;
  } else if (V.view === 'newpw') {
    body = brand + `<div class="t2">設定新密碼</div>` + formError() + `
      ${field('password', '新密碼', 'password', '至少 8 個字元', '至少 8 個字元，需包含英文與數字')}
      ${field('password2', '再次輸入新密碼', 'password', '再輸入一次密碼')}
      ${btn('setPw', '儲存新密碼')}`;
  } else if (V.view === 'account') {
    const u = auth.currentUser;
    body = brand + `<div class="done" style="padding:8px 0"><div class="t2">已登入</div>
      <div class="body"><b>${esc(u.displayName || '（尚未設定稱呼）')}</b><br>${esc(accountLabel(u))}</div></div>
      <a class="fill" href="./">前往地圖</a>
      ${btn('logout', '登出', 'ghost full')}`;
  } else {
    body = brand + `<div class="done"><div class="check-ic">${CHECK}</div><div class="t2">${esc(V.doneText.title)}</div>
      <div class="body">${esc(V.doneText.body)}</div></div>
      <a class="fill" href="./">前往地圖</a>`;
  }
  $root.innerHTML = body + '<div id="recaptcha"></div>';
}

function validate(names) {
  const v = V.values, e = {};
  if (names.includes('name') && !(v.name || '').trim()) e.name = '請輸入稱呼';
  if (names.includes('account') && !accountKind(v.account)) e.account = '請輸入正確的 Email 或 10 碼手機號碼（例如 0912345678）';
  if (names.includes('phone') && !PHONE.test(phoneDigits(v.phone))) e.phone = '請輸入 10 碼手機號碼，例如 0912345678';
  if (names.includes('code') && !/^\d{6}$/.test(v.code || '')) e.code = '請輸入簡訊中的 6 位數驗證碼';
  if (names.includes('password')) {
    const pw = v.password || '';
    if (V.view === 'login') { if (!pw) e.password = '請輸入密碼'; }  // 註冊、設定新密碼才檢查強度
    else if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) e.password = '密碼至少 8 個字元，且需包含英文與數字';
  }
  if (names.includes('password2') && v.password2 !== v.password) e.password2 = '兩次輸入的密碼不一樣';
  if (names.includes('agree') && !v.agree) e.agree = '請先同意服務條款與隱私權政策';
  V.errors = e;
  return !Object.keys(e).length;
}

// 執行 Firebase 動作：期間按鈕顯示「處理中」，失敗就在表單上方顯示原因
async function run(task) {
  if (V.busy) return;
  V.busy = true; V.errors = {}; render();
  try { await task(); }
  catch (e) { if (!CANCELLED.includes(e.code)) { console.warn(e); V.errors = { form: errText(e) }; } }
  V.busy = false;
  render();
}

/* ---------- 簡訊驗證碼 ---------- */
let recaptcha = null, confirmation = null, cdTimer = null;
async function sendCode(phone, purpose) {
  // 隱形 reCAPTCHA：防止機器人大量發簡訊，多數情況使用者看不到
  if (recaptcha) recaptcha.clear();
  recaptcha = new RecaptchaVerifier(auth, 'recaptcha', { size: 'invisible' });
  try { confirmation = await signInWithPhoneNumber(auth, toE164(phone), recaptcha); }
  catch (e) { recaptcha.clear(); recaptcha = null; throw e; }
  V.code = { phone, purpose, name: V.values.name, password: V.values.password };
  V.values = { code: '' }; V.view = 'code';
  V.cd = RESEND_SEC;
  clearInterval(cdTimer);
  cdTimer = setInterval(() => {
    V.cd -= 1;
    const el = document.getElementById('cd');
    if (V.cd <= 0) { clearInterval(cdTimer); if (V.view === 'code' && !V.busy) render(); }
    else if (el) el.textContent = V.cd;
  }, 1000);
}

// 建立或更新使用者資料（users/{uid}）；失敗不擋登入（例如存取規則還沒設定）
async function ensureProfile(user, name) {
  try {
    const existing = await loadUser(user.uid);
    if (!existing) await saveUser(user.uid, { name: name || user.displayName || '', places: [], contacts: [], createdAt: new Date().toISOString() });
    else if (name && !existing.name) await saveUser(user.uid, { name });
  } catch (e) { console.warn('無法寫入使用者資料', e); }
}

function finish(title, body) {
  V.doneText = { title, body };
  V.values = {}; V.errors = {}; V.view = 'done';
}
const WELCOME = '你的常用地點與緊急聯絡人會同步到這個帳號，換手機也不會不見。';

const ACT = {
  go: el => { V.view = el.dataset.v; V.errors = {}; V.showPw = false; clearInterval(cdTimer); render(); },
  togglePw: () => { V.showPw = !V.showPw; render(); },
  login: () => {
    if (!validate(['account', 'password'])) return render();
    const a = V.values.account.trim();
    const email = accountKind(a) === 'phone' ? phoneLoginEmail(phoneDigits(a)) : a;
    run(async () => {
      const { user } = await signInWithEmailAndPassword(auth, email, V.values.password);
      await ensureProfile(user);
      finish('登入成功', `歡迎回來${user.displayName ? '，' + user.displayName : ''}！${WELCOME}`);
    });
  },
  register: () => {
    if (!validate(['name', 'account', 'password', 'password2', 'agree'])) return render();
    const a = V.values.account.trim(), name = V.values.name.trim();
    if (accountKind(a) === 'phone') return run(() => sendCode(phoneDigits(a), 'register'));
    run(async () => {
      const { user } = await createUserWithEmailAndPassword(auth, a, V.values.password);
      await updateProfile(user, { displayName: name });
      await ensureProfile(user, name);
      try { await sendEmailVerification(user); } catch (e) { /* 驗證信寄送失敗不影響使用 */ }
      finish('帳號建立完成', `已寄出驗證信到 ${a}。${WELCOME}`);
    });
  },
  forgot: () => {
    if (!validate(['account'])) return render();
    const a = V.values.account.trim();
    if (accountKind(a) === 'phone') return run(() => sendCode(phoneDigits(a), 'reset'));
    run(async () => {
      await sendPasswordResetEmail(auth, a);
      finish('已寄出重設密碼信', `如果 ${a} 有註冊，會收到一封重設密碼的信，點信中的連結就能設定新密碼。`);
    });
  },
  sendSms: () => validate(['phone']) ? run(() => sendCode(phoneDigits(V.values.phone), 'login')) : render(),
  smsRegister: () => validate(['name', 'phone', 'agree']) ? run(() => sendCode(phoneDigits(V.values.phone), 'smsReg')) : render(),
  resend: () => run(() => sendCode(V.code.phone, V.code.purpose)),
  verify: () => {
    if (!validate(['code'])) return render();
    const c = V.code;
    run(async () => {
      const cred = await confirmation.confirm(V.values.code);
      const user = cred.user, isNew = getAdditionalUserInfo(cred)?.isNewUser;
      clearInterval(cdTimer);
      if (c.purpose === 'register') {
        // 手機已驗證：綁上密碼，之後就能用「手機號碼＋密碼」登入
        await linkWithCredential(user, EmailAuthProvider.credential(phoneLoginEmail(c.phone), c.password));
        await updateProfile(user, { displayName: c.name });
        await ensureProfile(user, c.name);
        return finish('帳號建立完成', `手機號碼已驗證。之後可以用手機號碼＋密碼，或簡訊驗證碼登入。${WELCOME}`);
      }
      if (c.purpose === 'smsReg') {
        // 簡訊驗證成功就建立好帳號（免密碼）；號碼已註冊過則視為登入
        if (isNew || !user.displayName) await updateProfile(user, { displayName: c.name });
        await ensureProfile(user, c.name);
        return finish(isNew ? '帳號建立完成' : '登入成功', isNew ? `之後用手機簡訊驗證碼就能登入。${WELCOME}` : '這個手機號碼已經註冊過，已直接幫你登入。');
      }
      if (c.purpose === 'reset') { V.values = {}; V.view = 'newpw'; return; }
      await ensureProfile(user);
      finish('登入成功', isNew ? `這是新帳號，可以到設定填寫稱呼。${WELCOME}` : `歡迎回來${user.displayName ? '，' + user.displayName : ''}！`);
    });
  },
  setPw: () => {
    if (!validate(['password', 'password2'])) return render();
    run(async () => {
      const user = auth.currentUser;
      // 已設過密碼就更新；只用過簡訊登入的帳號則新綁一組密碼
      if (user.providerData.some(p => p.providerId === 'password')) await updatePassword(user, V.values.password);
      else await linkWithCredential(user, EmailAuthProvider.credential(phoneLoginEmail(V.code.phone), V.values.password));
      finish('密碼已更新', '之後可以用手機號碼＋新密碼登入。');
    });
  },
  google: () => run(async () => {
    const cred = await signInWithPopup(auth, new GoogleAuthProvider());
    await ensureProfile(cred.user, cred.user.displayName);
    finish('登入成功', `已使用 Google 帳號登入。${WELCOME}`);
  }),
  logout: () => run(async () => { await signOut(auth); V.view = 'login'; }),
  guest: () => { setGuest(true); location.href = './'; },
  noop: () => {},
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-a]');
  if (el) { e.preventDefault(); ACT[el.dataset.a](el); }
});
document.addEventListener('input', e => {
  const k = e.target.dataset.f;
  if (!k) return;
  V.values[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  if (V.errors[k]) { delete V.errors[k]; e.target.classList.remove('err'); }
});

// 已經登入的人打開這頁：顯示目前帳號與登出
let first = true;
onAuthStateChanged(auth, user => {
  if (first) { first = false; if (user) V.view = 'account'; render(); }
});
