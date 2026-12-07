// Profile pictures (PROTOCOL.md 4.3): encrypted like photos; the key is wrapped for each conversation and for one's
// own devices, so only the people you chat with can see your picture, never the server.
import * as C from './crypto.js';
import { get, put, del, ApiError } from './api.js';
import { S, emit, on, getConvKey } from './store.js';
import { h, avatar } from './dom.js';

const MAX_BYTES = 56 * 1024;                 // stays under the server's 60 KiB once encrypted
const urls = new Map();                      // picture id -> Promise<blob URL>
const ready = new Map();                     // picture id -> blob URL, once known (draws without a flicker)

function pictureUrl(id, keyB64) {
  if (ready.has(id)) return Promise.resolve(ready.get(id));
  if (!urls.has(id)) {
    const p = (async () => {
      const res = await fetch('/api/avatars/' + encodeURIComponent(id), { credentials: 'same-origin' });
      if (!res.ok) throw new ApiError(res.status, 'gone');
      const plain = await C.decryptFile(new Uint8Array(await res.arrayBuffer()), keyB64);
      const url = URL.createObjectURL(new Blob([plain], { type: 'image/webp' }));
      ready.set(id, url);
      return url;
    })();
    p.catch(() => urls.delete(id));
    urls.set(id, p);
  }
  return urls.get(id);
}

/** The peer's picture of a conversation, or null when they have none for us. */
async function peerPicture(conv) {
  const a = conv && conv.peer && conv.peer.avatar;
  if (!a || !a.id || !a.wrap) return null;
  if (ready.has(a.id)) return ready.get(a.id);
  const key = await C.unwrapAvatarKey(await getConvKey(conv), a.wrap, conv.id, conv.peer.username);
  return pictureUrl(a.id, key);
}

function fill(el, urlOrPromise) {
  const show = (url) => { if (!url) return; el.replaceChildren(h('img', { src: url, alt: '', draggable: 'false' })); el.classList.add('has-pic'); };
  if (typeof urlOrPromise === 'string') show(urlOrPromise);
  else if (urlOrPromise) urlOrPromise.then(show).catch(() => { /* initials stay */ });
  return el;
}

/** An avatar for a conversation's peer: initials at once, the picture as soon as it is open. */
export function peerAvatar(conv, size = '') {
  const el = avatar(conv.peer.username, size);
  const a = conv.peer.avatar;
  return fill(el, a && ready.has(a.id) ? ready.get(a.id) : peerPicture(conv));
}

/** My own avatar. */
export function myAvatar(size = '') {
  const el = avatar(S.me.username, size);
  const m = S.myAvatar;
  return fill(el, m ? (ready.get(m.id) || pictureUrl(m.id, m.key)) : null);
}

/** Reads my picture's key (wrapped for my own devices) after sign-in. */
export async function loadMyAvatar() {
  S.myAvatar = null;
  try {
    const me = await get('/api/me');
    if (me.avatar) {
      const key = await C.unwrapAvatarKey(await C.selfKey(S.priv, S.pub), me.avatar.self, 'self', S.me.username);
      S.myAvatar = { id: me.avatar.id, key };
    }
  } catch (e) { /* no picture shown */ }
  emit('me');
}

let wrapping = false;
/** Gives my picture's key to every conversation that does not have it yet (new chats, a new picture). */
export async function wrapMissing() {
  if (!S.myAvatar || wrapping) return;
  wrapping = true;
  try {
    for (const conv of [...S.convs.values()]) {
      if (conv.my_wrap !== false || !S.myAvatar) continue;
      try {
        const wrap = await C.wrapAvatarKey(await getConvKey(conv), S.myAvatar.key, conv.id, S.me.username);
        await put('/api/conversations/' + conv.id + '/avatar-wrap', { avatar_id: S.myAvatar.id, wrap });
        conv.my_wrap = true;
      } catch (e) { /* tried again next time */ }
    }
  } finally { wrapping = false; }
}

/** A square of at most 256 px, as small as needed to fit. */
async function squarePicture(file) {
  let src;
  try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) {
    const u = URL.createObjectURL(file);
    try { src = new Image(); src.src = u; await src.decode(); } finally { URL.revokeObjectURL(u); }
  }
  const w = src.width || src.naturalWidth, hgt = src.height || src.naturalHeight;
  const side = Math.min(w, hgt);
  const c = document.createElement('canvas');
  c.width = c.height = Math.min(256, side);
  c.getContext('2d').drawImage(src, (w - side) / 2, (hgt - side) / 2, side, side, 0, 0, c.width, c.height);
  for (const q of [0.85, 0.7, 0.55, 0.4]) {
    for (const type of ['image/webp', 'image/jpeg']) {
      const blob = await new Promise((r) => c.toBlob(r, type, q));
      if (blob && blob.type === type && blob.size <= MAX_BYTES) return blob;
    }
  }
  throw new Error('picture_too_big');
}

/** Choose a new picture: made square and small, encrypted, wrapped for my devices and my conversations. */
export async function setMyAvatar(file) {
  const blob = await squarePicture(file);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const { key, blob: data } = await C.encryptFile(bytes);
  const self = await C.wrapAvatarKey(await C.selfKey(S.priv, S.pub), key, 'self', S.me.username);
  const res = await fetch('/api/me/avatar', {
    method: 'POST', credentials: 'same-origin', body: data,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Commu': '1', 'X-Commu-Avatar-Self': self }
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error || 'server', body.message);
  ready.set(body.id, URL.createObjectURL(blob));
  S.myAvatar = { id: body.id, key };
  for (const conv of S.convs.values()) conv.my_wrap = false;
  emit('me');
  await wrapMissing();
}

export async function clearMyAvatar() {
  await del('/api/me/avatar');
  S.myAvatar = null;
  emit('me');
}

// New chats arrive with my_wrap:false when I have a picture: give them the key.
on('convs', () => { if (S.myAvatar) wrapMissing(); });
