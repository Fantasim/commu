// Entry point: decides which screen to show (gate, sign-in, unlock, chat) and wires the pieces together.
import { get, post, onUnauthorized, plainError, ApiError } from './api.js';
import { loadIdentity, clearIdentity } from './keystore.js';
import { S, resetState, loadAll, startLive, stopLive, on } from './store.js';
import { h, clear } from './dom.js';
import { toast } from './ui.js';
import { showGate, showAuth, showUnlock, showBadInvite, claimDevice, showDeviceLinking, showBadDeviceLink } from './views/auth.js';
import { mountShell } from './views/chat.js';
import { mountCallUi } from './views/call.js';
import { redeemAndTell } from './views/newconv.js';
import { parseHash } from './views/connect.js';
import { hangup } from './calls.js';
import { openConv } from './router.js';

const root = document.getElementById('root');
let shell = null;
let callUi = null;
let resetting = false;

function teardown() {
  hangup();
  if (shell) { shell.destroy(); shell = null; }
  if (callUi) { callUi(); callUi = null; }
  stopLive();
  resetState();
}

async function restart(message) {
  if (resetting) return;
  resetting = true;
  teardown();
  if (message) toast(message);
  try { await boot(); } finally { resetting = false; }
}

async function signOut() {
  try { await post('/api/logout'); } catch (e) { /* the session may already be gone */ }
  await clearIdentity();
  await restart();
}

async function lock() {
  await clearIdentity();
  await restart();
}

function showOffline(err) {
  clear(root).append(h('main', { class: 'auth' }, h('div', { class: 'auth-card stack-lg' },
    h('h1', { class: 'display small' }, 'Cannot reach Commu'),
    h('p', { class: 'lead' }, plainError(err)),
    h('button', { type: 'button', class: 'btn btn-primary', onclick: () => boot() }, 'Try again'))));
}

/* ---------- links: #join=CODE (invite) and #add=TOKEN (contact link) ---------- */

const INVITE_KEY = 'commu.invite';
const ADD_KEY = 'commu.add';
let pendingAdd = ''; // contact-link token, kept in memory (and for a reload) until we can redeem it

const keep = (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) { /* storage blocked */ } };
const recall = (k) => { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } };
const forget = (k) => { try { sessionStorage.removeItem(k); } catch (e) { /* nothing */ } };
const stripHash = () => { if (location.hash) history.replaceState(history.state, '', location.pathname + location.search); };

/** Reads the address bar once. Returns the invite code and the QR device secret, if any. */
function readHash() {
  const { join, add, device } = parseHash(location.hash);
  if (device) stripHash(); // the secret leaves the address bar (and the history entry) at once
  if (add) { pendingAdd = add; keep(ADD_KEY, add); stripHash(); }
  else if (!pendingAdd) pendingAdd = recall(ADD_KEY);
  return { join, device };
}

/** A QR code from another device of the account (PROTOCOL.md 3.1): sign this device in, no typing. */
async function openDevice(secret) {
  showDeviceLinking(root);
  let ctx;
  try {
    ctx = await claimDevice(secret);
  } catch (e) {
    showBadDeviceLink(root, plainError(e), () => boot());
    return;
  }
  forget(INVITE_KEY);
  await start(ctx);
  toast('This device is connected. Welcome, ' + ctx.user.username + '.');
}

/** Opens the "create your account" screen for an invite code. Returns true when it showed a screen. */
async function openInvite(code, fromLink) {
  try {
    const r = await post('/api/join', { code });
    stripHash();
    const invite = { code, inviter: r.inviter || '' };
    keep(INVITE_KEY, JSON.stringify(invite));
    showAuth(root, { mode: 'invite', invite, onSignedIn: start });
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.code === 'bad_invite') {
      stripHash();
      forget(INVITE_KEY);
      showBadInvite(root, () => boot());
      return true;
    }
    if (fromLink) { showOffline(e); return true; }
    return false; // a remembered invite we could not check: fall back to the normal door
  }
}

async function redeemPending() {
  if (!pendingAdd) return;
  const token = pendingAdd;
  pendingAdd = '';
  forget(ADD_KEY);
  await redeemAndTell(token);
}

async function start(ctx) {
  S.me = ctx.user;
  S.pub = ctx.pub;
  S.priv = ctx.priv;
  forget(INVITE_KEY);
  try {
    await loadAll();
  } catch (e) {
    if (e && e.status === 401) return; // the unauthorized hook already restarted us
    showOffline(e);
    return;
  }
  history.replaceState({ name: 'chat', conv: null }, '', location.href);
  S.route = { name: 'chat', conv: null };
  shell = mountShell(root, { onLock: lock, onSignOut: signOut });
  callUi = mountCallUi();
  startLive();
  redeemPending();
  // Joined through a member's invite: the chat with them is ready, open it (Back returns to the list).
  if (ctx.conversation && S.convs.has(ctx.conversation.id)) {
    openConv(ctx.conversation.id);
    toast('You\'re in. Say hello to ' + ctx.conversation.peer.username + '.');
  }
}

async function boot() {
  const { join, device } = readHash();
  let st;
  try { st = await get('/api/state'); } catch (e) { showOffline(e); return; }
  if (device) {
    const id = st.user ? await loadIdentity() : null;
    if (id && id.username === st.user.username && id.priv) toast('This device is already signed in as ' + st.user.username + '.');
    else { await openDevice(device); return; }
  }
  if (!st.user) {
    let remembered = '';
    try { remembered = (JSON.parse(recall(INVITE_KEY) || 'null') || {}).code || ''; } catch (e) { remembered = ''; }
    const code = join || remembered;
    if (code && await openInvite(code, !!join)) return;
  } else {
    forget(INVITE_KEY);
    if (join) { stripHash(); toast('You already have an account here, so you do not need that invite link.'); }
  }
  if (!st.gate) { showGate(root, boot); return; }
  if (!st.user) {
    showAuth(root, {
      onSignedIn: start,
      notice: pendingAdd ? 'After you sign in, we will send your request to the person who shared the link with you.' : ''
    });
    return;
  }
  const id = await loadIdentity();
  if (id && id.username === st.user.username && id.priv) { await start({ user: st.user, pub: id.pub, priv: id.priv }); return; }
  showUnlock(root, st.user.username, { onUnlocked: start, onSignOut: signOut });
}

// A link pasted into a tab that is already open only changes the part after #, so the page does not reload by itself.
addEventListener('hashchange', () => {
  const { join, add, device } = parseHash(location.hash);
  if (join || add || device) restart();
});

onUnauthorized(() => restart('Your session ended. Please sign in again.'));
on('bye', () => restart('You were signed out on this device.'));

boot();
