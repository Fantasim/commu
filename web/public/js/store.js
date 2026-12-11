// Application state, decryption, live updates. Plaintext lives only in memory here.
import * as C from './crypto.js';
import { get, post, put, del, plainError } from './api.js';
import { fetchGifVideo } from './fun.js';
import * as socket from './ws.js';
import { toast } from './ui.js';
import { play } from './sounds.js';
import { uploadBlob } from './attach.js';
import { preparePhoto, prepareVideo, prepareThumb, isVideoFile, MAX_ITEMS } from './media.js';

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
  myAvatar: null,      // { id, key } of my profile picture (PROTOCOL.md 4.3)
  typing: new Map(),   // conversation id -> timer: the peer is typing right now
  quotes: new Map(),   // conv id + '|' + message id -> Promise of the message a reply quotes (null once deleted)
  drafts: new Map(),   // conversation id -> { text, reply? }: unsent text, sealed in localStorage (PROTOCOL.md 4)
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
  S.myAvatar = null;
  for (const t of S.typing.values()) clearTimeout(t);
  S.typing.clear();
  S.quotes.clear();
  S.drafts.clear();
  draftKeyP = null;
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

/* ---------- message payloads (PROTOCOL.md 4): checked, because they come from the other person ---------- */

const ATT_ID = /^[A-Za-z0-9_-]{24}$/;
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (Number.isFinite(v) && v > 0 && v < 1e9 ? Math.round(v) : 0);

function cleanRef(a) {
  if (!a || typeof a !== 'object' || !ATT_ID.test(a.id) || typeof a.key !== 'string' || a.key.length !== 43) return null;
  return { id: a.id, key: a.key, mime: str(a.mime, 40), size: num(a.size), w: num(a.w), h: num(a.h), dur: num(a.dur) };
}

function safeUrl(u) {
  try {
    const x = new URL(String(u));
    return x.protocol === 'http:' || x.protocol === 'https:' ? x.href : '';
  } catch (e) { return ''; }
}

/** -> { type: 'text'|'media'|'code'|'unknown', text, reply?, ... } */
export function readPayload(obj) {
  const out = readBody(obj);
  const rid = obj && obj.reply && typeof obj.reply === 'object' ? num(obj.reply.id) : 0;
  if (rid && out.type !== 'unknown') out.reply = rid;
  return out;
}

function readBody(obj) {
  if (!obj || typeof obj !== 'object') return { type: 'unknown', text: '' };
  if (obj.t === 'text') {
    const out = { type: 'text', text: str(obj.body, 40000) };
    const p = obj.preview;
    const url = p && safeUrl(p.url);
    if (url) {
      out.preview = {
        url, title: str(p.title, 200), desc: str(p.desc, 300), site: str(p.site, 80), img: cleanRef(p.img),
        kind: ['video', 'post'].includes(p.kind) ? p.kind : 'link', large: p.large === true,
        author: str(p.author, 100), handle: str(p.handle, 60), text: str(p.text, 1000), date: str(p.date, 40),
        imgs: Array.isArray(p.imgs) ? p.imgs.slice(0, 3).map(cleanRef).filter(Boolean) : [],
        embed: p.embed && p.embed.p === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(p.embed.id) ? { p: 'youtube', id: p.embed.id } : null
      };
    }
    return out;
  }
  if (obj.t === 'media' && Array.isArray(obj.items)) {
    const items = obj.items.slice(0, MAX_ITEMS).map((it) => {
      const ref = cleanRef(it);
      if (!ref) return null;
      ref.kind = /^video\//.test(ref.mime) ? 'video' : 'image';
      ref.thumb = cleanRef(it.thumb);
      return ref;
    }).filter(Boolean);
    return { type: 'media', text: str(obj.body, 4000), items };
  }
  if (obj.t === 'code') return { type: 'code', text: str(obj.body, 40000), lang: str(obj.lang, 20) };
  if (obj.t === 'sticker') {
    const id = typeof obj.id === 'string' && /^[a-z0-9-]{1,40}$/.test(obj.id) ? obj.id : '';
    return id ? { type: 'sticker', text: '', sticker: id } : { type: 'unknown', text: '' };
  }
  if (obj.t === 'gif' && obj.item) {
    const item = cleanRef(obj.item);
    if (!item || item.mime !== 'video/mp4') return { type: 'unknown', text: '' };
    return { type: 'gif', text: '', item, title: str(obj.title, 80) };
  }
  if (obj.t === 'voice' && obj.item) {
    const item = cleanRef(obj.item);
    if (!item || !/^audio\/(webm|ogg|mp4)$/.test(item.mime)) return { type: 'unknown', text: '' };
    const peaks = Array.isArray(obj.item.peaks) ? obj.item.peaks.slice(0, 48).map((v) => Math.max(0, Math.min(31, Math.round(Number(v) || 0)))) : [];
    return { type: 'voice', text: '', item: { ...item, peaks } };
  }
  return { type: 'unknown', text: '' };
}

