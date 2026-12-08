// GIFs and stickers (PROTOCOL.md 4.6): the built-in sticker set, how both look in the chat, and getting a GIF to
// send. Stickers are pictures that ship with Commu: a message only names one. A GIF is a short silent MP4, locked
// and sent like a photo; the server fetched it from GIPHY for the sender, the friend's phone never contacts GIPHY.
import { h, icon } from './dom.js';
import { get } from './api.js';
import { attachmentUrl } from './attach.js';

/* ---------- the sticker set ---------- */

let packs = null;
let packsP = null;
const ID_RE = /^[a-z0-9-]{1,40}$/;

/**
 * The sticker collections: [{ id, name, icon, stickers: [{ id, label }] }], in picker order. index.json is
 * { packs: [...] } (an older plain list of stickers is read as one collection).
 */
export function loadPacks() {
  if (packs) return Promise.resolve(packs);
  if (!packsP) {
    packsP = fetch('/stickers/index.json', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const raw = Array.isArray(data) ? [{ id: 'bean', name: 'Bean', stickers: data }] : (data && Array.isArray(data.packs) ? data.packs : []);
        packs = raw.filter((p) => p && ID_RE.test(p.id) && Array.isArray(p.stickers)).map((p) => {
          const stickers = p.stickers.filter((x) => x && ID_RE.test(x.id)).map((x) => ({ id: x.id, label: String(x.label || 'Sticker').slice(0, 40) }));
          return { id: p.id, name: String(p.name || p.id).slice(0, 30), icon: ID_RE.test(p.icon || '') ? p.icon : (stickers[0] || {}).id, stickers };
        }).filter((p) => p.stickers.length);
        return packs;
      })
      .catch(() => { packsP = null; return []; });
  }
  return packsP;
}

/** Every sticker, all collections: [{ id, label }]. */
export const loadStickers = () => loadPacks().then((list) => list.flatMap((p) => p.stickers));

export const stickerUrl = (id) => '/stickers/' + id + '.svg';
/** The same sticker standing still (made by the server): the picker shows these, so a phone scrolls it smoothly. */
export const stickerStillUrl = (id) => '/stickers/still/' + id + '.svg';

const RECENT_KEY = 'commu.stickers.recent';
export function recentStickers() {
  try { return (JSON.parse(localStorage.getItem(RECENT_KEY) || '[]') || []).filter((x) => /^[a-z0-9-]{1,40}$/.test(x)).slice(0, 8); } catch (e) { return []; }
}
export function rememberSticker(id) {
  const list = [id, ...recentStickers().filter((x) => x !== id)].slice(0, 8);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch (e) { /* storage blocked */ }
}

/*
 * A sticker in the chat moves only while it is on screen; off screen it is the still copy, so a long chat full of
 * stickers does not keep the phone busy. The moving copy is decoded before it is swapped in, so nothing flickers.
 */
const stillOnly = () => !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
const watched = new Set();
const liveObs = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.target.isConnected) { liveObs.unobserve(e.target); watched.delete(e.target); continue; }
    setLive(e.target, e.isIntersecting);
  }
}, { rootMargin: '60px 0px' }) : null;

function setLive(img, on) {
  const want = on && !stillOnly() ? img.dataset.anim : img.dataset.still;
  img.dataset.want = want;
  if (img.getAttribute('src') === want) return;
  const pre = new Image();
  pre.src = want;
  const swap = () => { if (img.dataset.want === want) img.src = want; };
  if (pre.decode) pre.decode().then(swap, swap); else swap();
}

function watchSticker(img) {
  if (!liveObs) { img.src = img.dataset.anim; return; }
  // the chat redraws its bubbles: forget pictures that are gone
  if (watched.size > 60) for (const x of watched) if (!x.isConnected) { liveObs.unobserve(x); watched.delete(x); }
  watched.add(img);
  liveObs.observe(img);
}

