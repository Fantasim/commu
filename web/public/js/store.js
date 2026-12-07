// Application state, decryption, live updates. Plaintext lives only in memory here.
import * as C from './crypto.js';
import { get, post, del, plainError } from './api.js';
import * as socket from './ws.js';
import { toast } from './ui.js';

export const S = {
  me: null,            // { id, username }
  pub: null,           // own public key (b64u)
  priv: null,          // own ECDH private CryptoKey (non-extractable)
  convs: new Map(),    // id -> conversation (+ preview)
  recs: new Map(),     // id -> { list, pending, loaded, more, loading }
  keys: new Map(),     // conversation key promises
  requests: { incoming: [], outgoing: [] },
  online: new Set(),
  route: { name: 'chat', conv: null },
  viewing: null,       // conversation id currently on screen (thread or in-call chat)
  welcome: null        // { connect } right after sign-up with a member's invite link
};

const bus = new EventTarget();
export const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));
export function on(type, fn) {
  const f = (e) => fn(e.detail);
  bus.addEventListener(type, f);
  return () => bus.removeEventListener(type, f);
}

export function resetState() {
  S.me = S.pub = S.priv = null;
  S.convs.clear(); S.recs.clear(); S.keys.clear(); S.online.clear();
  S.requests = { incoming: [], outgoing: [] };
  S.route = { name: 'chat', conv: null };
  S.viewing = null;
  S.welcome = null;
  document.title = 'Commu';
}

/* ---------- keys and decryption ---------- */

export function getConvKey(conv) {
  const id = conv.id + '|' + conv.peer.pub;
  if (!S.keys.has(id)) {
    const p = C.deriveConvKey(S.priv, conv.peer.pub, conv.id);
    p.catch(() => S.keys.delete(id));
    S.keys.set(id, p);
  }
  return S.keys.get(id);
}

async function decorate(conv, m) {
  if (m.kind === 'clear') return { ...m, text: '' };
  try {
    const key = await getConvKey(conv);
    const obj = await C.decryptMessage(key, conv.id, m.sender, { iv: m.iv, ct: m.ct });
    const text = obj && obj.t === 'text' ? String(obj.body) : 'This kind of message is not supported yet.';
    return { ...m, text };
  } catch (e) {
    return { ...m, text: '', bad: true };
  }
}

