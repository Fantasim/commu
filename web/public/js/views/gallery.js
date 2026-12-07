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
function fullscreen(label, cls, onClose) {
  const dlg = h('dialog', { class: 'fs ' + cls, 'aria-label': label });
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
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

/** Opens the viewer on the item with id startId. only: 'image' | 'video' | undefined (both). */
export function openViewer(convId, startId, { only } = {}) {
  let items = mediaOf(convId).filter((x) => !only || x.kind === only);
  if (!items.length) return;
  let i = Math.max(0, items.findIndex((x) => x.id === startId));

  const counter = h('span', { class: 'vw-count' });
  const who = h('span', { class: 'vw-who' });
  const when = h('span', { class: 'vw-when' });
  const closeBtn = h('button', { type: 'button', class: 'vw-btn', 'aria-label': 'Close' }, icon('close', 26));
  const save = h('button', { type: 'button', class: 'vw-btn labelled' }, icon('download', 22), h('span', null, 'Save'));
  const stage = h('div', { class: 'vw-stage' });
  const slide = h('div', { class: 'vw-slide' });
  const caption = h('p', { class: 'vw-caption', hidden: true });
  const prev = h('button', { type: 'button', class: 'vw-nav prev', 'aria-label': 'Previous' }, icon('back', 34));
  const next = h('button', { type: 'button', class: 'vw-nav next', 'aria-label': 'Next' }, icon('chevron', 34));
  const strip = h('div', { class: 'vw-strip', role: 'listbox', 'aria-label': 'All photos and videos' });
  stage.append(slide, prev, next);

  const { dlg, close } = fullscreen('Photos and videos', 'viewer-fs', () => { token++; });
  closeBtn.addEventListener('click', close);
  dlg.append(
    h('header', { class: 'vw-top' }, closeBtn, h('div', { class: 'vw-info' }, who, when), counter, save),
    stage, caption, strip);

  let token = 0;
  let zoomed = false;

  function renderStrip() {
    clear(strip);
    items.forEach((it, k) => {
      const b = h('button', {
        type: 'button', class: 'vw-thumb' + (k === i ? ' on' : ''), role: 'option', 'aria-selected': String(k === i),
        'aria-label': (it.kind === 'video' ? 'Video' : 'Photo') + ' ' + (k + 1) + ' of ' + items.length
      }, lazyImage(it.thumb || it, ''), it.kind === 'video' ? h('span', { class: 'vw-thumb-play' }, icon('play', 14)) : null);
      b.addEventListener('click', () => go(k - i));
      strip.append(b);
    });
    const cur = strip.children[i];
    if (cur) cur.scrollIntoView({ inline: 'center', block: 'nearest' });
  }

  async function show(dir = 0) {
    const it = items[i];
    const my = ++token;
    zoomed = false;
    counter.textContent = (i + 1) + ' / ' + items.length;
    who.textContent = it.sender === S.me.username ? 'You' : it.sender;
    when.textContent = shortDayFmt.format(new Date(it.at)) + ', ' + timeFmt.format(new Date(it.at)) + (it.kind === 'video' && it.dur ? ' · ' + fmtDur(it.dur) : '');
    caption.textContent = it.caption;
    caption.hidden = !it.caption;
    prev.disabled = i === 0;
    next.disabled = i === items.length - 1;
    [...strip.children].forEach((c, k) => { c.classList.toggle('on', k === i); c.setAttribute('aria-selected', String(k === i)); });
    const cur = strip.children[i];
    if (cur) cur.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });

    slide.querySelectorAll('video').forEach((v) => v.pause());
    clear(slide);
    slide.className = 'vw-slide' + (dir > 0 ? ' from-right' : dir < 0 ? ' from-left' : '');
    slide.style.transform = '';
    const ph = it.thumb ? lazyImage(it.thumb, '', 'vw-placeholder') : null;
    const wait = h('p', { class: 'vw-wait' }, it.kind === 'video' ? 'Loading the video...' : 'Loading...');
    slide.append(...[ph, wait].filter(Boolean));
    try {
      const url = await attachmentUrl(it);
      if (my !== token) return;
      clear(slide);
      if (it.kind === 'video') {
        const v = h('video', { class: 'vw-media', controls: true, playsinline: true, preload: 'auto' });
        v.src = url;
        slide.append(v);
        v.play().catch(() => { /* the person presses play */ });
      } else {
        slide.append(h('img', { class: 'vw-media', src: url, alt: 'Photo from ' + it.sender, draggable: 'false' }));
      }
    } catch (e) {
      if (my !== token) return;
      wait.textContent = 'This file is not available any more.';
    }
    // Warm the neighbours so the next swipe is instant.
    for (const k of [i + 1, i - 1]) if (items[k] && items[k].kind === 'image') attachmentUrl(items[k]).catch(() => {});
  }

  function go(d) {
    const n = i + d;
    if (d === 0 || n < 0 || n >= items.length) { slide.style.transform = ''; return; }
    i = n;
    show(d);
  }

  prev.addEventListener('click', () => go(-1));
  next.addEventListener('click', () => go(1));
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
    if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
    else if (e.key === 'Home') { e.preventDefault(); go(-i); }
    else if (e.key === 'End') { e.preventDefault(); go(items.length - 1 - i); }
  });

  // Swipe: the picture follows the finger, then moves on or springs back.
  let x0 = null, y0 = 0, dx = 0, lastTap = 0;
  stage.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || zoomed) { x0 = null; return; }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; dx = 0;
    slide.classList.add('dragging');
  }, { passive: true });
  stage.addEventListener('touchmove', (e) => {
    if (x0 === null) return;
    dx = e.touches[0].clientX - x0;
    if (Math.abs(e.touches[0].clientY - y0) > Math.abs(dx) * 1.5) return;
    slide.style.transform = 'translateX(' + dx + 'px)';
  }, { passive: true });
  stage.addEventListener('touchend', () => {
    if (x0 === null) return;
    slide.classList.remove('dragging');
    const d = Math.abs(dx) > Math.min(90, stage.clientWidth / 5) ? (dx < 0 ? 1 : -1) : 0;
    x0 = null;
    if (Math.abs(dx) < 8) { // a tap: two quick taps zoom
      const now = Date.now();
      if (now - lastTap < 300) toggleZoom();
      lastTap = now;
    }
    go(d);
  });
  stage.addEventListener('dblclick', (e) => { if (e.target.tagName === 'IMG') toggleZoom(e); });
  function toggleZoom(e) {
    const img = slide.querySelector('img.vw-media');
    if (!img) return;
    zoomed = !zoomed;
    if (zoomed && e && e.clientX) {
      const r = img.getBoundingClientRect();
      img.style.transformOrigin = ((e.clientX - r.left) / r.width * 100) + '% ' + ((e.clientY - r.top) / r.height * 100) + '%';
    }
    img.classList.toggle('zoomed', zoomed);
  }

  renderStrip();
  show();
  closeBtn.focus();

  // The conversation may have older photos not loaded yet: fetch them, keep the same picture on screen.
  if (rec(convId).more) {
    const keep = items[i].id;
    loadEverything(convId).then(() => {
      if (!dlg.isConnected) return;
      items = mediaOf(convId).filter((x) => !only || x.kind === only);
      i = Math.max(0, items.findIndex((x) => x.id === keep));
      renderStrip();
      counter.textContent = (i + 1) + ' / ' + items.length;
      prev.disabled = i === 0;
      next.disabled = i === items.length - 1;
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
      tile.addEventListener('click', () => openViewer(convId, it.id, { only: tab === 'all' ? undefined : tab }));
      grid.append(tile);
    }
  }

  renderTabs();
  renderBody();
}
