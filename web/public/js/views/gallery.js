// Photos and videos of a conversation: a grid ("Photos and videos" in the conversation menu) and a full-screen
// viewer with big Previous / Next buttons, arrow keys, swipe, and Save. Files are fetched and decrypted on demand.
import { h, icon, clear } from '../dom.js';
import { rec, loadMessages } from '../store.js';
import { attachmentUrl } from '../attach.js';
import { fmtDur } from '../media.js';
import { openDialog, toast } from '../ui.js';
import { lazyImage } from './content.js';

const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

/** Every photo/video of the loaded messages, oldest first, with who sent it and when. */
function mediaOf(convId) {
  const out = [];
  for (const m of rec(convId).list) {
    if (m.type !== 'media' || !m.items) continue;
    for (const it of m.items) out.push({ ...it, sender: m.sender, at: m.at });
  }
  return out;
}

function fileName(it) {
  const d = new Date(it.at || Date.now());
  const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' }[it.mime] || 'bin';
  return 'commu-' + (it.kind === 'video' ? 'video' : 'photo') + '-' + stamp + '.' + ext;
}

/** Full-screen viewer, starting at the item with id startId. */
export function openViewer(convId, startId) {
  const items = mediaOf(convId);
  let i = Math.max(0, items.findIndex((x) => x.id === startId));
  if (!items.length) return;

  const stage = h('div', { class: 'viewer-stage' });
  const counter = h('span', { class: 'viewer-count' });
  const caption = h('span', { class: 'viewer-caption' });
  const prev = h('button', { type: 'button', class: 'viewer-nav prev', 'aria-label': 'Previous' }, icon('back', 30));
  const next = h('button', { type: 'button', class: 'viewer-nav next', 'aria-label': 'Next' }, icon('chevron', 30));
  const save = h('button', { type: 'button', class: 'btn btn-ghost' }, icon('download', 18), 'Save');
  let token = 0;

  async function show() {
    const it = items[i];
    const my = ++token;
    counter.textContent = (i + 1) + ' of ' + items.length;
    caption.textContent = it.sender + ' · ' + dateFmt.format(new Date(it.at)) + (it.kind === 'video' && it.dur ? ' · ' + fmtDur(it.dur) : '');
    prev.disabled = i === 0;
    next.disabled = i === items.length - 1;
    clear(stage);
    const ph = it.thumb ? lazyImage(it.thumb, '', 'viewer-placeholder') : null;
    const wait = h('p', { class: 'viewer-wait' }, it.kind === 'video' ? 'Loading the video...' : 'Loading...');
    stage.append(...[ph, wait].filter(Boolean));
    try {
      const url = await attachmentUrl(it);
      if (my !== token) return;
      clear(stage);
      if (it.kind === 'video') {
        const v = h('video', { class: 'viewer-media', controls: true, playsinline: true, preload: 'metadata' });
        v.src = url;
        stage.append(v);
        v.play().catch(() => { /* the person presses play */ });
      } else {
        stage.append(h('img', { class: 'viewer-media', src: url, alt: 'Photo from ' + it.sender }));
      }
    } catch (e) {
      if (my !== token) return;
      wait.textContent = 'This file is not available any more.';
    }
  }

  const go = (d) => { const n = i + d; if (n >= 0 && n < items.length) { i = n; show(); } };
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

  let x0 = null;
  stage.addEventListener('touchstart', (e) => { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  stage.addEventListener('touchend', (e) => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0;
    if (Math.abs(dx) > 60) go(dx < 0 ? 1 : -1);
    x0 = null;
  });

  const content = h('div', { class: 'viewer' }, stage, prev, next,
    h('div', { class: 'viewer-bar' }, h('div', { class: 'viewer-info' }, counter, caption), save));
  const dlg = openDialog({ title: 'Photos and videos', content, wide: true });
  dlg.el.classList.add('dlg-viewer');
  dlg.el.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
  });
  show();
  return dlg;
}

/** The grid of every photo and video in the conversation (loads older messages first). */
export async function openGallery(convId) {
  const body = h('div', { class: 'gallery' }, h('p', { class: 'muted' }, 'Loading photos and videos...'));
  const dlg = openDialog({ title: 'Photos and videos', content: body, wide: true });
  const r = rec(convId);
  try {
    if (!r.loaded) await loadMessages(convId);
    for (let guard = 0; r.more && guard < 200; guard++) await loadMessages(convId, true);
  } catch (e) { /* show what we have */ }
  const items = mediaOf(convId).reverse();
  clear(body);
  if (!items.length) {
    body.append(h('p', { class: 'lead-text' }, 'No photos or videos in this conversation yet.'));
    return dlg;
  }
  body.append(h('p', { class: 'muted' }, items.length + (items.length === 1 ? ' photo or video' : ' photos and videos') + ', newest first.'));
  const grid = h('div', { class: 'gallery-grid' });
  for (const it of items) {
    const tile = h('button', { type: 'button', class: 'media-tile', 'aria-label': (it.kind === 'video' ? 'Video' : 'Photo') + ' from ' + it.sender },
      lazyImage(it.thumb || it, ''),
      it.kind === 'video' ? h('span', { class: 'media-play' }, icon('play', 24), it.dur ? h('span', null, fmtDur(it.dur)) : null) : null);
    tile.addEventListener('click', () => openViewer(convId, it.id));
    grid.append(tile);
  }
  body.append(grid);
  return dlg;
}