async function decorate(conv, m) {
  if (m.kind === 'clear') return { ...m, text: '' };
  let out;
  try {
    const key = await getConvKey(conv);
    const obj = await C.decryptMessage(key, conv.id, m.sender, { iv: m.iv, ct: m.ct });
    out = { ...m, ...readPayload(obj) };
  } catch (e) {
    out = { ...m, text: '', bad: true };
  }
  // Reactions: an edit event carries none, so leave them out there (applyEdit keeps the ones shown).
  if (Array.isArray(m.reactions)) out.reactions = await readReactions(conv, m.id, m.reactions);
  else if (!('reactions' in m)) out.reactions = [];
  return out;
}

async function readReactions(conv, msgId, list) {
  const key = await getConvKey(conv);
  const out = [];
  for (const r of list.slice(0, 8)) {
    if (!r || typeof r.user !== 'string') continue;
    try {
      const e = await C.decryptReaction(key, conv.id, msgId, r.user, { iv: r.iv, ct: r.ct });
      if (e) out.push({ user: r.user, e });
    } catch (e) { /* a reaction that does not open is not shown */ }
  }
  return out;
}

function mediaWords(items) {
  const photos = items.filter((i) => i.kind === 'image').length;
  const videos = items.length - photos;
  const part = (n, one, many) => (n === 1 ? one : n + ' ' + many);
  if (photos && videos) return part(photos, 'Photo', 'photos') + ' and ' + part(videos, 'video', 'videos');
  return videos ? part(videos, 'Video', 'videos') : part(photos, 'Photo', 'photos');
}

