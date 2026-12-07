// Entry point: decides which screen to show (gate, sign-in, unlock, chat) and wires the pieces together.
import { get, post, onUnauthorized, plainError } from './api.js';
import { loadIdentity, clearIdentity } from './keystore.js';
import { S, resetState, loadAll, startLive, stopLive, on } from './store.js';
import { h, clear } from './dom.js';
import { toast } from './ui.js';
import { showGate, showAuth, showUnlock } from './views/auth.js';
import { mountShell } from './views/chat.js';
import { mountCallUi } from './views/call.js';
import { tokenFromText, redeemLink } from './views/newconv.js';
import { hangup } from './calls.js';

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

async function handleContactLink() {
  const token = tokenFromText(location.hash);
  if (!token) return;
  history.replaceState(history.state, '', location.pathname + location.search);
  try {
    await redeemLink(token);
    toast('Request sent. The chat opens when they accept.');
  } catch (e) { toast(plainError(e), 'error'); }
}

async function start(ctx) {
  S.me = ctx.user;
  S.pub = ctx.pub;
  S.priv = ctx.priv;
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
  handleContactLink();
}

async function boot() {
  let st;
  try { st = await get('/api/state'); } catch (e) { showOffline(e); return; }
  if (!st.gate) { showGate(root, boot); return; }
  if (!st.user) { showAuth(root, { onSignedIn: start }); return; }
  const id = await loadIdentity();
  if (id && id.username === st.user.username && id.priv) { await start({ user: st.user, pub: id.pub, priv: id.priv }); return; }
  showUnlock(root, st.user.username, { onUnlocked: start, onSignOut: signOut });
}

onUnauthorized(() => restart('Your session ended. Please sign in again.'));
on('bye', () => restart('You were signed out on this device.'));

boot();
