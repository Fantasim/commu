// Photos, videos and links of a conversation, like a phone gallery:
// - the viewer: full screen, swipe or big arrows through EVERY photo and video of the conversation, a strip of
//   thumbnails to jump anywhere, double-tap to zoom, Save;
// - the media page: tabs All / Photos / Videos / Links, grouped by month.
// Files are fetched and decrypted on demand (attach.js keeps them as blob: URLs).
import { h, icon, clear } from '../dom.js';
import { S, rec, loadMessages } from '../store.js';
import { attachmentUrl } from '../attach.js';
import { fmtDur } from '../media.js';
import { toast } from '../ui.js';
import { lazyImage } from './content.js';

const dayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
const shortDayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const monthFmt = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

/** Every photo/video of the loaded messages, oldest first, with who sent it and when. */
function mediaOf(convId) {
  const out = [];
  for (const m of rec(convId).list) {
    if (m.type !== 'media' || !m.items) continue;
    for (const it of m.items) out.push({ ...it, sender: m.sender, at: m.at, caption: m.text || '' });
  }
  return out;
}

/** Every link sent in the conversation, newest first (from previews and from the text). */
function linksOf(convId) {
  const out = [];
  const seen = new Set();
  for (const m of [...rec(convId).list].reverse()) {
    if (m.type !== 'text' && m.type !== 'media') continue;
    const add = (url, p) => {
      const k = m.id + '|' + url;
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ url, p, sender: m.sender, at: m.at });
    };
    if (m.preview) add(m.preview.url, m.preview);
    URL_RE.lastIndex = 0;
    for (const x of (m.text || '').matchAll(URL_RE)) add(x[0].replace(/[.,;:!?)\]}'"]+$/, ''), null);
  }
  return out;
}

/** Loads every older page of the conversation (small friend chats: a handful of requests). */
async function loadEverything(convId) {
  const r = rec(convId);
  if (!r.loaded) await loadMessages(convId);
  for (let guard = 0; r.more && guard < 300; guard++) await loadMessages(convId, true);
}

function fileName(it) {
  const d = new Date(it.at || Date.now());
  const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' }[it.mime] || 'bin';
  return 'commu-' + (it.kind === 'video' ? 'video' : 'photo') + '-' + stamp + '.' + ext;
}

/** A full-screen modal layer (Escape closes it, focus stays inside). */
function fullscreen(label, cls, onClose, leave) {
  const dlg = h('dialog', { class: 'fs ' + cls, 'aria-label': label });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (leave) { try { await leave(); } catch (e) { /* close anyway */ } }
    if (dlg.open) dlg.close();
    dlg.remove();
    if (onClose) onClose();
  }
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, close };
}

/* ---------- the viewer ---------- */

const EASE = 'cubic-bezier(.2, .8, .2, 1)';
const reduced = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

/** Where a picture of w x h sits when fitted ("contain") into box. */
function fitRect(box, w, hgt) {
  if (!w || !hgt) return box;
  const s = Math.min(box.width / w, box.height / hgt);
  const fw = w * s, fh = hgt * s;
  return { left: box.left + (box.width - fw) / 2, top: box.top + (box.height - fh) / 2, width: fw, height: fh };
}

/**
 * Opens the viewer on the item with id startId. only: 'image' | 'video' | undefined (both).
 * from: the tapped thumbnail (an element): the picture grows out of it, and shrinks back into it on close.
 */