export function previewOf(m) {
  if (!m) return '';
  if (m.kind === 'clear') return 'History cleared';
  if (m.bad) return 'Message could not be opened';
  const who = m.sender === S.me.username ? 'You: ' : '';
  let what = (m.text || '').replace(/\s+/g, ' ').trim();
  if (m.type === 'media') what = mediaWords(m.items || []) + (what ? ': ' + what : '');
  else if (m.type === 'code') what = 'Code' + (m.lang ? ' (' + m.lang + ')' : '');
  else if (m.type === 'sticker') what = 'Sticker';
  else if (m.type === 'gif') what = 'GIF';
  else if (m.type === 'voice') what = 'Voice message' + (m.item && m.item.dur ? ' ' + Math.floor(m.item.dur / 60) + ':' + String(m.item.dur % 60).padStart(2, '0') : '');
  else if (m.type === 'unknown') what = 'A message this app cannot show yet';
  return who + what.slice(0, 80);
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

/* ---------- delivery and read receipts (the ticks) ---------- */

const isPeerMsg = (m) => m && m.kind === 'msg' && m.sender !== S.me.username && typeof m.id === 'number';

/** Tells the server (and so the peer) that this device now holds the peer's messages up to id. */
function ackDelivered(conv, id) {
  if (!(id > (conv._deliveredSent || 0))) return;
  conv._deliveredSent = id;
  post('/api/conversations/' + conv.id + '/delivered', { upto: id }).catch(() => { conv._deliveredSent = 0; });
}

/** 'sent' | 'delivered' | 'read' for one of my own stored messages. */
export function tickOf(conv, m) {
  if (m.id <= (conv.peerRead || 0)) return 'read';
  if (m.id <= (conv.peerDelivered || 0)) return 'delivered';
  return 'sent';
}

function newestMine(convId) {
  const list = rec(convId).list;
  for (let i = list.length - 1; i >= 0; i--) if (list[i].kind === 'msg' && list[i].sender === S.me.username) return list[i].id;
  const conv = S.convs.get(convId);
  return conv && conv.last && conv.last.sender === S.me.username ? conv.last.id : 0;
}

function onReceipt(ev) {
  const conv = S.convs.get(ev.conv);
  if (!conv) return;
  const before = { d: conv.peerDelivered || 0, r: conv.peerRead || 0 };
  conv.peerDelivered = Math.max(before.d, Number(ev.delivered) || 0);
  conv.peerRead = Math.max(before.r, Number(ev.read) || 0);
  const mine = newestMine(conv.id);
  if (isViewing(conv.id) && mine) {
    if (conv.peerRead >= mine && before.r < mine) play('read');
    else if (conv.peerDelivered >= mine && before.d < mine) play('delivered');
  }
  emit('conv:' + conv.id, { type: 'receipt' });
  emit('convs');
}

async function adopt(c) {
  const conv = Object.assign(S.convs.get(c.id) || {}, c);
  conv.peerDelivered = Math.max(conv.peerDelivered || 0, c.peer_delivered || 0);
  conv.peerRead = Math.max(conv.peerRead || 0, c.peer_read || 0);
  S.convs.set(c.id, conv);
  rememberPeer(conv);
  if (isPeerMsg(c.last)) ackDelivered(conv, c.last.id);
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
  await loadDrafts();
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
    const lastPeer = [...dec].reverse().find(isPeerMsg);
    if (lastPeer) ackDelivered(conv, lastPeer.id);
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

/**
 * Turns a draft into the encrypted payload, uploading files first.
 * draft: { kind: 'text', text, preview? } | { kind: 'code', lang, text } | { kind: 'media', files: [File], text }
 */
async function buildPayload(convId, draft, tmp, update) {
  const att = [];
  const up = async (blob, label, base, span) => {
    const ref = await uploadBlob(convId, blob, (p) => update(label, base + p * span));
    att.push(ref.id);
    return ref;
  };
  if (draft.kind === 'code') return { obj: { t: 'code', lang: draft.lang || 'plaintext', body: draft.text }, att };
  if (draft.kind === 'sticker') return { obj: { t: 'sticker', id: draft.id }, att };
  if (draft.kind === 'gif') {
    const ref = await up(await fetchGifVideo(draft.gifId), 'Sending...', 0, 1);
    const obj = { t: 'gif', item: { id: ref.id, key: ref.key, mime: 'video/mp4', size: ref.size, w: draft.w, h: draft.h } };
    if (draft.title) obj.title = draft.title;
    return { obj, att };
  }
  if (draft.kind === 'voice') {
    const ref = await up(draft.blob, 'Sending...', 0, 1);
    return { obj: { t: 'voice', item: { id: ref.id, key: ref.key, mime: draft.mime, size: ref.size, dur: draft.dur, peaks: draft.peaks } }, att };
  }
  if (draft.kind === 'text') {
    const obj = { t: 'text', body: draft.text };
    const p = draft.preview;
    if (p && p.url) {
      obj.preview = { url: p.url, title: p.title || '', desc: p.desc || '', site: p.site || '', kind: p.kind || 'link' };
      for (const k of ['author', 'handle', 'text', 'date']) if (p[k]) obj.preview[k] = p[k];
      if (p.large) obj.preview.large = true;
      if (p.embed) obj.preview.embed = { p: 'youtube', id: p.embed.id };
      // Pictures are redrawn here (never sent as they came from the web), encrypted and uploaded like photos.
      const pics = [p.image, ...(p.extra || [])].filter(Boolean).slice(0, 4);
      const refs = [];
      for (let i = 0; i < pics.length; i++) {
        try {
          const t = await prepareThumb(pics[i], p.large || i > 0 ? 1000 : 600);
          const ref = await up(t.blob, 'Sending...', i / pics.length, 1 / pics.length);
          refs.push({ id: ref.id, key: ref.key, mime: t.mime, w: t.w, h: t.h, main: i === 0 });
        } catch (e) { /* that picture is left out */ }
      }
      const main = refs.find((r) => r.main);
      if (main) { delete main.main; obj.preview.img = main; }
      const more = refs.filter((r) => r.main === false).map((r) => { delete r.main; return r; });
      if (more.length) obj.preview.imgs = more;
      if (!main) delete obj.preview.large;
    }
    return { obj, att };
  }
  const items = [];
  const n = draft.files.length;
  for (let i = 0; i < n; i++) {
    const f = draft.files[i];
    const label = n > 1 ? ' (' + (i + 1) + ' of ' + n + ')' : '';
    let prep;
    if (isVideoFile(f)) {
      update('Getting the video ready' + label + '...', i / n);
      prep = await prepareVideo(f, (phase, p) => update('Making the video smaller' + label + '... keep this screen open', (i + p * 0.7) / n));
    } else {
      update('Getting the photo ready' + label + '...', i / n);
      prep = await preparePhoto(f);
    }
    const thumb = await up(prep.thumb.blob, 'Sending' + label + '...', (i + 0.7) / n, 0.05 / n);
    const full = await up(prep.blob, 'Sending' + label + '...', (i + 0.75) / n, 0.25 / n);
    items.push({
      id: full.id, key: full.key, mime: prep.mime, size: full.size, w: prep.w, h: prep.h, dur: prep.dur || undefined,
      thumb: { id: thumb.id, key: thumb.key, mime: prep.thumb.mime, w: prep.thumb.w, h: prep.thumb.h }
    });
  }
  const obj = { t: 'media', items };
  if (draft.text) obj.body = draft.text;
  return { obj, att };
}

// The composer of a conversation, while it is answering a message: whatever is sent next (text, photo, voice, sticker,
// GIF, code) becomes the reply, and the composer forgets it.
const replyTakers = new Map();
export function setReplyTaker(convId, fn) {
  if (fn) replyTakers.set(convId, fn); else replyTakers.delete(convId);
}

/** Sends any draft. A "sending" bubble shows progress; on failure it offers Try again (the draft is kept). */
export async function sendDraft(convId, draft, retryOf) {
  const conv = S.convs.get(convId);
  if (!conv) return;
  if (!retryOf && draft.reply === undefined) {
    const take = replyTakers.get(convId);
    draft.reply = (take && take()) || 0;
  }
  const r = rec(convId);
  if (retryOf) r.pending = r.pending.filter((p) => p !== retryOf);
  const shown = draft.kind === 'media'
    ? { type: 'media', items: [], count: draft.files.length, text: draft.text || '' }
    : draft.kind === 'voice' ? { type: 'voice', text: '', sending: true, item: { dur: draft.dur, peaks: draft.peaks } }
      : draft.kind === 'sticker' ? { type: 'sticker', text: '', sticker: draft.id }
      : draft.kind === 'gif' ? { type: 'gif', text: '', item: { w: draft.w, h: draft.h }, localUrl: draft.previewUrl || '' }
      : draft.kind === 'code' ? { type: 'code', lang: draft.lang, text: draft.text } : { type: 'text', text: draft.text };
  if (draft.reply) shown.reply = draft.reply;
  const tmp = { id: 'tmp' + (++tmpSeq), sender: S.me.username, kind: 'msg', at: Date.now(), pending: true, draft, ...shown };
  r.pending.push(tmp);
  emit('conv:' + convId, { type: 'messages', sent: true });
  let lastEmit = 0;
  const update = (label, p) => {
    tmp.status = label;
    tmp.progress = p;
    const now = Date.now();
    if (now - lastEmit > 250) { lastEmit = now; emit('conv:' + convId, { type: 'progress', tmp }); }
  };
  try {
    const { obj, att } = await buildPayload(convId, draft, tmp, update);
    if (draft.reply) obj.reply = { id: draft.reply };
    const key = await getConvKey(conv);
    const env = await C.encryptMessage(key, convId, S.me.username, obj);
    tmp.ct = env.ct; // lets the live echo of this very message replace the bubble
    const res = await post('/api/conversations/' + convId + '/messages', att.length ? { ...env, att } : env);
    r.pending = r.pending.filter((p) => p !== tmp);
    const m = { id: res.id, sender: S.me.username, kind: 'msg', iv: env.iv, ct: env.ct, at: res.at, reactions: [], ...readPayload(obj) };
    insert(r, m);
    setLast(conv, m);
    play(draft.kind === 'sticker' || draft.kind === 'gif' ? 'sticker' : 'sent');
  } catch (e) {
    tmp.pending = false;
    tmp.failed = true;
    tmp.error = e && e.message === 'video_too_big' ? 'This video is too long to send (over 100 MB). Try a shorter one.'
      : e && /cannot_read/.test(e.message || '') ? 'This file could not be opened. Is it a photo or a video?' : plainError(e);
  }
  emit('conv:' + convId, { type: 'messages', sent: true });
  emit('convs');
}

export const sendText = (convId, text) => sendDraft(convId, { kind: 'text', text });

export function retrySend(convId, tmp) {
  return sendDraft(convId, tmp.draft, tmp);
}

/* ---------- editing (PROTOCOL.md 4): text and code, by the sender, within 48 hours ---------- */

export const EDIT_WINDOW_MS = 48 * 3600 * 1000;
export const canEdit = (m) => m && m.kind === 'msg' && !m.bad && m.sender === S.me.username && typeof m.id === 'number' &&
  (m.type === 'text' || m.type === 'code') && Date.now() - m.at < EDIT_WINDOW_MS;

/** Replaces a message of mine with new text: encrypted exactly like a new message, same id. */
export async function editMessage(convId, m, newText) {
  const conv = S.convs.get(convId);
  if (!conv) return;
  let obj;
  if (m.type === 'code') obj = { t: 'code', lang: m.lang || 'plaintext', body: newText };
  else {
    obj = { t: 'text', body: newText };
    const url = (newText.match(/\bhttps?:\/\/[^\s<>"'`]+/i) || [''])[0].replace(/[.,;:!?)\]}'"]+$/, '');
    if (m.preview && url && m.preview.url === url) { // the same link: keep its card
      const p = { ...m.preview };
      obj.preview = { url: p.url, title: p.title, desc: p.desc, site: p.site, kind: p.kind };
      for (const k of ['author', 'handle', 'text', 'date']) if (p[k]) obj.preview[k] = p[k];
      if (p.large) obj.preview.large = true;
      if (p.img) obj.preview.img = p.img;
      if (p.imgs && p.imgs.length) obj.preview.imgs = p.imgs;
      if (p.embed) obj.preview.embed = p.embed;
    }
  }
  if (m.reply) obj.reply = { id: m.reply };
  const key = await getConvKey(conv);
  const env = await C.encryptMessage(key, convId, S.me.username, obj);
  const res = await put('/api/conversations/' + convId + '/messages/' + m.id, env);
  applyEdit(conv, { ...res, ...readPayload(obj) });
}

function applyEdit(conv, m) {
  const r = rec(conv.id);
  const i = r.list.findIndex((x) => x.id === m.id);
  if (i >= 0) r.list[i] = { ...r.list[i], ...m, reactions: r.list[i].reactions, saved: r.list[i].saved };
  S.quotes.delete(conv.id + '|' + m.id);
  if (conv.last && conv.last.id === m.id) { conv.last = { ...conv.last, iv: m.iv, ct: m.ct }; conv.preview = previewOf(m); }
  emit('conv:' + conv.id, { type: 'messages', edited: m.id });
  emit('convs');
}

async function onEdit(ev) {
  const conv = S.convs.get(ev.conv);
  if (!conv || !ev.message) return;
  applyEdit(conv, await decorate(conv, ev.message));
}

export function discardFailed(convId, tmp) {
  const r = rec(convId);
  r.pending = r.pending.filter((p) => p !== tmp);
  emit('conv:' + convId, { type: 'messages' });
}

/* ---------- replies, reactions, deleting, saved messages (PROTOCOL.md 4) ---------- */

export const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

function findMsg(convId, id) {
  return rec(convId).list.find((x) => x.id === id) || null;
}

function patchMsg(convId, id, fn) {
  const r = rec(convId);
  const i = r.list.findIndex((x) => x.id === id);
  if (i < 0) return false;
  r.list[i] = fn(r.list[i]);
  return true;
}

/** The message a reply quotes: from the loaded list, else fetched once. Resolves to null when it was deleted. */
export function quoteOf(convId, id) {
  const here = findMsg(convId, id);
  if (here) return Promise.resolve(here);
  const k = convId + '|' + id;
  if (!S.quotes.has(k)) {
    const conv = S.convs.get(convId);
    const p = !conv ? Promise.resolve(null) : get('/api/conversations/' + convId + '/messages/' + id)
      .then((m) => decorate(conv, m))
      .catch((e) => { if (!(e && e.status === 404)) S.quotes.delete(k); return null; });
    S.quotes.set(k, p);
  }
  return S.quotes.get(k);
}

/** Loads older pages until message id is in the list. -> true when it is there. */
export async function loadUntil(convId, id) {
  const r = rec(convId);
  if (!r.loaded) await loadMessages(convId);
  while (!r.list.some((x) => x.id === id) && r.more && r.list.length && r.list[0].id > id) {
    const before = r.list.length;
    await loadMessages(convId, true);
    if (r.list.length === before) break;
  }
  return r.list.some((x) => x.id === id);
}

/** Sets my reaction to a message (emoji = '' removes it). Shown at once, undone if the server refuses. */
export async function react(convId, m, emoji) {
  const conv = S.convs.get(convId);
  if (!conv || typeof m.id !== 'number') return;
  const me = S.me.username;
  const before = (findMsg(convId, m.id) || m).reactions || [];
  const set = (list) => { patchMsg(convId, m.id, (x) => ({ ...x, reactions: list })); emit('conv:' + convId, { type: 'messages', edited: m.id }); };
  set(before.filter((r) => r.user !== me).concat(emoji ? [{ user: me, e: emoji }] : []));
  const path = '/api/conversations/' + convId + '/messages/' + m.id + '/reaction';
  try {
    if (emoji) {
      const env = await C.encryptReaction(await getConvKey(conv), convId, m.id, me, emoji);
      await put(path, env);
    } else await del(path);
  } catch (e) {
    set(before);
    throw e;
  }
}

async function onReaction(ev) {
  const conv = S.convs.get(ev.conv);
  const id = Number(ev.id);
  if (!conv || !findMsg(conv.id, id) || typeof ev.user !== 'string') return;
  let e = '';
  if (ev.iv && ev.ct) e = (await readReactions(conv, id, [{ user: ev.user, iv: ev.iv, ct: ev.ct }]))[0]?.e || '';
  patchMsg(conv.id, id, (x) => ({ ...x, reactions: (x.reactions || []).filter((r) => r.user !== ev.user).concat(e ? [{ user: ev.user, e }] : []) }));
  emit('conv:' + conv.id, { type: 'messages', edited: id });
}

export const canDelete = (m) => m && m.kind === 'msg' && m.sender === S.me.username && typeof m.id === 'number';

/** Deletes one of my messages for both of us: nothing is left in its place. */
export async function deleteMessage(convId, m) {
  await del('/api/conversations/' + convId + '/messages/' + m.id);
  await applyDelete(convId, m.id);
}

async function applyDelete(convId, id) {
  const conv = S.convs.get(convId);
  if (!conv) return;
  const r = rec(convId);
  const had = r.list.some((x) => x.id === id);
  r.list = r.list.filter((x) => x.id !== id);
  S.quotes.set(convId + '|' + id, Promise.resolve(null));
  if (had) emit('conv:' + convId, { type: 'messages', edited: id });
  if (conv.last && conv.last.id === id) {
    const last = r.list[r.list.length - 1];
    if (last && r.loaded) {
      conv.last = null;
      setLast(conv, last);
    } else {
      await loadAll(); // the list's last message and unread count come from the server
      return;
    }
  }
  // A message of theirs I had not read yet: the count comes from the server.
  if (!isViewing(convId) && (conv.unread || 0) > 0) { await loadAll(); return; }
  emit('convs');
}

/** Saves (or unsaves) a message, to find it again later (Saved messages). */
export async function setSaved(convId, m, on) {
  const path = '/api/conversations/' + convId + '/messages/' + m.id + '/saved';
  const flip = (v) => { patchMsg(convId, m.id, (x) => ({ ...x, saved: v })); emit('conv:' + convId, { type: 'messages', edited: m.id }); };
  flip(on);
  try {
    if (on) await put(path); else await del(path);
  } catch (e) {
    flip(!on);
    throw e;
  }
}

export async function loadSaved(convId) {
  const conv = S.convs.get(convId);
  if (!conv) return [];
  const arr = await get('/api/conversations/' + convId + '/saved');
  return Promise.all(arr.map((m) => decorate(conv, m)));
}

/* ---------- unsent text (PROTOCOL.md 4): sealed on this device, never sent ---------- */

const DRAFT_PREFIX = 'commu.draft.';
let draftKeyP = null;
const draftKey = () => (draftKeyP = draftKeyP || C.selfKey(S.priv, S.pub));

export const getDraft = (convId) => S.drafts.get(convId) || null;

/** Remembers what is typed in a conversation (empty text and no reply forgets it). */
export async function saveDraft(convId, d) {
  const text = d && typeof d.text === 'string' ? d.text : '';
  const reply = d && d.reply ? d.reply : 0;
  const had = S.drafts.has(convId);
  if (!text.trim() && !reply) {
    S.drafts.delete(convId);
    try { localStorage.removeItem(DRAFT_PREFIX + convId); } catch (e) { /* storage blocked */ }
  } else {
    const v = reply ? { text, reply } : { text };
    S.drafts.set(convId, v);
    try {
      const env = await C.sealDraft(await draftKey(), convId, v);
      if (S.drafts.get(convId) === v) localStorage.setItem(DRAFT_PREFIX + convId, JSON.stringify(env));
    } catch (e) { /* storage blocked or full: it stays in memory */ }
  }
  if (had !== S.drafts.has(convId) || S.drafts.has(convId)) emit('drafts', convId);
}

/** Opens the drafts kept on this device (after sign-in). Ones that do not open (another account) are left alone. */
async function loadDrafts() {
  if (!S.priv) return;
  let key;
  try { key = await draftKey(); } catch (e) { return; }
  for (const id of S.convs.keys()) {
    if (S.drafts.has(id)) continue;
    let raw = null;
    try { raw = localStorage.getItem(DRAFT_PREFIX + id); } catch (e) { return; }
    if (!raw) continue;
    try {
      const v = await C.openDraft(key, id, JSON.parse(raw));
      if (v && typeof v.text === 'string' && !S.drafts.has(id)) S.drafts.set(id, { text: v.text.slice(0, 40000), ...(num(v.reply) ? { reply: num(v.reply) } : {}) });
    } catch (e) { /* not ours */ }
  }
}

/** Sign-out: no unsent text stays behind on this device. */
export function forgetDrafts() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(DRAFT_PREFIX)) localStorage.removeItem(k);
  } catch (e) { /* storage blocked */ }
  S.drafts.clear();
}

