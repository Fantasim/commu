// What is inside a message bubble: text with safe links (and a link preview), a grid of photos/videos, or a block of
// code with colours. Everything comes from the other person, so it is only ever put on screen as text nodes, links
// are http(s) only and open in a new tab with no referrer, and files become blob: URLs of a few safe types.
import { h, icon, clear, copyText } from '../dom.js';
import { attachmentUrl } from '../attach.js';
import { fmtDur } from '../media.js';
import { highlight, langById } from '../highlight.js';
import { toast } from '../ui.js';
import { openViewer } from './gallery.js';

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const TRAIL = /[.,;:!?)\]}'"]+$/;

export function firstUrl(text) {
  URL_RE.lastIndex = 0;
  const m = URL_RE.exec(String(text || ''));
  return m ? m[0].replace(TRAIL, '') : '';
}

function safeHref(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' || x.protocol === 'https:' ? x.href : '';
  } catch (e) { return ''; }
}

function link(url, label) {
  const href = safeHref(url);
  if (!href) return document.createTextNode(label || url);
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer nofollow', class: 'msg-link' }, label || url);
}

/** Plain text with clickable links, as nodes. */
function linkify(text) {
  const out = [];
  let last = 0;
  URL_RE.lastIndex = 0;
  for (let m; (m = URL_RE.exec(text));) {
    const url = m[0].replace(TRAIL, '');
    if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)));
    out.push(link(url));
    last = m.index + url.length;
    URL_RE.lastIndex = last;
  }
  if (last < text.length) out.push(document.createTextNode(text.slice(last)));
  return out;
}

/* ---------- code ---------- */

const COLLAPSE_LINES = 18;

export function codeBlock(code, lang) {
  const L = langById(lang || 'plaintext');
  const pre = h('pre', { class: 'code-pre' });
  const codeEl = h('code', null);
  for (const t of highlight(code, L.id)) {
    codeEl.append(t.t === 'plain' ? document.createTextNode(t.v) : h('span', { class: 'tok-' + t.t }, t.v));
  }
  pre.append(codeEl);
  const lines = code.split('\n').length;
  const copyLabel = h('span', null, 'Copy');
  const copy = h('button', { type: 'button', class: 'code-copy', 'aria-label': 'Copy this code' }, icon('copy', 16), copyLabel);
  copy.addEventListener('click', async () => {
    if (await copyText(code)) { copyLabel.textContent = 'Copied'; setTimeout(() => { copyLabel.textContent = 'Copy'; }, 2000); }
    else toast('Select the code and copy it by hand.');
  });
  const fig = h('figure', { class: 'code-block' },
    h('figcaption', { class: 'code-head' }, h('span', { class: 'code-lang' }, L.label), h('span', { class: 'code-lines' }, lines + (lines === 1 ? ' line' : ' lines')), copy),
    pre);
  if (lines > COLLAPSE_LINES) {
    fig.classList.add('collapsed');
    const more = h('button', { type: 'button', class: 'code-more' }, 'Show all ' + lines + ' lines');
    more.addEventListener('click', () => { fig.classList.remove('collapsed'); more.remove(); });
    fig.append(more);
  }
  return fig;
}

/** Text that may contain ```fenced``` code: prose parts are linkified, fences become code blocks. */
function richText(text) {
  const parts = [];
  const re = /```([a-zA-Z0-9+#_-]{0,20})[ \t]*\n([\s\S]*?)\n?```/g;
  let last = 0;
  for (let m; (m = re.exec(text));) {
    if (m.index > last) parts.push({ prose: text.slice(last, m.index) });
    parts.push({ code: m[2], lang: m[1] });
    last = re.lastIndex;
  }
  if (last < text.length) parts.push({ prose: text.slice(last) });
  return parts.map((p) => {
    if (p.code !== undefined) return codeBlock(p.code, p.lang);
    const t = p.prose.replace(/^\n+|\n+$/g, '');
    return t ? h('p', { class: 'msg-text' }, linkify(t)) : null;
  }).filter(Boolean);
}

