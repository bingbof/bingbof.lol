// ============================================================
// bingbof.lol chat — standalone app served at /chat/
// (also embedded in an about:blank shell when opened via the
//  "chat" keyword on the main site)
// ============================================================
const firebaseConfig = {
  apiKey: "AIzaSyBUdo0L85QuEdo6O6Z8T1Uxc9QCgtW_MMA",
  authDomain: "bingbof-chat.firebaseapp.com",
  databaseURL: "https://bingbof-chat-default-rtdb.firebaseio.com",
  projectId: "bingbof-chat",
  storageBucket: "bingbof-chat.firebasestorage.app",
  messagingSenderId: "621923304119",
  appId: "1:621923304119:web:ccf313854a226716268332",
  measurementId: "G-CKPKVWBYN5",
};

// room id (database key) -> display label + whether it's end-to-end encrypted.
// encrypted rooms prompt for a password, derive an AES-GCM key from it
// (PBKDF2), and only ever send/store ciphertext — the password itself never
// appears in this file or reaches the server.
// the picker buttons are built from this list. the room ids are also
// allow-listed in database.rules.json — keep the two in sync.
const CHAT_ROOMS = {
  chat1: { label: 'chat',                     encrypted: false },
  chat2: { label: 'private',                 encrypted: true  },
};

const KDF_ITERATIONS = 200000;

let roomKey        = null;    // CryptoKey for the current encrypted room, or null
let roomKeyChecked = false;   // have we verified the key against existing messages?

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function ub64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function deriveRoomKey(roomId, password) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('bingbof:v1:' + roomId), iterations: KDF_ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptText(key, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key,
    new TextEncoder().encode(plaintext));
  return 'v1:' + b64(iv) + ':' + b64(new Uint8Array(ct));
}

async function decryptText(key, blob) {
  const parts = blob.split(':');            // v1 : ivB64 : ctB64
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ub64(parts[1]) }, key, ub64(parts[2]));
  return new TextDecoder().decode(pt);
}

// decrypt if it looks encrypted; pass plain text through; mark failures
async function safeDecrypt(key, blob, stats) {
  if (typeof blob !== 'string' || blob.indexOf('v1:') !== 0) return blob;
  try {
    const t = await decryptText(key, blob);
    if (stats) stats.ok++;
    return t;
  } catch (e) {
    if (stats) stats.fail++;
    return '🔒 locked';
  }
}

const chatOverlay       = document.getElementById('chatOverlay');
const authTitle         = document.getElementById('authTitle');
const authForm          = document.getElementById('authForm');
const authUsernameInput = document.getElementById('authUsernameInput');
const authPasswordInput = document.getElementById('authPasswordInput');
const authConfirmInput  = document.getElementById('authConfirmInput');
const authError         = document.getElementById('authError');
const authSubmitBtn     = document.getElementById('authSubmitBtn');
const authToggleBtn     = document.getElementById('authToggleBtn');
const whoamiEls         = document.querySelectorAll('.js-whoami');
const chatRoomList      = document.getElementById('chatRoomList');
const chatPickerList    = document.getElementById('chatPickerList');
const logoutBtns        = document.querySelectorAll('.js-logout');
const passwordForm      = document.getElementById('passwordForm');
const passwordInput     = document.getElementById('passwordInput');
const passwordError     = document.getElementById('passwordError');
const chatRoomTitle     = document.getElementById('chatRoomTitle');
const chatPresenceEl    = document.getElementById('chatPresence');
const chatMessagesEl    = document.getElementById('chatMessages');
const chatTypingEl      = document.getElementById('chatTyping');
const chatRateWarnEl    = document.getElementById('chatRateWarn');
const chatMessageForm   = document.getElementById('chatMessageForm');
const chatMessageInput  = document.getElementById('chatMessageInput');
const chatReplyBar      = document.getElementById('chatReplyBar');
const chatReplyBarWho   = document.getElementById('chatReplyBarWho');
const chatReplyBarPrev  = document.getElementById('chatReplyBarPreview');
const chatReplyCancel   = document.getElementById('chatReplyCancel');

let replyTarget      = null;   // { id, user, text } of the message being replied to
let flashTimer       = null;

// missed-message tracking (per user, per room) — mirrored to
// users/{uid}/lastRead/{roomId} in the database so it survives refresh
let lastReadMap        = {};    // roomId -> ts of newest message the user has seen
let lastReadWriteTimer = {};    // roomId -> throttle timer
let profileCreatedAt   = 0;     // baseline for rooms never opened

let chatUsername     = null;
let chatUid          = null;
let authMode         = 'login';   // 'login' | 'signup'
let currentRoom      = null;   // active room id, or null
let pendingRoom      = null;   // room id awaiting password entry
let chatMessagesRef  = null;
let chatOnValueCb    = null;
let presenceListRef  = null;
let presenceListCb   = null;
let mySessionRef     = null;