/** The person is looking at the conversation: clear the badge and tell the peer (read receipt) once per new message. */
export async function markRead(convId) {
  const conv = S.convs.get(convId);
  if (!conv) return;
  const lastPeer = [...rec(convId).list].reverse().find(isPeerMsg)?.id ?? (isPeerMsg(conv.last) ? conv.last.id : undefined);
  conv.unread = 0;
  updateTitle();
  emit('convs');
  if (lastPeer === undefined || (conv._readUpto || 0) >= lastPeer) return;
  conv._readUpto = lastPeer;
  try { await post('/api/conversations/' + convId + '/read', { upto: lastPeer }); } catch (e) { conv._readUpto = 0; }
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

/** Opening someone's invitation link while signed in (PROTOCOL.md 6.2). -> { conv, existed } */
export async function acceptInvite(code) {
  const res = await post('/api/invites/' + encodeURIComponent(code) + '/accept');
  await adopt(res.conversation);
  await refreshRequests();
  emit('convs');
  if (!res.existed) play('connected');
  return { conv: S.convs.get(res.conversation.id), existed: !!res.existed };
}

export async function acceptRequest(id) {
  const conv = await post('/api/requests/' + id + '/accept');
  await adopt(conv);
  play('connected');
  await refreshRequests();
  emit('convs');
  return S.convs.get(conv.id);
}

/* ---------- "is typing" (PROTOCOL.md 7): over after 6 s without news, or when their message arrives ---------- */

export const isTyping = (convId) => S.typing.has(convId);

function setTyping(convId, on) {
  const was = S.typing.has(convId);
  clearTimeout(S.typing.get(convId));
  if (on) S.typing.set(convId, setTimeout(() => setTyping(convId, false), 6000));
  else S.typing.delete(convId);
  if (was !== on) emit('typing', convId);
}

/** Tells the peer I am typing (or stopped). Callers throttle; nothing happens when the socket is down. */
export function sendTyping(convId, stop = false) {
  socket.send(stop ? { t: 'typing', conv: convId, stop: true } : { t: 'typing', conv: convId });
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
    const i = r.pending.findIndex((p) => p.pending && p.ct && p.ct === m.ct);
    if (i >= 0) r.pending.splice(i, 1);
  }
  const fresh = r.loaded ? insert(r, m) : !r.list.some((x) => x.id === m.id);
  setLast(conv, m);
  if (!mine) { ackDelivered(conv, m.id); setTyping(conv.id, false); }
  // A message in the chat on screen gets a small pop; one anywhere else, the full chime.
  if (!mine && fresh) play(isViewing(conv.id) ? 'here' : 'received');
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
  for (const k of [...S.quotes.keys()]) if (k.startsWith(conv.id + '|')) S.quotes.delete(k);
  conv.last = null;
  conv.peerDelivered = conv.peerRead = 0;
  conv._deliveredSent = conv._readUpto = 0;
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
    // Anything may have changed while the socket was down (new messages, edits, a cleared chat): the open
    // conversation is reloaded now, the others the next time they are opened.
    for (const [id, r] of S.recs) {
      if (!r.loaded || r.loading) continue;
      r.list = []; r.loaded = false; r.more = false;
      if (S.viewing === id) {
        await loadMessages(id);
        // Messages that came in while the phone was locked land here, not as live events: if the chat is on
        // screen they are read now (before, the tick stayed on "delivered" until the next message).
        if (isViewing(id)) await markRead(id);
      }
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
          play('request');
          toast(ev.username + ' would like to chat with you.');
          break;
        case 'request.accepted': {
          if (ev.conversation) await adopt(ev.conversation);
          await refreshRequests();
          emit('convs');
          play('connected');
          toast((ev.conversation ? ev.conversation.peer.username : 'Your contact') + ' accepted your request.');
          break;
        }
        case 'presence':
          if (ev.online) S.online.add(ev.username); else S.online.delete(ev.username);
          emit('presence');
          break;
        case 'bye': emit('bye', ev.reason); break;
        case 'device.linked': emit('device.linked', ev); break;
        case 'conversation.new': // someone joined with my invite link: the chat with them is ready
          if (ev.conversation) await adopt(ev.conversation);
          emit('convs');
          emit('invites'); // that link is used up
          play('connected');
          toast((ev.by || 'Your friend') + ' opened your invitation. You can chat now.');
          break;
        case 'receipt': onReceipt(ev); break;
        case 'edit': await onEdit(ev); break;
        case 'delete': await applyDelete(ev.conv, Number(ev.id)); break;
        case 'reaction': await onReaction(ev); break;
        case 'saved':
          if (patchMsg(ev.conv, Number(ev.id), (x) => ({ ...x, saved: !!ev.saved }))) emit('conv:' + ev.conv, { type: 'messages', edited: Number(ev.id) });
          break;
        case 'typing': if (S.convs.has(ev.conv)) setTyping(ev.conv, !ev.stop); break;
        case 'avatar': { // the peer's picture changed (or was removed)
          const conv = S.convs.get(ev.conv);
          if (conv) {
            conv.peer.avatar = ev.avatar && ev.avatar.id && ev.avatar.wrap ? { id: ev.avatar.id, wrap: ev.avatar.wrap } : null;
            emit('conv:' + conv.id, { type: 'avatar' });
            emit('convs');
          }
          break;
        }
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