export function openViewer(convId, startId, { only, from } = {}) {
  let items = mediaOf(convId).filter((x) => !only || x.kind === only);
  if (!items.length) return;
  let i = Math.max(0, items.findIndex((x) => x.id === startId));
  const openedId = items[i].id;

  const counter = h('span', { class: 'vw-count' });
  const who = h('span', { class: 'vw-who' });
  const when = h('span', { class: 'vw-when' });
  const closeBtn = h('button', { type: 'button', class: 'vw-btn', 'aria-label': 'Close' }, icon('close', 26));
  const save = h('button', { type: 'button', class: 'vw-btn labelled' }, icon('download', 22), h('span', null, 'Save'));
  const bg = h('div', { class: 'vw-bg' });
  const stage = h('div', { class: 'vw-stage' });
  const track = h('div', { class: 'vw-track' });
  const slots = [h('div', { class: 'vw-slide' }), h('div', { class: 'vw-slide' }), h('div', { class: 'vw-slide' })];
  track.append(...slots);
  const caption = h('p', { class: 'vw-caption', hidden: true });
  const prev = h('button', { type: 'button', class: 'vw-nav prev', 'aria-label': 'Previous' }, icon('back', 34));
  const next = h('button', { type: 'button', class: 'vw-nav next', 'aria-label': 'Next' }, icon('chevron', 34));
  const strip = h('div', { class: 'vw-strip', role: 'listbox', 'aria-label': 'All photos and videos' });
  const top = h('header', { class: 'vw-top' }, closeBtn, h('div', { class: 'vw-info' }, who, when), counter, save);
  stage.append(track, prev, next);

  const frames = new Map(); // item id -> its frame (kept while it is current or a neighbour, so swiping never reloads)

  /** One picture: the small preview at once, the full picture cross-fading in when it is ready. */
  function frameFor(it) {
    if (frames.has(it.id)) return frames.get(it.id);
    const box = h('div', { class: 'vw-frame' });
    if (it.thumb || it.kind === 'image') box.append(lazyImage(it.thumb || it, '', 'vw-placeholder'));
    if (it.kind === 'video') box.append(h('span', { class: 'vw-playmark' }, icon('play', 40)));
    if (it.kind === 'image') {
      attachmentUrl(it).then((url) => {
        const img = h('img', { class: 'vw-media', src: url, alt: 'Photo from ' + it.sender, draggable: 'false' });
        img.addEventListener('load', () => { img.classList.add('in'); }, { once: true });
        box.append(img);
      }).catch(() => box.append(h('p', { class: 'vw-wait' }, 'This photo is not available any more.')));
    }
    frames.set(it.id, box);
    return box;
  }

  /** The current video plays; the others are stills. */
  function syncVideo() {
    for (const [id, box] of frames) {
      const v = box.querySelector('video');
      if (id !== items[i].id && v) { v.pause(); v.remove(); box.querySelector('.vw-playmark')?.removeAttribute('hidden'); }
    }
    const it = items[i];
    if (it.kind !== 'video') return;
    const box = frameFor(it);
    if (box.querySelector('video')) return;
    attachmentUrl(it).then((url) => {
      if (items[i] !== it || box.querySelector('video')) return;
      const v = h('video', { class: 'vw-media in', controls: true, playsinline: true, preload: 'auto' });
      v.src = url;
      box.append(v);
      box.querySelector('.vw-playmark')?.setAttribute('hidden', '');
      v.play().catch(() => { /* the person presses play */ });
    }).catch(() => box.append(h('p', { class: 'vw-wait' }, 'This video is not available any more.')));
  }

  function render() {
    const keep = new Set([items[i - 1], items[i], items[i + 1]].filter(Boolean).map((x) => x.id));
    for (const id of [...frames.keys()]) if (!keep.has(id)) { frames.get(id).querySelector('video')?.pause(); frames.delete(id); }
    [items[i - 1], items[i], items[i + 1]].forEach((it, k) => slots[k].replaceChildren(...(it ? [frameFor(it)] : [])));
    const it = items[i];
    counter.textContent = (i + 1) + ' / ' + items.length;
    who.textContent = it.sender === S.me.username ? 'You' : it.sender;
    when.textContent = shortDayFmt.format(new Date(it.at)) + ', ' + timeFmt.format(new Date(it.at)) + (it.kind === 'video' && it.dur ? ' · ' + fmtDur(it.dur) : '');
    caption.textContent = it.caption;
    caption.hidden = !it.caption;
    prev.disabled = i === 0;
    next.disabled = i === items.length - 1;
    [...strip.children].forEach((c, k) => { c.classList.toggle('on', k === i); c.setAttribute('aria-selected', String(k === i)); });
    strip.children[i]?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' });
    zoomed = false;
    syncVideo();
    for (const k of [i + 1, i - 1]) if (items[k] && items[k].kind === 'image') attachmentUrl(items[k]).catch(() => {});
  }

  function renderStrip() {
    strip.replaceChildren(...items.map((it, k) => {
      const b = h('button', {
        type: 'button', class: 'vw-thumb' + (k === i ? ' on' : ''), role: 'option', 'aria-selected': String(k === i),
        'aria-label': (it.kind === 'video' ? 'Video' : 'Photo') + ' ' + (k + 1) + ' of ' + items.length
      }, lazyImage(it.thumb || it, ''), it.kind === 'video' ? h('span', { class: 'vw-thumb-play' }, icon('play', 14)) : null);
      b.addEventListener('click', () => jump(k));
      return b;
    }));
  }

  /* the strip moves as one: drag with the finger, then glide to the neighbour or spring back */
  const CENTER = -100 / 3;
  let busy = false;
  const setTrack = (pct, px = 0, animate = false) => {
    track.style.transition = animate && !reduced() ? 'transform .32s ' + EASE : 'none';
    track.style.transform = 'translate3d(calc(' + pct + '% + ' + px + 'px), 0, 0)';
  };
  function slideTo(d) {
    const n = i + d;
    if (busy) return;
    if (d === 0 || n < 0 || n >= items.length) { setTrack(CENTER, 0, true); return; }
    busy = true;
    setTrack(d > 0 ? 2 * CENTER : 0, 0, true);
    const done = () => { i = n; setTrack(CENTER); render(); busy = false; };
    if (reduced()) done(); else track.addEventListener('transitionend', done, { once: true });
  }
  function jump(n) { // from the strip: no long slide through everything, a quick fade instead
    if (n === i || busy) return;
    i = n;
    render();
    const f = slots[1].firstChild;
    if (f && !reduced()) f.animate([{ opacity: 0, transform: 'scale(.97)' }, { opacity: 1, transform: 'none' }], { duration: 200, easing: EASE });
  }

  let zoomed = false;
  function toggleZoom(e) {
    const img = slots[1].querySelector('img.vw-media.in') || slots[1].querySelector('img.vw-placeholder');
    if (!img) return;
    zoomed = !zoomed;
    if (zoomed && e && e.clientX) {
      const r = img.getBoundingClientRect();
      img.style.transformOrigin = ((e.clientX - r.left) / r.width * 100) + '% ' + ((e.clientY - r.top) / r.height * 100) + '%';
    }
    img.classList.toggle('zoomed', zoomed);
  }

  /* touch: sideways = browse, downwards = close (the picture follows the finger, the black fades) */
  let x0 = null, y0 = 0, dx = 0, dy = 0, axis = '', lastTap = 0;
  stage.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || zoomed || busy) { x0 = null; return; }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; dx = dy = 0; axis = '';
  }, { passive: true });
  stage.addEventListener('touchmove', (e) => {
    if (x0 === null) return;
    dx = e.touches[0].clientX - x0;
    dy = e.touches[0].clientY - y0;
    if (!axis && Math.hypot(dx, dy) > 8) axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if (axis === 'x') {
      const edge = (dx > 0 && i === 0) || (dx < 0 && i === items.length - 1);
      setTrack(CENTER, edge ? dx / 3 : dx); // a little resistance at the ends
    } else if (axis === 'y' && dy > 0) {
      const f = slots[1].firstChild;
      if (f) { f.style.transition = 'none'; f.style.transform = 'translate3d(' + dx / 3 + 'px,' + dy + 'px,0) scale(' + Math.max(0.7, 1 - dy / 1200) + ')'; }
      bg.style.opacity = String(Math.max(0.15, 1 - dy / 400));
      chrome(dy < 20);
    }
  }, { passive: true });
  stage.addEventListener('touchend', () => {
    if (x0 === null) return;
    x0 = null;
    if (!axis) { // a tap: two quick taps zoom
      const now = Date.now();
      if (now - lastTap < 300) toggleZoom();
      lastTap = now;
      return;
    }
    if (axis === 'x') {
      slideTo(Math.abs(dx) > Math.min(80, stage.clientWidth / 5) ? (dx < 0 ? 1 : -1) : 0);
      return;
    }
    const f = slots[1].firstChild;
    if (dy > 110) { close(); return; }
    if (f) { f.style.transition = 'transform .25s ' + EASE; f.style.transform = ''; }
    bg.style.transition = 'opacity .25s'; bg.style.opacity = '1';
    chrome(true);
  });
  stage.addEventListener('dblclick', (e) => { if (e.target.tagName === 'IMG') toggleZoom(e); });

  const chrome = (show) => { for (const el of [top, strip, caption]) el.classList.toggle('faded', !show); };

  /* growing out of the thumbnail, and back into it: the thumbnail is the centre square of the picture, so the
     animation starts as that square (same place, size and rounded corners) and opens up to the whole picture */
  function flipFrom(el, fromRect, reverse) {
    if (!el || !fromRect || reduced()) return Promise.resolve();
    const it = items[i];
    const st = stage.getBoundingClientRect();
    const target = fitRect(st, it.w, it.h);
    const side = Math.min(target.width, target.height);
    if (!side) return Promise.resolve();
    const s = fromRect.width / side;
    const tx = (fromRect.left + fromRect.width / 2) - (st.left + st.width / 2);
    const ty = (fromRect.top + fromRect.height / 2) - (st.top + st.height / 2);
    const ix = (st.width - side) / 2 / st.width * 100, iy = (st.height - side) / 2 / st.height * 100;
    const start = { transform: 'translate3d(' + tx + 'px,' + ty + 'px,0) scale(' + s + ')', clipPath: 'inset(' + iy + '% ' + ix + '% round ' + (12 / s) + 'px)' };
    const end = { transform: 'translate3d(0,0,0) scale(1)', clipPath: 'inset(0% 0% round 0px)' };
    const a = el.animate(reverse ? [end, start] : [start, end], { duration: reverse ? 240 : 320, easing: EASE, fill: reverse ? 'forwards' : 'none' });
    return a.finished.catch(() => {});
  }
  const visibleRect = (el) => {
    if (!el || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.bottom > 0 && r.top < innerHeight ? r : null;
  };

  async function leave() {
    const f = slots[1].firstChild;
    const back = items[i].id === openedId ? visibleRect(from) : null;
    chrome(false);
    if (!reduced()) bg.animate([{ opacity: getComputedStyle(bg).opacity }, { opacity: 0 }], { duration: 220, fill: 'forwards' });
    if (back && f) { f.style.transform = ''; await flipFrom(f, back, true); }
    else if (f && !reduced()) await f.animate([{ opacity: 1 }, { opacity: 0, transform: (f.style.transform || '') + ' scale(.92)' }], { duration: 200, easing: EASE, fill: 'forwards' }).finished.catch(() => {});
  }

  const { dlg, close } = fullscreen('Photos and videos', 'viewer-fs', () => frames.forEach((b) => b.querySelector('video')?.pause()), leave);
  closeBtn.addEventListener('click', close);
  prev.addEventListener('click', () => slideTo(-1));
  next.addEventListener('click', () => slideTo(1));
  save.addEventListener('click', async () => {
    try {
      const url = await attachmentUrl(items[i]);
      const a = h('a', { href: url, download: fileName(items[i]) });
      document.body.append(a);
      a.click();
      a.remove();
    } catch (e) { toast('This file could not be saved.', 'error'); }
  });
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); slideTo(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); slideTo(1); }
    else if (e.key === 'Home') { e.preventDefault(); jump(0); }
    else if (e.key === 'End') { e.preventDefault(); jump(items.length - 1); }
  });
  dlg.append(bg, top, stage, caption, strip);

  renderStrip();
  setTrack(CENTER);
  render();
  closeBtn.focus({ preventScroll: true });
  // grow out of the tapped thumbnail
  const fromRect = visibleRect(from);
  if (fromRect && !reduced()) {
    chrome(false);
    bg.style.opacity = '0';
    nextFrame().then(async () => {
      bg.style.transition = 'opacity .3s ease-out';
      bg.style.opacity = '1';
      await flipFrom(slots[1].firstChild, fromRect, false);
      chrome(true);
    });
  }

  // The conversation may have older photos not loaded yet: fetch them, keep the same picture on screen.
  if (rec(convId).more) {
    const keepId = items[i].id;
    loadEverything(convId).then(() => {
      if (!dlg.isConnected) return;
      items = mediaOf(convId).filter((x) => !only || x.kind === only);
      i = Math.max(0, items.findIndex((x) => x.id === keepId));
      renderStrip();
      render();
    }).catch(() => {});
  }
}