/** A sticker in a message: the picture alone, no bubble. */
export function stickerView(id) {
  const img = h('img', { class: 'sticker-img', src: stickerStillUrl(id), alt: 'Sticker', width: '160', height: '160', draggable: 'false', decoding: 'async' });
  img.dataset.still = stickerStillUrl(id);
  img.dataset.anim = stickerUrl(id);
  watchSticker(img);
  loadStickers().then((list) => { const s = list.find((x) => x.id === id); if (s) img.alt = 'Sticker: ' + s.label; });
  img.addEventListener('error', () => {
    // no still copy (an older server): the moving one; no picture at all: say so
    if (img.getAttribute('src') !== img.dataset.anim) { img.dataset.still = img.dataset.anim; img.src = img.dataset.anim; return; }
    if (liveObs) liveObs.unobserve(img);
    watched.delete(img);
    img.replaceWith(h('p', { class: 'msg-text bad' }, 'A sticker this app does not have yet.'));
  });
  return img;
}

/* ---------- GIFs in messages: they play only while on screen (low CPU), silently, in a loop ---------- */

const still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
const seen = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const e of entries) {
    const v = e.target;
    if (e.isIntersecting && !v.dataset.paused) v.play().catch(() => {});
    else if (!e.isIntersecting) v.pause();
  }
}, { threshold: 0.4 }) : null;

function boxSize(box, w, h0) {
  const ratio = w > 0 && h0 > 0 ? w / h0 : 4 / 3;
  box.style.aspectRatio = String(Math.min(2.4, Math.max(0.5, ratio)));
}

/** item: { id, key, w, h } (a sent GIF) or a GIF still going out: { w, h } plus m.localUrl (its picker preview). */
export function gifView(m) {
  const item = m.item || {};
  const box = h('div', { class: 'gif-box', role: 'img', 'aria-label': m.title ? 'GIF: ' + m.title : 'GIF' });
  boxSize(box, item.w, item.h);
  box.append(h('span', { class: 'gif-badge', 'aria-hidden': 'true' }, 'GIF'));
  if (!item.id) {
    if (m.localUrl) box.prepend(h('img', { class: 'gif-media in', src: m.localUrl, alt: '' }));
    return box;
  }
  const v = h('video', { class: 'gif-media', muted: true, loop: true, playsinline: true, preload: 'metadata', disablepictureinpicture: true });
  v.muted = true; // the attribute alone is not enough for autoplay in some browsers
  v.setAttribute('playsinline', '');
  v.setAttribute('webkit-playsinline', '');
  const mark = h('span', { class: 'gif-play', hidden: true, 'aria-hidden': 'true' }, icon('play', 26));
  box.prepend(v);
  box.append(mark);
  attachmentUrl(item).then((url) => {
    v.src = url;
    v.addEventListener('loadeddata', () => v.classList.add('in'), { once: true });
    if (still) { v.dataset.paused = '1'; mark.hidden = false; }
    if (seen) seen.observe(v); else if (!still) v.play().catch(() => {});
  }).catch(() => { box.classList.add('gif-gone'); box.setAttribute('aria-label', 'This GIF is no longer available'); });
  // tap: pause or play
  box.addEventListener('click', () => {
    if (!v.src) return;
    if (v.paused) { delete v.dataset.paused; v.play().catch(() => {}); mark.hidden = true; }
    else { v.dataset.paused = '1'; v.pause(); mark.hidden = false; }
  });
  return box;
}

/* ---------- the picker's data ---------- */

/** { gifs: [{id,w,h,title}], next } ; q '' = trending. Throws ApiError gifs_busy / gifs_down. */
export function listGifs(q, offset = 0) {
  return get('/api/gifs?q=' + encodeURIComponent(q || '') + '&offset=' + offset);
}

export const gifPreviewUrl = (id) => '/api/gifs/' + encodeURIComponent(id) + '/preview';

/** The MP4 to lock and send. */
export async function fetchGifVideo(id) {
  const res = await fetch('/api/gifs/' + encodeURIComponent(id) + '/video', { credentials: 'same-origin', headers: { 'X-Commu': '1' } });
  if (!res.ok) throw new Error('gif_failed');
  const blob = await res.blob();
  if (!blob.size) throw new Error('gif_failed');
  return new Blob([blob], { type: 'video/mp4' });
}