/* ---------- pictures ---------- */

/** An <img> that fills in once the encrypted file is fetched and opened. */
export function lazyImage(ref, alt, cls = '') {
  const img = h('img', { alt, class: cls, decoding: 'async', draggable: 'false' });
  if (ref && ref.w && ref.h) img.style.aspectRatio = ref.w + ' / ' + ref.h; // CSSOM, allowed by the CSP
  if (ref) attachmentUrl(ref).then((u) => { img.src = u; }).catch(() => { img.classList.add('broken'); img.alt = 'This picture is not available any more'; });
  return img;
}

function previewCard(p) {
  const href = safeHref(p.url);
  if (!href) return null;
  let host = '';
  try { host = new URL(href).host; } catch (e) { host = ''; }
  return h('a', { class: 'link-card', href, target: '_blank', rel: 'noopener noreferrer nofollow' },
    p.img ? lazyImage(p.img, '', 'link-card-img') : null,
    h('span', { class: 'link-card-text' },
      h('span', { class: 'link-card-site' }, p.site || host),
      p.title ? h('strong', { class: 'link-card-title' }, p.title) : null,
      p.desc ? h('span', { class: 'link-card-desc' }, p.desc) : null));
}

function mediaGrid(m, convId) {
  const items = m.items || [];
  const grid = h('div', { class: 'media-grid n' + Math.min(items.length, 4) });
  items.forEach((it, i) => {
    const label = it.kind === 'video' ? 'Play video' + (it.dur ? ', ' + fmtDur(it.dur) : '') : 'Open photo';
    const tile = h('button', { type: 'button', class: 'media-tile' + (i >= 4 ? ' extra' : ''), 'aria-label': label },
      lazyImage(it.thumb || (it.kind === 'image' ? it : null), ''),
      it.kind === 'video' ? h('span', { class: 'media-play' }, icon('play', 28), it.dur ? h('span', null, fmtDur(it.dur)) : null) : null,
      i === 3 && items.length > 4 ? h('span', { class: 'media-more' }, '+' + (items.length - 4)) : null);
    tile.addEventListener('click', () => openViewer(convId, it.id));
    grid.append(tile);
  });
  return grid;
}

/** The nodes for one message's content. */
export function messageContent(m, convId) {
  if (m.bad) return [h('p', { class: 'msg-text bad' }, 'This message could not be opened.')];
  if (m.type === 'unknown') return [h('p', { class: 'msg-text bad' }, 'This kind of message is not supported yet. Update Commu to see it.')];
  if (m.type === 'code') return [codeBlock(m.text, m.lang)];
  if (m.type === 'media') {
    if (m.pending || m.failed) {
      const n = m.count || 0;
      return [h('p', { class: 'msg-text media-sending' }, icon('image', 20), (n === 1 ? '1 photo or video' : n + ' photos or videos') + (m.text ? ': ' + m.text : ''))];
    }
    const out = [mediaGrid(m, convId)];
    if (m.text) out.push(h('p', { class: 'msg-text' }, linkify(m.text)));
    return out;
  }
  const out = richText(m.text || '');
  if (m.preview) { const c = previewCard(m.preview); if (c) out.push(c); }
  return out;
}

/** Progress line of a bubble that is still being prepared or sent. */
export function progressLine(m) {
  const bar = h('span', { class: 'send-bar' }, h('span', { class: 'send-bar-fill' }));
  const label = h('span', null, m.status || 'Sending...');
  const el = h('span', { class: 'send-progress', role: 'status' }, label, bar);
  const set = (mm) => { label.textContent = mm.status || 'Sending...'; bar.firstChild.style.width = Math.round((mm.progress || 0) * 100) + '%'; };
  set(m);
  return { el, set };
}

export { clear };