// typing indicators
const TYPING_STOP_MS    = 4000;   // silence this long => stopped typing
const TYPING_REFRESH_MS = 3000;   // while typing, refresh server ts at most this often
let myTypingRef      = null;
let typingListRef    = null;
let typingListCb     = null;
let typingActive     = false;
let typingStopTimer  = null;
let typingLastWrite  = 0;

// unread tab-title flasher (only for the room that's currently open)
const TITLE_IDLE  = 'bingbof';
const TITLE_ALERT = 'UNREAD MESSAGES';
let titleFlashTimer = null;
let titlePrimed     = false;
let lastSeenMsgKey  = null;
let latestMsgKey    = null;

// when cloaked, this page is an iframe inside an about:blank tab — write the
// title onto that top document so it actually shows in the tab strip
function setTabTitle(t) {
  try { (window.top || window).document.title = t; }
  catch (e) { document.title = t; }
}

// per-browser-tab unique id for presence tracking
const chatSessionId = (crypto && crypto.randomUUID)
  ? crypto.randomUUID()
  : ('s' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));

// rate limiter
const RATE_MIN_INTERVAL_MS = 500;
const RATE_WINDOW_MS       = 10000;
const RATE_MAX_IN_WINDOW   = 6;
let sendTimestamps = [];
let lastSendAt     = 0;

// the server-side gate needs deployed rules; see the send handler
let rateGateEnabled = true;
let rateGateProven  = false;
let rateWarnTimer  = null;

const USER_EMAIL_DOMAIN = 'users.bingbof.lol';

let firebaseDb        = null;
let firebaseAuth      = null;
let firebaseAuthReady = false;

try {
  if (typeof firebase !== 'undefined') {
    firebase.initializeApp(firebaseConfig);
    firebaseDb   = firebase.database();
    firebaseAuth = firebase.auth();
    firebaseAuth.onAuthStateChanged(handleAuthState);
  }
} catch (e) {
  console.warn('firebase init failed', e);
}

// ---- account helpers -------------------------------------------------
// usernames are stored/compared lowercased; Firebase Auth is keyed on an
// email, so each username maps to a placeholder address that never receives
// mail. username uniqueness therefore comes free from Auth's email uniqueness.
function normalizeUsername(u) {
  return (u || '').trim().toLowerCase();
}
function isValidUsername(u) {
  return /^[a-z0-9_-]{3,20}$/.test(u);
}
function usernameToEmail(u) {
  return normalizeUsername(u) + '@' + USER_EMAIL_DOMAIN;
}

function friendlyAuthError(code) {
  switch (code) {
    case 'auth/email-already-in-use':   return 'that username is taken';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':         return 'wrong username or password';
    case 'auth/weak-password':          return 'password too weak';
    case 'auth/too-many-requests':      return 'too many attempts — wait a bit';
    case 'auth/network-request-failed': return 'network error — try again';
    default:                            return 'something went wrong — try again';
  }
}

function enterAuthedState(uid, username) {
  // ignore a late/stale callback that would wipe an already-established session
  if (!username && chatUsername && chatUid === uid) return;
  chatUid           = uid;
  chatUsername      = username || null;
  firebaseAuthReady = !!username;
  whoamiEls.forEach(el => { el.textContent = username || '—'; });
  if (username && chatOverlay.dataset.view === 'auth') showPicker();
}

function handleAuthState(user) {
  if (user) {
    firebaseDb.ref('users/' + user.uid).get()
      .then(snap => {
        const p = snap.val() || {};
        lastReadMap      = (p.lastRead && typeof p.lastRead === 'object') ? p.lastRead : {};
        profileCreatedAt = typeof p.createdAt === 'number' ? p.createdAt : 0;
        enterAuthedState(user.uid, p.username || user.displayName || null);
      })
      .catch(err => {
        console.warn('profile load failed', err);
        lastReadMap = {};
        enterAuthedState(user.uid, user.displayName || null);
      });
  } else {
    chatUid           = null;
    chatUsername      = null;
    firebaseAuthReady = false;
    lastReadMap       = {};
    profileCreatedAt  = 0;
    whoamiEls.forEach(el => { el.textContent = '—'; });
    leaveRoom();
    setAuthMode('login');
    setChatView('auth');
  }
}

function showPicker() {
  setChatView('picker');
  refreshMissedCounts();
}

function setChatView(view) {
  chatOverlay.dataset.view = view;
}

// which of the three panes the main column shows: empty | locked | room
function setPane(pane) {
  chatOverlay.dataset.pane = pane;
}

function markActiveRoom(roomId) {
  if (!chatRoomList) return;
  chatRoomList.querySelectorAll('.rail-room').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.room === roomId);
    btn.setAttribute('aria-current', btn.dataset.room === roomId ? 'true' : 'false');
  });
}

// ---- auth view (log in / create account) ---------------------------
function setAuthMode(mode) {
  authMode = mode;
  const signup = mode === 'signup';
  if (authTitle)     authTitle.textContent     = signup ? 'create account' : 'log in';
  if (authSubmitBtn) authSubmitBtn.textContent = signup ? 'create account' : 'log in';
  if (authToggleBtn) authToggleBtn.textContent = signup ? 'have an account? log in' : 'need an account? create one';
  if (authConfirmInput) {
    authConfirmInput.hidden = !signup;
    authConfirmInput.value  = '';
  }
  if (authPasswordInput) authPasswordInput.setAttribute('autocomplete', signup ? 'new-password' : 'current-password');
  hideAuthError();
}