/* ---------- the media page ---------- */

const TABS = [
  { id: 'all', label: 'All' },
  { id: 'image', label: 'Photos' },
  { id: 'video', label: 'Videos' },
  { id: 'links', label: 'Links' }
];

export async function openGallery(convId, startTab = 'all') {
  const conv = S.convs.get(convId);
  const name = conv ? conv.peer.username : '';
  const body = h('div', { class: 'mp-body' }, h('p', { class: 'mp-empty' }, 'Loading...'));
  const tabBar = h('div', { class: 'mp-tabs', role: 'tablist', 'aria-label': 'What to show' });
  const back = h('button', { type: 'button', class: 'vw-btn', 'aria-label': 'Close' }, icon('back', 26));
  const { dlg, close } = fullscreen('Media with ' + name, 'media-fs');
  back.addEventListener('click', close);
  dlg.append(h('header', { class: 'mp-top' }, back, h('h2', null, 'Media with ' + name)), tabBar, body);
  back.focus();

  try { await loadEverything(convId); } catch (e) { /* show what we have */ }
  if (!dlg.isConnected) return;
  const media = mediaOf(convId).reverse();
  const links = linksOf(convId);
  const counts = { all: media.length, image: media.filter((m) => m.kind === 'image').length, video: media.filter((m) => m.kind === 'video').length, links: links.length };
  let tab = startTab;

  function renderTabs() {
    clear(tabBar);
    for (const t of TABS) {
      const on = t.id === tab;
      const b = h('button', { type: 'button', role: 'tab', 'aria-selected': String(on), class: 'mp-tab' + (on ? ' on' : '') },
        t.label, h('span', { class: 'mp-count' }, String(counts[t.id])));
      b.addEventListener('click', () => { tab = t.id; renderTabs(); renderBody(); });
      tabBar.append(b);
    }
  }

  function renderBody() {
    clear(body);
    body.scrollTop = 0;
    if (tab === 'links') {
      if (!links.length) { body.append(h('p', { class: 'mp-empty' }, 'No links in this conversation yet.')); return; }
      const list = h('ul', { class: 'mp-links' });
      for (const l of links) {
        let host = '';
        try { host = new URL(l.url).host.replace(/^www\./, ''); } catch (e) { host = l.url; }
        const p = l.p || {};
        list.append(h('li', null, h('a', { class: 'mp-link', href: l.url, target: '_blank', rel: 'noopener noreferrer nofollow' },
          p.img ? lazyImage(p.img, '', 'mp-link-img') : h('span', { class: 'mp-link-icon' }, icon('link', 22)),
          h('span', { class: 'mp-link-text' },
            h('strong', null, p.title || (p.author ? p.author + ' on ' + (p.site || host) : host)),
            h('span', { class: 'mp-link-url' }, l.url),
            h('span', { class: 'muted' }, (l.sender === S.me.username ? 'You' : l.sender) + ' · ' + dayFmt.format(new Date(l.at)))))));
      }
      body.append(list);
      return;
    }
    const shown = media.filter((m) => tab === 'all' || m.kind === tab);
    if (!shown.length) {
      body.append(h('p', { class: 'mp-empty' }, tab === 'video' ? 'No videos in this conversation yet.' : tab === 'image' ? 'No photos in this conversation yet.' : 'No photos or videos in this conversation yet.'));
      return;
    }
    let month = '';
    let grid = null;
    for (const it of shown) {
      const mo = monthFmt.format(new Date(it.at));
      if (mo !== month) {
        month = mo;
        grid = h('div', { class: 'mp-grid' });
        body.append(h('h3', { class: 'mp-month' }, mo), grid);
      }
      const tile = h('button', { type: 'button', class: 'mp-tile', 'aria-label': (it.kind === 'video' ? 'Video' : 'Photo') + ' from ' + it.sender + ', ' + dayFmt.format(new Date(it.at)) },
        lazyImage(it.thumb || it, ''),
        it.kind === 'video' ? h('span', { class: 'mp-dur' }, icon('play', 14), it.dur ? fmtDur(it.dur) : '') : null);
      tile.addEventListener('click', () => openViewer(convId, it.id, { only: tab === 'all' ? undefined : tab, from: tile }));
      grid.append(tile);
    }
  }

  renderTabs();
  renderBody();
}
