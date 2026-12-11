// Entry point: decides which screen to show (sign-in, unlock, chat) and wires the pieces together.
import './viewport.js';
import { get, post, onUnauthorized, plainError, ApiError } from './api.js';
import { loadIdentity, clearIdentity } from './keystore.js';
import { S, resetState, loadAll, startLive, stopLive, on, acceptInvite, forgetDrafts } from './store.js';
import { h, clear } from './dom.js';
import { toast, infoDialog } from './ui.js';
import { showAuth, showUnlock, showBadInvite, claimDevice, showDeviceLinking, showBadDeviceLink } from './views/auth.js';
import { mountShell } from './views/chat.js';
import { mountCallUi } from './views/call.js';
import { redeemAndTell } from './views/newconv.js';
import { parseHash } from './views/connect.js';
import { hangup } from './calls.js';
import { openConv } from './router.js';
import { refreshPush } from './notify.js';
import { loadMyAvatar, wrapMissing } from './profile.js';
import { checkForUpdate } from './update.js';
import * as socketEvents from './ws.js';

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
  forgetDrafts();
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
let pendingConv = ''; // a chat to open, from a tapped notification

function readHash() {
  const { join, add, device, conv } = parseHash(location.hash);
  if (device) stripHash(); // the secret leaves the address bar (and the history entry) at once
  if (conv) { pendingConv = conv; stripHash(); }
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

/** Checks an invitation link with the server. Returns { code, inviter } or null after showing why it does not work. */
async function checkInvite(code) {
  try {
    const r = await post('/api/join', { code });
    const invite = { code, inviter: r.inviter || '' };
    keep(INVITE_KEY, JSON.stringify(invite));
    return invite;
  } catch (e) {
    forget(INVITE_KEY);
    if (e instanceof ApiError && e.code === 'bad_invite') showBadInvite(root, () => boot());
    else showOffline(e);
    return null;
  }
}

function rememberedInvite() {
  try { return JSON.parse(recall(INVITE_KEY) || 'null'); } catch (e) { return null; }
}

/** Signed in with an invitation link in hand: the chat starts (or the existing one opens), the link is used up. */
async function useInvite(invite) {
  forget(INVITE_KEY);
  try {
    const { conv, existed } = await acceptInvite(invite.code);
    openConv(conv.id);
    toast(existed ? 'You already chat with ' + conv.peer.username + '. Here is your conversation.' : 'You can chat with ' + conv.peer.username + ' now.');
  } catch (e) {
    const own = e instanceof ApiError && e.code === 'own_invite';
    await infoDialog({
      title: own ? 'This is your own link' : 'This invitation does not work any more',
      message: own ? 'Send it to the person you want to chat with. When they open it, your chat starts.' : plainError(e)
    });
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
  // A new account already used its invite: it has its chat, or (an operator's invite) nothing to accept.
  const invite = ctx.conversation || ctx.registered ? null : rememberedInvite();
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
  } else if (invite) {
    await useInvite(invite);
  } else if (pendingConv && S.convs.has(pendingConv)) {
    openConv(pendingConv);
  }
  pendingConv = '';
  refreshPush();
  loadMyAvatar().then(wrapMissing);
}

async function boot() {
  const { join, device } = readHash();
  if (join) stripHash();
  let st;
  try { st = await get('/api/state'); } catch (e) { showOffline(e); return; }
  checkForUpdate(true); // old code from a stale cache gets the Update bar (update.js)
  S.gifsServer = !!st.gifs; // GIF search is set up on this server (PROTOCOL.md 4.6)
  if (device) {
    const id = st.user ? await loadIdentity() : null;
    if (id && id.username === st.user.username && id.priv) toast('This device is already signed in as ' + st.user.username + '.');
    else { await openDevice(device); return; }
  }
  // One invitation link for everything (PROTOCOL.md 6): checked now, used once the person is signed in.
  let invite = rememberedInvite();
  if (join && st.user) { // signed in: the app stays, and any problem with the link is told in a message box
    invite = { code: join, inviter: '' };
    keep(INVITE_KEY, JSON.stringify(invite));
  } else if (join) {
    invite = await checkInvite(join);
    if (!invite) return;
  }
  if (!st.user) {
    if (invite) {
      showAuth(root, {
        mode: 'invite', invite, onSignedIn: start,
        notice: invite.inviter ? 'After you sign in, your chat with ' + invite.inviter + ' starts.' : ''
      });
      return;
    }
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
  const { join, add, device, conv } = parseHash(location.hash);
  if (join || add || device) restart();
  else if (conv) { stripHash(); if (S.convs.has(conv)) openConv(conv); }
});

// A notification tapped while Commu is already open: the service worker asks this page to open that chat.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    const conv = e.data && e.data.t === 'open' && typeof e.data.conv === 'string' ? e.data.conv : '';
    if (conv && S.me && S.convs.has(conv)) openConv(conv);
  });
}

// After a deploy the server restarts and the socket reconnects: a good moment to see if this app is out of date.
socketEvents.on('open', () => checkForUpdate(true));

onUnauthorized(() => restart('Your session ended. Please sign in again.'));
on('bye', () => restart('You were signed out on this device.'));

boot();