function showAuthError(msg) {
  if (!authError) return;
  authError.textContent = msg;
  authError.classList.remove('hidden');
}
function hideAuthError() {
  if (authError) authError.classList.add('hidden');
}

if (authToggleBtn) {
  authToggleBtn.addEventListener('click', () => {
    setAuthMode(authMode === 'signup' ? 'login' : 'signup');
    if (authUsernameInput) authUsernameInput.focus();
  });
}

if (authForm) {
  authForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!firebaseAuth || !firebaseDb) { showAuthError('chat backend not configured'); return; }

    const username = normalizeUsername(authUsernameInput.value);
    const password = authPasswordInput.value;

    if (!isValidUsername(username)) {
      showAuthError('username: 3–20 chars, letters/numbers/_/- only');
      return;
    }
    if (password.length < 8) {
      showAuthError('password must be at least 8 characters');
      return;
    }
    if (authMode === 'signup' && password !== authConfirmInput.value) {
      showAuthError('passwords do not match');
      return;
    }

    authSubmitBtn.disabled = true;
    hideAuthError();
    const done = () => { authSubmitBtn.disabled = false; };

    if (authMode === 'signup') {
      firebaseAuth.createUserWithEmailAndPassword(usernameToEmail(username), password)
        .then(cred => {
          const uid = cred.user.uid;
          return firebaseDb.ref('users/' + uid).set({
            username:  username,
            createdAt: firebase.database.ServerValue.TIMESTAMP,
          })
            .then(() => cred.user.updateProfile({ displayName: username }).catch(() => {}))
            .then(() => {
              done();
              authForm.reset();
              lastReadMap = {};
              profileCreatedAt = Date.now();   // fresh account: nothing "missed" yet
              enterAuthedState(uid, username);
            });
        })
        .catch(err => {
          console.warn('signup failed', err);
          done();
          showAuthError(friendlyAuthError(err && err.code));
          // roll back a half-created account so the username frees up
          if (firebaseAuth.currentUser) firebaseAuth.currentUser.delete().catch(() => {});
        });
    } else {
      firebaseAuth.signInWithEmailAndPassword(usernameToEmail(username), password)
        .then(() => { done(); authForm.reset(); })
        .catch(err => {
          console.warn('login failed', err);
          done();
          showAuthError(friendlyAuthError(err && err.code));
        });
    }
  });
}

logoutBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    if (currentRoom) leaveRoom();
    if (firebaseAuth) firebaseAuth.signOut().catch(() => {});
    setAuthMode('login');
    setChatView('auth');
  });
});

setAuthMode('login');
if (authUsernameInput) setTimeout(() => authUsernameInput.focus(), 50);

// ---- room lists -----------------------------------------------------
// the selection screen and the rail are built from CHAT_ROOMS by the same
// function, so room ids still live in exactly one place
function buildRoomButton(roomId, variant) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = variant === 'rail' ? 'rail-room' : 'btn picker-room';
  btn.dataset.room = roomId;

  const name = document.createElement('span');
  name.className = variant === 'rail' ? 'rail-room-name' : 'picker-room-name';
  name.textContent = CHAT_ROOMS[roomId].label;

  const missed = document.createElement('span');
  missed.className = 'rail-room-missed js-missed';
  missed.hidden = true;

  btn.appendChild(name);
  btn.appendChild(missed);
  btn.addEventListener('click', () => openRoom(roomId));
  return btn;
}

Object.keys(CHAT_ROOMS).forEach(roomId => {
  if (chatRoomList)   chatRoomList.appendChild(buildRoomButton(roomId, 'rail'));
  if (chatPickerList) chatPickerList.appendChild(buildRoomButton(roomId, 'picker'));
});

function openRoom(roomId) {
  const cfg = CHAT_ROOMS[roomId];
  if (!cfg) return;

  // already in it — just make sure the shell is showing
  if (roomId === currentRoom) { setChatView('app'); return; }

  // switching straight from another room: tear that one down first, or its
  // presence and typing listeners leak into the new one
  leaveRoom();
  setChatView('app');

  if (!cfg.encrypted) {
    enterRoom(roomId, cfg.label, null);
    return;
  }

  pendingRoom = roomId;
  markActiveRoom(roomId);
  chatRoomTitle.textContent = cfg.label;
  passwordInput.value = '';
  passwordError.textContent = 'wrong password';
  passwordError.classList.add('hidden');
  setPane('locked');
  setTimeout(() => passwordInput.focus(), 50);
}

passwordForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const roomId = pendingRoom;
  const cfg = CHAT_ROOMS[roomId];
  const pw = passwordInput.value;
  if (!cfg || !pw) return;

  const submitBtn = passwordForm.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  try {
    const key = await deriveRoomKey(roomId, pw);
    passwordError.classList.add('hidden');
    pendingRoom = null;
    enterRoom(roomId, cfg.label, key);
  } catch (err) {
    console.warn('key derivation failed', err);
    passwordError.textContent = 'could not unlock — try again';
    passwordError.classList.remove('hidden');
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

// bounced here when every existing message failed to decrypt (wrong password)
function rejectRoomKey(roomId) {
  leaveRoom();
  pendingRoom = roomId;
  markActiveRoom(roomId);
  setPane('locked');
  passwordError.textContent = 'wrong password';
  passwordError.classList.remove('hidden');
  passwordInput.value = '';
  setTimeout(() => passwordInput.focus(), 50);
}

function enterRoom(roomId, label, key) {
  currentRoom = roomId;
  roomKey     = key || null;
  chatRoomTitle.textContent = label;
  chatMessagesEl.innerHTML = '';
  chatPresenceEl.textContent = 'online: —';
  hideRateWarn();
  clearReplyTarget();
  sendTimestamps = [];
  markActiveRoom(roomId);
  setPane('room');
  setTimeout(() => chatMessageInput.focus(), 50);

  if (!firebaseDb) {
    renderSystemMessage('(chat backend not configured — messages will not send)');
    return;
  }
  if (!firebaseAuthReady || !chatUid) {
    renderSystemMessage('(you need to be logged in — go back and sign in)');
    return;
  }

  attachRoom(roomId);
}

const MESSAGE_PAGE_SIZE = 200;
const MESSAGE_GROUP_GAP_MS = 7 * 60 * 1000;

function attachRoom(roomId) {
  titlePrimed    = false;
  roomKeyChecked = false;
  lastSeenMsgKey = null;
  latestMsgKey   = null;

  const messages = firebaseDb.ref('chats/' + roomId + '/messages').orderByKey();
  const live = chatMessagesRef = messages.limitToLast(MESSAGE_PAGE_SIZE);
  const key = roomKey;
  let items = [];
  let hasOlder = false;
  let loading = false;
  let revision = 0;

  async function readPage(snap, stats) {
    const rows = [];
    snap.forEach(child => {
      const msg = child.val();
      if (msg) rows.push({ key: child.key, view: msg });
    });
    if (!key) return rows;
    const cached = new Map(items.slice(-MESSAGE_PAGE_SIZE).map(row => [row.key, row]));
    return Promise.all(rows.map(async row => {
      if (cached.has(row.key)) return cached.get(row.key);
      const msg = row.view;
      msg.text = await safeDecrypt(key, msg.text, stats);
      if (msg.replyTo && msg.replyTo.text) {
        msg.replyTo.text = await safeDecrypt(key, msg.replyTo.text, null);
      }
      return row;
    }));
  }

  function display(next, prepend) {
    const list = chatMessagesEl;
    const top = list.scrollTop;
    const follow = !prepend && (!items.length || list.scrollHeight - list.clientHeight - top <= 32);
    const height = list.scrollHeight;

    // Only the live window can change during a send.
    const offset = Math.max(0, items.length - MESSAGE_PAGE_SIZE);
    const append = !prepend && items.length <= next.length &&
      items.slice(offset).every((row, i) => row.key === next[offset + i].key);
    const start = append ? items.length : 0;
    if (!append) list.innerHTML = '';
    items = next;
    let previous = start ? items[start - 1].view : null;
    for (let i = start; i < items.length; i++) {
      const { key, view } = items[i];
      if (view.ts && (!previous || new Date(view.ts).toDateString() !== new Date(previous.ts).toDateString())) {
        renderDaySeparator(view.ts);
        previous = null;
      }
      const gap = previous ? view.ts - previous.ts : NaN;
      const grouped = gap >= 0 && gap < MESSAGE_GROUP_GAP_MS && view.uid && view.uid === previous.uid && !view.replyTo &&
        !view.text?.startsWith('/me ') && !previous.text?.startsWith('/me ');
      renderMessage(key, view, grouped);
      previous = view;
    }
    if (prepend) list.scrollTop = top + list.scrollHeight - height;
    else list.scrollTop = follow ? list.scrollHeight : top;
  }
  async function loadOlder() {
    if (loading || !hasOlder || !items.length || chatMessagesEl.scrollTop > 120) return;
    loading = true;
    try {
      const snap = await messages.endBefore(items[0].key).limitToLast(MESSAGE_PAGE_SIZE).once('value');
      if (chatMessagesRef !== live) return;
      const page = await readPage(snap, null);
      if (chatMessagesRef !== live) return;
      hasOlder = snap.numChildren() === MESSAGE_PAGE_SIZE;
      if (page.length && items.length) display(page.concat(items), true);
    } catch (err) {
      console.warn('[chat] failed to load older messages', err);
      if (chatMessagesRef === live) showRateWarn('Could not load older messages. Scroll up to retry.');
    } finally {
      loading = false;
    }
  }

  chatMessagesEl.onscroll = loadOlder;
  chatOnValueCb = live.on('value', async snap => {
    const version = ++revision;
    try {
      const stats = { ok: 0, fail: 0 };
      const page = await readPage(snap, stats);
      if (chatMessagesRef !== live || version !== revision) return;
      if (key && !roomKeyChecked) {
        roomKeyChecked = true;
        if (stats.ok === 0 && stats.fail > 0) { rejectRoomKey(roomId); return; }
      }

      // Keep messages that have rolled out of the live window.
      const full = snap.numChildren() === MESSAGE_PAGE_SIZE;
      if (!items.length || !full) hasOlder = full;
      let cut = items.length;
      while (cut && full && items[cut - 1].key >= page[0].key) cut--;
      display(full ? items.slice(0, cut).concat(page) : page, false);
      const newest = page[page.length - 1];
      updateUnreadTitle(newest?.key || null, newest?.view || null);
      markRoomRead(roomId, newest?.view.ts ?? Date.now());
      if (chatMessagesEl.scrollHeight <= chatMessagesEl.clientHeight) loadOlder();
    } catch (err) {
      console.error('[chat] failed to process message update', err);
    }
  }, (err) => {
    console.warn('room read denied', err);
    renderSystemMessage('(lost access to this room)');
  });

  joinPresence(roomId);
  joinTyping(roomId);
}



// ---- missed-message tracking ------------------------------------
function markRoomRead(roomId, ts) {
  if (!roomId || !chatUid || !firebaseDb) return;
  const val = ts || Date.now();
  if ((lastReadMap[roomId] || 0) >= val) return;   // only ever move forward
  lastReadMap[roomId] = val;

  if (lastReadWriteTimer[roomId]) return;           // a persist write is already scheduled
  lastReadWriteTimer[roomId] = setTimeout(() => {
    lastReadWriteTimer[roomId] = null;
    flushRoomRead(roomId);
  }, 2500);
}

function flushRoomRead(roomId) {
  if (!chatUid || !firebaseDb) return;
  const val = lastReadMap[roomId];
  if (!val) return;
  firebaseDb.ref('users/' + chatUid + '/lastRead/' + roomId).set(val).catch(() => {});
}

function refreshMissedCounts() {
  if (!firebaseDb || !chatUid) return;
  Object.keys(CHAT_ROOMS).forEach(roomId => {
    firebaseDb.ref('chats/' + roomId + '/messages').limitToLast(100).once('value')
      .then(snap => {
        const since = lastReadMap[roomId] || profileCreatedAt || 0;
        let count = 0;
        snap.forEach(child => {
          const m = child.val();
          if (m && typeof m.ts === 'number' && m.ts > since && m.uid !== chatUid) count++;
        });
        const capped = snap.numChildren() >= 100 && count >= 100;
        updateMissedBadge(roomId, count, capped);
      })
      .catch(() => {});
  });
}

function updateMissedBadge(roomId, count, capped) {
  const els = document.querySelectorAll('[data-room="' + roomId + '"] .js-missed');
  els.forEach(el => {
    if (count > 0) {
      el.textContent = (capped ? '99+' : count) + ' missed message' + (count === 1 ? '' : 's');
      el.hidden = false;
    } else {
      el.textContent = '';
      el.hidden = true;
    }
  });
}

// ---- typing indicators --------------------------------------------
function joinTyping(roomId) {
  if (!firebaseDb || !chatUsername || !chatUid) return;

  if (chatTypingEl) chatTypingEl.textContent = '';
  typingActive    = false;
  typingLastWrite = 0;

  myTypingRef = firebaseDb.ref('chats/' + roomId + '/typing/' + chatSessionId);
  try { myTypingRef.onDisconnect().remove(); } catch (e) { /* ignore */ }

  typingListRef = firebaseDb.ref('chats/' + roomId + '/typing');
  typingListCb = typingListRef.on('value', (snap) => {
    const now   = Date.now();
    const names = [];
    snap.forEach(child => {
      if (child.key === chatSessionId) return;            // never show yourself (this tab)
      const v = child.val();
      if (!v || !v.user) return;
      if (v.uid === chatUid) return;                      // ...or yourself in another tab
      if (typeof v.ts === 'number' && now - v.ts > TYPING_STOP_MS + 4000) return; // stale
      if (names.indexOf(v.user) === -1) names.push(v.user);
    });
    renderTyping(names);
  });
}

function renderTyping(names) {
  if (!chatTypingEl) return;
  if (!names.length) { chatTypingEl.textContent = ''; return; }

  let label;
  if (names.length === 1)      label = names[0] + ' is typing';
  else if (names.length === 2) label = names[0] + ' and ' + names[1] + ' are typing';
  else if (names.length === 3) label = names[0] + ', ' + names[1] + ', and ' + names[2] + ' are typing';
  else                         label = 'several people are typing';

  chatTypingEl.textContent = label;
  const dots = document.createElement('span');
  dots.className = 'typing-dots';
  chatTypingEl.appendChild(dots);
}

// called on every keystroke in the message box
function handleTypingInput() {
  if (!myTypingRef || !currentRoom) return;

  if (!chatMessageInput.value) { stopTyping(); return; }

  const now = Date.now();
  // write once when typing starts, then refresh the ts at most once per
  // TYPING_REFRESH_MS so continuous typing is ~1 write / 3s, not per keystroke
  if (!typingActive || now - typingLastWrite > TYPING_REFRESH_MS) {
    typingActive    = true;
    typingLastWrite = now;
    try {
      myTypingRef.set({
        uid: chatUid,
        user: chatUsername,
        ts: firebase.database.ServerValue.TIMESTAMP,
      });
    } catch (e) { /* ignore */ }
  }

  if (typingStopTimer) clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(stopTyping, TYPING_STOP_MS);
}

function stopTyping() {
  if (typingStopTimer) { clearTimeout(typingStopTimer); typingStopTimer = null; }
  if (!typingActive) return;
  typingActive = false;
  if (myTypingRef) {
    try { myTypingRef.remove(); } catch (e) { /* ignore */ }
  }
}

function leaveTyping() {
  if (typingStopTimer) { clearTimeout(typingStopTimer); typingStopTimer = null; }
  if (myTypingRef) {
    try { myTypingRef.onDisconnect().cancel(); } catch (e) {}
    try { myTypingRef.remove(); } catch (e) {}
  }
  if (typingListRef && typingListCb) {
    try { typingListRef.off('value', typingListCb); } catch (e) {}
  }
  myTypingRef   = null;
  typingListRef = null;
  typingListCb  = null;
  typingActive  = false;
  if (chatTypingEl) chatTypingEl.textContent = '';
}

if (chatMessageInput) {
  chatMessageInput.addEventListener('input', handleTypingInput);
  chatMessageInput.addEventListener('blur', stopTyping);
}

function updateUnreadTitle(newestKey, newestMsg) {
  latestMsgKey = newestKey;

  // first snapshot after entering a room is existing history, not "new"
  if (!titlePrimed) {
    titlePrimed = true;
    lastSeenMsgKey = newestKey;
    return;
  }
  if (!newestKey || newestKey === lastSeenMsgKey) return;

  const mine = newestMsg && newestMsg.uid === chatUid;
  if (document.hidden && !mine) {
    startTitleFlash();
  } else {
    // tab is visible (or it's our own message) — treat as seen
    lastSeenMsgKey = newestKey;
    stopTitleFlash();
  }
}

function startTitleFlash() {
  if (titleFlashTimer) return;
  let alert = true;
  setTabTitle(TITLE_ALERT);
  titleFlashTimer = setInterval(() => {
    alert = !alert;
    setTabTitle(alert ? TITLE_ALERT : TITLE_IDLE);
  }, 1000);
}

function stopTitleFlash() {
  if (titleFlashTimer) {
    clearInterval(titleFlashTimer);
    titleFlashTimer = null;
  }
  setTabTitle(TITLE_IDLE);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && currentRoom) {
    lastSeenMsgKey = latestMsgKey;
    stopTitleFlash();
  }
});