export function previewOf(m) {
  if (!m) return '';
  if (m.kind === 'clear') return 'History cleared';
  if (m.bad) return 'Message could not be opened';
  const who = m.sender === S.me.username ? 'You: ' : '';
  return who + m.text.replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function rec(convId) {
  if (!S.recs.has(convId)) S.recs.set(convId, { list: [], pending: [], loaded: false, more: false, loading: false });
  return S.recs.get(convId);
}

export function messagesOf(convId) {
  const r = rec(convId);
  return r.list.concat(r.pending);
}

function insert(r, m) {
  if (r.list.some((x) => x.id === m.id)) return false;
  r.list.push(m);
  r.list.sort((a, b) => Number(a.id) - Number(b.id));
  return true;
}

function setLast(conv, m) {
  if (!conv.last || Number(m.id) >= Number(conv.last.id)) {
    conv.last = { id: m.id, sender: m.sender, kind: m.kind, iv: m.iv, ct: m.ct, at: m.at };
    conv.preview = previewOf(m);
    conv.lastAt = m.at;
  }
}

export function convsSorted() {
  return [...S.convs.values()].sort((a, b) => (b.lastAt || b.created_at || 0) - (a.lastAt || a.created_at || 0));
}

export function totalUnread() {
  let n = 0;
  for (const c of S.convs.values()) n += c.unread || 0;
  return n;
}

function updateTitle() {
  const n = totalUnread();
  document.title = n ? '(' + n + ') Commu' : 'Commu';
}

async function adopt(c) {
  const conv = Object.assign(S.convs.get(c.id) || {}, c);
  S.convs.set(c.id, conv);
  rememberPeer(conv);
  if (c.last) {
    const m = await decorate(conv, c.last);
    conv.preview = previewOf(m);
    conv.lastAt = c.last.at;
  } else {
    conv.preview = '';
    conv.lastAt = 0;
  }
  return conv;
}

export async function loadAll() {
  const [convs, reqs] = await Promise.all([get('/api/conversations'), get('/api/requests')]);
  await Promise.all(convs.map(adopt));
  const ids = new Set(convs.map((c) => c.id));
  for (const id of [...S.convs.keys()]) if (!ids.has(id)) S.convs.delete(id);
  S.requests = reqs;
  updateTitle();
  emit('convs');
  emit('requests');
}

export async function refreshRequests() {
  S.requests = await get('/api/requests');
  emit('requests');
}

/* ---------- messages ---------- */

const PAGE = 50;

export async function loadMessages(convId, older = false) {
  const conv = S.convs.get(convId);
  if (!conv) return;
  const r = rec(convId);
  if (r.loading) return;
  r.loading = true;
  emit('conv:' + convId, { type: 'loading' });
  try {
    const q = older && r.list.length ? '?before=' + r.list[0].id + '&limit=' + PAGE : '?limit=' + PAGE;
    const arr = await get('/api/conversations/' + convId + '/messages' + q);
    const dec = await Promise.all(arr.map((m) => decorate(conv, m)));
    for (const m of dec) insert(r, m);
    if (!older || arr.length) r.more = arr.length >= PAGE;
    r.loaded = true;
    const last = r.list[r.list.length - 1];
    if (last) setLast(conv, last);
  } finally {
    r.loading = false;
    emit('conv:' + convId, { type: 'messages', older });
    emit('convs');
  }
}

let tmpSeq = 0;

export async function sendText(convId, text, retryOf) {
  const conv = S.convs.get(convId);
  if (!conv) return;
  const r = rec(convId);
  if (retryOf) r.pending = r.pending.filter((p) => p !== retryOf);
  const tmp = { id: 'tmp' + (++tmpSeq), sender: S.me.username, kind: 'msg', text, at: Date.now(), pending: true };
  r.pending.push(tmp);
  emit('conv:' + convId, { type: 'messages', sent: true });
  try {
    const key = await getConvKey(conv);
    const env = await C.encryptMessage(key, convId, S.me.username, { t: 'text', body: text });
    const res = await post('/api/conversations/' + convId + '/messages', env);
    r.pending = r.pending.filter((p) => p !== tmp);
    const m = { id: res.id, sender: S.me.username, kind: 'msg', iv: env.iv, ct: env.ct, at: res.at, text };
    insert(r, m);
    setLast(conv, m);
  } catch (e) {
    tmp.pending = false;
    tmp.failed = true;
    tmp.error = plainError(e);
  }
  emit('conv:' + convId, { type: 'messages', sent: true });
  emit('convs');
}

export function discardFailed(convId, tmp) {
  const r = rec(convId);
  r.pending = r.pending.filter((p) => p !== tmp);
  emit('conv:' + convId, { type: 'messages' });
}

export async function markRead(convId) {
  const conv = S.convs.get(convId);
  if (!conv) return;
  const lastId = [...rec(convId).list].reverse().find((m) => m.kind === 'msg')?.id ?? conv.last?.id;
  const had = conv.unread || 0;
  conv.unread = 0;
  updateTitle();
  emit('convs');
  if (!had || lastId === undefined || conv._readUpto === lastId) return;
  conv._readUpto = lastId;
  try { await post('/api/conversations/' + convId + '/read', { upto: lastId }); } catch (e) { conv._readUpto = null; }
}

export async function clearConversation(convId) {
  await post('/api/conversations/' + convId + '/clear');
  await loadMessagesFresh(convId);
}

async function loadMessagesFresh(convId) {
  const r = rec(convId);
  r.list = []; r.pending = []; r.loaded = false; r.more = false;
  await loadMessages(convId);
}

export async function clearAll() {
  await post('/api/clear-all');
  for (const id of S.convs.keys()) { const r = rec(id); r.list = []; r.pending = []; r.loaded = false; }
  await loadAll();
}

export function isViewing(convId) {
  return S.viewing === convId && !document.hidden;
}

/* ---------- peer verification (localStorage) ---------- */

const peerKey = (u) => 'commu.peer.' + u;

function peerRec(username) {
  try { return JSON.parse(localStorage.getItem(peerKey(username)) || 'null'); } catch (e) { return null; }
}

function savePeer(username, v) {
  try { localStorage.setItem(peerKey(username), JSON.stringify(v)); } catch (e) { /* storage blocked */ }
}

/** First time we see a peer's public key we remember it; a later difference is a warning. */
export function rememberPeer(conv) {
  const r = peerRec(conv.peer.username) || {};
  if (!r.pub) { r.pub = conv.peer.pub; savePeer(conv.peer.username, r); }
}

/** 'verified' | 'unverified' | 'changed' */
export function peerStatus(conv) {
  const r = peerRec(conv.peer.username);
  if (!r) return 'unverified';
  if (r.verifiedPub === conv.peer.pub) return 'verified';
  if ((r.verifiedPub && r.verifiedPub !== conv.peer.pub) || (r.pub && r.pub !== conv.peer.pub)) return 'changed';
  return 'unverified';
}

export function markVerified(conv) {
  savePeer(conv.peer.username, { pub: conv.peer.pub, verifiedPub: conv.peer.pub });
  emit('conv:' + conv.id, { type: 'verify' });
  emit('convs');
}

/* ---------- requests ---------- */

export async function sendRequest(username) {
  await post('/api/requests', { username });
  await refreshRequests();
}

export async function declineRequest(id) {
  await post('/api/requests/' + id + '/decline');
  await refreshRequests();
}

export async function cancelRequest(id) {
  await del('/api/requests/' + id);
  await refreshRequests();
}

export async function acceptRequest(id) {
  const conv = await post('/api/requests/' + id + '/accept');
  await adopt(conv);
  await refreshRequests();
  emit('convs');
  return S.convs.get(conv.id);
}

/* ---------- live events ---------- */

async function ensureConv(id) {
  if (S.convs.has(id)) return S.convs.get(id);
  await loadAll();
  return S.convs.get(id);
}

async function onMsg(ev) {
  const conv = await ensureConv(ev.conv);
  if (!conv) return;
  const m = await decorate(conv, ev.message);
  const r = rec(conv.id);
  const mine = m.sender === S.me.username;
  // The server echoes our own messages to every socket, this tab included. If the echo beats the POST answer,
  // drop the matching "sending" bubble so it is not shown twice.
  if (mine) {
    const i = r.pending.findIndex((p) => p.pending && p.text === m.text);
    if (i >= 0) r.pending.splice(i, 1);
  }
  const fresh = r.loaded ? insert(r, m) : !r.list.some((x) => x.id === m.id);
  setLast(conv, m);
  if (!mine && fresh) {
    if (isViewing(conv.id)) { emit('conv:' + conv.id, { type: 'messages', incoming: true }); markRead(conv.id); return; }
    conv.unread = (conv.unread || 0) + 1;
  }
  updateTitle();
  emit('conv:' + conv.id, { type: 'messages', incoming: !mine });
  emit('convs');
}

async function onClear(ev) {
  const conv = await ensureConv(ev.conv);
  if (!conv) return;
  const m = await decorate(conv, ev.message);
  const r = rec(conv.id);
  r.list = [m]; r.pending = []; r.more = false; r.loaded = true;
  conv.last = null;
  setLast(conv, m);
  conv.unread = 0;
  updateTitle();
  if (ev.by !== S.me.username) toast(ev.by + ' cleared your conversation.');
  emit('conv:' + conv.id, { type: 'messages' });
  emit('convs');
}

async function resync() {
  try {
    await loadAll();
    for (const [id, r] of S.recs) {
      if (r.loaded && S.viewing === id) { r.list = []; r.loaded = false; await loadMessages(id); }
    }
  } catch (e) { /* the next reconnect tries again */ }
}

export function startLive() {
  socket.on('open', () => { emit('socket', true); resync(); });
  socket.on('close', () => emit('socket', false));
  socket.on('message', async (ev) => {
    try {
      switch (ev.t) {
        case 'msg': await onMsg(ev); break;
        case 'clear': await onClear(ev); break;
        case 'request':
          await refreshRequests();
          toast(ev.username + ' would like to chat with you.');
          break;
        case 'request.accepted': {
          if (ev.conversation) await adopt(ev.conversation);
          await refreshRequests();
          emit('convs');
          toast((ev.conversation ? ev.conversation.peer.username : 'Your contact') + ' accepted your request.');
          break;
        }
        case 'presence':
          if (ev.online) S.online.add(ev.username); else S.online.delete(ev.username);
          emit('presence');
          break;
        case 'bye': emit('bye', ev.reason); break;
        default:
          if (typeof ev.t === 'string' && ev.t.startsWith('call.')) emit('call', ev);
      }
    } catch (e) { console.error('event', ev.t, e); }
  });
  socket.connect();
}

export function stopLive() { socket.disconnect(); }

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && S.viewing) markRead(S.viewing);
});