// best-effort: persist read position if the tab is closed while in a room
window.addEventListener('pagehide', () => {
  if (currentRoom) flushRoomRead(currentRoom);
});

function leaveRoom() {
  if (chatMessagesEl) chatMessagesEl.onscroll = null;
  if (chatMessagesRef && chatOnValueCb) {
    try { chatMessagesRef.off('value', chatOnValueCb); } catch (e) {}
  }
  chatMessagesRef = null;
  chatOnValueCb   = null;

  stopTitleFlash();
  titlePrimed    = false;
  lastSeenMsgKey = null;
  latestMsgKey   = null;

  // persist the read position for the room we're leaving, now
  if (currentRoom) {
    if (lastReadWriteTimer[currentRoom]) {
      clearTimeout(lastReadWriteTimer[currentRoom]);
      lastReadWriteTimer[currentRoom] = null;
    }
    flushRoomRead(currentRoom);
  }

  clearReplyTarget();
  leaveTyping();
  leavePresence();
  markActiveRoom(null);
  // drop the old room's messages: entering a locked room never reaches
  // enterRoom(), so without this the previous room stays rendered behind
  // the unlock prompt
  if (chatMessagesEl) chatMessagesEl.innerHTML = '';
  if (chatPresenceEl) chatPresenceEl.textContent = 'online: —';
  currentRoom     = null;
  roomKey         = null;
  roomKeyChecked  = false;
}

function joinPresence(roomId) {
  if (!firebaseDb || !chatUsername || !chatUid) return;

  mySessionRef = firebaseDb.ref('chats/' + roomId + '/presence/' + chatSessionId);
  try {
    mySessionRef.onDisconnect().remove();
    mySessionRef.set({
      uid: chatUid,
      user: chatUsername,
      ts: firebase.database.ServerValue.TIMESTAMP,
    });
  } catch (e) { /* ignore */ }

  presenceListRef = firebaseDb.ref('chats/' + roomId + '/presence');
  presenceListCb = presenceListRef.on('value', (snap) => {
    const users = [];
    snap.forEach(child => {
      const v = child.val();
      if (v && v.user) users.push(v.user);
    });
    renderPresence(users);
  });
}

function leavePresence() {
  if (mySessionRef) {
    try { mySessionRef.onDisconnect().cancel(); } catch (e) {}
    try { mySessionRef.remove(); } catch (e) {}
  }
  if (presenceListRef && presenceListCb) {
    try { presenceListRef.off('value', presenceListCb); } catch (e) {}
  }
  mySessionRef    = null;
  presenceListRef = null;
  presenceListCb  = null;
}

function renderPresence(users) {
  if (!users.length) {
    chatPresenceEl.textContent = 'online: nobody';
    return;
  }
  // dedupe usernames (a person open in two tabs still counts once visually)
  const seen = new Set();
  const unique = users.filter(u => {
    if (seen.has(u)) return false;
    seen.add(u);
    return true;
  });
  chatPresenceEl.innerHTML = '';
  const label = document.createTextNode('online: ');
  chatPresenceEl.appendChild(label);
  unique.forEach((u, i) => {
    const s = document.createElement('span');
    s.className = 'presence-user';
    s.textContent = u;
    chatPresenceEl.appendChild(s);
    if (i < unique.length - 1) chatPresenceEl.appendChild(document.createTextNode(', '));
  });
}

function formatDay(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);

  if (sameDay(d, now))       return 'today';
  if (sameDay(d, yesterday)) return 'yesterday';

  const opts = { weekday: 'short', month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('en-US', opts);
}

function renderDaySeparator(ts) {
  const li = document.createElement('li');
  li.className = 'chat-day';
  const span = document.createElement('span');
  span.textContent = formatDay(ts);
  li.appendChild(span);
  chatMessagesEl.appendChild(li);
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleTimeString('en-US', {
    hour: 'numeric', minute: '2-digit', hour12: true,
  });
}

function renderMessage(key, msg, grouped) {
  const user = msg.user;
  const text = msg.text;

  const li = document.createElement('li');
  li.className = 'chat-message';
  li.dataset.key  = key || '';
  li.dataset.user = user || '';
  li.dataset.text = text || '';

  // hover "reply" affordance — clicks handled via delegation on the list
  const replyBtn = document.createElement('button');
  replyBtn.type = 'button';
  replyBtn.className = 'btn chat-msg-reply-btn';
  replyBtn.textContent = 'reply';
  li.appendChild(replyBtn);

  // /me actions are always standalone italic lines, never grouped
  if (text && text.startsWith('/me ')) {
    li.classList.add('chat-message-action');
    const body = document.createElement('span');
    body.className = 'chat-message-text';
    body.textContent = '* ' + user + ' ' + text.slice(4);
    li.appendChild(body);
    chatMessagesEl.appendChild(li);
    return;
  }

  // reference to the message this one is replying to
  if (msg.replyTo && msg.replyTo.id) {
    const ref = document.createElement('button');
    ref.type = 'button';
    ref.className = 'chat-reply-ref';
    ref.dataset.target = msg.replyTo.id;
    const ru = document.createElement('span');
    ru.className = 'chat-reply-ref-user';
    ru.textContent = msg.replyTo.user || 'someone';
    const rt = document.createElement('span');
    rt.className = 'chat-reply-ref-text';
    rt.textContent = msg.replyTo.text || '';
    ref.appendChild(ru);
    ref.appendChild(rt);
    li.appendChild(ref);
  }

  if (grouped) {
    li.classList.add('chat-message-cont');
  } else {
    li.classList.add('chat-message-first');
    const head = document.createElement('div');
    head.className = 'chat-message-headline';
    const u = document.createElement('span');
    u.className = 'chat-message-user';
    u.textContent = user;
    head.appendChild(u);
    if (msg.ts) {
      const t = document.createElement('span');
      t.className = 'chat-message-time';
      t.textContent = formatTime(msg.ts);
      head.appendChild(t);
    }
    li.appendChild(head);
  }

  const body = document.createElement('span');
  body.className = 'chat-message-text';
  body.textContent = text;
  li.appendChild(body);

  chatMessagesEl.appendChild(li);
}

// ---- replies ------------------------------------------------------
function previewText(t) {
  t = (t || '').replace(/\s+/g, ' ').trim();
  return t.length > 200 ? t.slice(0, 200) : t;
}

function setReplyTarget(id, user, text) {
  if (!id) return;
  replyTarget = { id: id, user: (user || 'someone').slice(0, 40), text: previewText(text) };
  if (chatReplyBarWho)  chatReplyBarWho.textContent  = replyTarget.user;
  if (chatReplyBarPrev) chatReplyBarPrev.textContent = replyTarget.text;
  if (chatReplyBar)     chatReplyBar.classList.remove('hidden');
  if (chatMessageInput) chatMessageInput.focus();
}

function clearReplyTarget() {
  replyTarget = null;
  if (chatReplyBar) chatReplyBar.classList.add('hidden');
}

function scrollToMessage(key) {
  if (!key) return;
  const sel = '[data-key="' + (window.CSS && CSS.escape ? CSS.escape(key) : key) + '"]';
  const el = chatMessagesEl.querySelector(sel);
  if (!el) return;
  chatMessagesEl.querySelectorAll('.chat-message-flash')
    .forEach(x => x.classList.remove('chat-message-flash'));
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  void el.offsetWidth;                 // restart the animation if already flashing
  el.classList.add('chat-message-flash');
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    el.classList.remove('chat-message-flash');
  }, 1600);
}

if (chatMessagesEl) {
  chatMessagesEl.addEventListener('click', (e) => {
    const ref = e.target.closest('.chat-reply-ref');
    if (ref) { scrollToMessage(ref.dataset.target); return; }
    const rb = e.target.closest('.chat-msg-reply-btn');
    if (rb) {
      const li = rb.closest('.chat-message');
      if (li) setReplyTarget(li.dataset.key, li.dataset.user, li.dataset.text);
    }
  });
}

if (chatReplyCancel) chatReplyCancel.addEventListener('click', clearReplyTarget);
if (chatMessageInput) {
  chatMessageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && replyTarget) { e.preventDefault(); clearReplyTarget(); }
  });
}

function showRateWarn(msg, ms) {
  chatRateWarnEl.textContent = msg;
  chatRateWarnEl.classList.remove('hidden');
  if (rateWarnTimer) clearTimeout(rateWarnTimer);
  rateWarnTimer = setTimeout(hideRateWarn, ms || 1800);
}

function hideRateWarn() {
  chatRateWarnEl.classList.add('hidden');
  if (rateWarnTimer) { clearTimeout(rateWarnTimer); rateWarnTimer = null; }
}

function renderSystemMessage(text) {
  const li = document.createElement('li');
  li.className = 'chat-message chat-message-system';
  li.textContent = text;
  chatMessagesEl.appendChild(li);
}

chatMessageForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = chatMessageInput.value.trim();
  if (!text || !currentRoom || !firebaseDb || !firebaseAuthReady || !chatUsername || !chatUid) return;

  const now = Date.now();
  if (now - lastSendAt < RATE_MIN_INTERVAL_MS) {
    showRateWarn('slow down...');
    return;
  }
  sendTimestamps = sendTimestamps.filter(t => now - t < RATE_WINDOW_MS);
  if (sendTimestamps.length >= RATE_MAX_IN_WINDOW) {
    const waitMs = RATE_WINDOW_MS - (now - sendTimestamps[0]);
    const secs = Math.max(1, Math.ceil(waitMs / 1000));
    showRateWarn('slow down... wait ' + secs + 's');
    return;
  }

  const room = currentRoom;
  const key  = roomKey;
  const reply = replyTarget;

  let textField = text;
  let replyField = reply ? reply.text : null;
  if (key) {
    try {
      textField = await encryptText(key, text);
      if (reply) replyField = await encryptText(key, reply.text);
    } catch (err) {
      console.warn('encrypt failed', err);
      return;
    }
  }
  // room changed while we were encrypting — drop it
  if (currentRoom !== room) return;

  // Server-side throttle: the rules only accept a message whose ts lands just
  // after a fresh users/<uid>/lastPost bump, and they cap bumps at one per
  // 500ms, so a direct SDK call can't outrun the limit the UI shows.
  //
  // It only works once database.rules.json is DEPLOYED. Against rules without
  // the lastPost node, `$other: {".validate": false}` rejects every bump — so
  // the first failure is read as "not deployed" and the gate switches itself
  // off rather than blocking every send forever. Once the gate is known good,
  // a later rejection is a real rate limit and does stop the send.
  if (rateGateEnabled) {
    try {
      await firebaseDb.ref('users/' + chatUid + '/lastPost')
        .set(firebase.database.ServerValue.TIMESTAMP);
      rateGateProven = true;
    } catch (err) {
      if (rateGateProven) {
        showRateWarn('slow down...');
        return;
      }
      rateGateEnabled = false;
      console.warn('[chat] rate gate off (' + describeDbError(err) +
        ') — sending without it; deploy database.rules.json to enable', err);
    }
  }
  if (currentRoom !== room) return;

  lastSendAt = now;
  sendTimestamps.push(now);
  hideRateWarn();

  const payload = {
    uid: chatUid,
    user: chatUsername,
    text: textField,
    ts: firebase.database.ServerValue.TIMESTAMP,
  };
  if (reply) {
    payload.replyTo = { id: reply.id, user: reply.user, text: replyField };
  }

  const sending = firebaseDb.ref('chats/' + room + '/messages').push(payload);
  chatMessageInput.value = '';
  clearReplyTarget();
  stopTyping();

  // never eat a message silently: put the text back and say what refused it
  sending.catch(err => {
    console.warn('send failed', err);
    if (!chatMessageInput.value) chatMessageInput.value = text;
    showRateWarn("couldn't send: " + describeDbError(err), 6000);
  });
});

function describeDbError(err) {
  const code = String((err && (err.code || err.message)) || 'unknown error');
  if (/permission.?denied/i.test(code)) return 'permission denied';
  if (/network|disconnect|offline/i.test(code)) return 'network error';
  return code.toLowerCase();
}
