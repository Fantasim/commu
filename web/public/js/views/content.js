// What is inside a message bubble: text with safe links (and a link preview), a grid of photos/videos, or a block of
// code with colours. Everything comes from the other person, so it is only ever put on screen as text nodes, links
// are http(s) only and open in a new tab with no referrer, and files become blob: URLs of a few safe types.
import { h, icon, clear, copyText } from '../dom.js';
import { attachmentUrl } from '../attach.js';
import { fmtDur } from '../media.js';
import { highlight, langById } from '../highlight.js';
import { toast } from '../ui.js';
import { openViewer } from './gallery.js';
import { voicePlayer } from '../voice.js';
import { stickerView, gifView } from '../fun.js';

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

/** "youtube.com/watch?v=dQw4w9..." on one line, the whole address in the tooltip; it opens the link. */
function shortLink(url) {
  const href = safeHref(url);
  if (!href) return h('p', { class: 'msg-text' }, url);
  const u = new URL(href);
  const rest = (u.pathname === '/' ? '' : u.pathname) + u.search;
  return h('a', { class: 'msg-link short-link', href, target: '_blank', rel: 'noopener noreferrer nofollow', title: href },
    h('span', { class: 'short-host' }, u.host.replace(/^www\./, '')), rest ? h('span', { class: 'short-rest' }, rest) : null);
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

const postDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Tap to play a YouTube video inside the chat. Nothing is loaded from YouTube before the tap. */
function youtubePlayer(p, href) {
  const box = h('div', { class: 'embed-media' },
    p.img ? lazyImage(p.img, '', 'embed-img') : h('div', { class: 'embed-img empty' }),
    h('span', { class: 'embed-play' }, icon('play', 34)));
  const play = h('button', { type: 'button', class: 'embed-btn', 'aria-label': 'Play the video here: ' + (p.title || 'YouTube video') }, box);
  play.addEventListener('click', () => {
    const frame = h('iframe', {
      class: 'embed-frame', title: p.title || 'YouTube video', allowfullscreen: true,
      allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen',
      referrerpolicy: 'strict-origin-when-cross-origin', // YouTube refuses to play without knowing the site
      sandbox: 'allow-scripts allow-same-origin allow-presentation allow-popups',
      src: 'https://www.youtube-nocookie.com/embed/' + p.embed.id + '?autoplay=1&rel=0&modestbranding=1'
    });
    play.replaceWith(frame);
  });
  return h('div', { class: 'embed-wrap' }, play,
    h('p', { class: 'embed-note' }, 'Plays from YouTube when you tap it. ', h('a', { href, target: '_blank', rel: 'noopener noreferrer nofollow' }, 'Open on YouTube')));
}

function previewCard(p) {
  const href = safeHref(p.url);
  if (!href) return null;
  let host = '';
  try { host = new URL(href).host.replace(/^www\./, ''); } catch (e) { host = ''; }
  const site = p.site || host;
  const titleLink = (text) => h('a', { class: 'card-title', href, target: '_blank', rel: 'noopener noreferrer nofollow' }, text);

  if (p.kind === 'post') { // a post on X (or similar): author, full text, photos, date
    const pics = [p.img, ...(p.imgs || [])].filter(Boolean);
    return h('div', { class: 'link-card rich post' },
      h('div', { class: 'post-head' },
        h('span', { class: 'post-who' }, h('strong', null, p.author || site), p.handle ? h('span', { class: 'muted' }, ' ' + p.handle) : null),
        h('span', { class: 'post-site' }, site)),
      p.text ? h('p', { class: 'post-text' }, linkify(p.text)) : (p.desc ? h('p', { class: 'post-text' }, p.desc) : null),
      pics.length ? h('a', { class: 'post-pics n' + Math.min(pics.length, 4), href, target: '_blank', rel: 'noopener noreferrer nofollow', 'aria-label': 'Open the post' },
        pics.map((r) => lazyImage(r, ''))) : null,
      h('div', { class: 'post-foot' },
        p.date && !isNaN(Date.parse(p.date)) ? h('span', { class: 'muted' }, postDate.format(new Date(p.date))) : null,
        h('a', { href, target: '_blank', rel: 'noopener noreferrer nofollow' }, 'Open on ' + site)));
  }

  if (p.kind === 'video' && p.embed) { // YouTube: big picture, play inside the chat on tap
    return h('div', { class: 'link-card rich video' }, youtubePlayer(p, href),
      h('div', { class: 'card-body' },
        h('span', { class: 'card-site' }, [site, p.author].filter(Boolean).join(' · ')),
        p.title ? titleLink(p.title) : null));
  }

  if ((p.large || p.kind === 'video') && p.img) { // a big picture on top
    return h('a', { class: 'link-card rich large' + (p.kind === 'video' ? ' video' : ''), href, target: '_blank', rel: 'noopener noreferrer nofollow' },
      h('span', { class: 'embed-media' }, lazyImage(p.img, '', 'embed-img'), p.kind === 'video' ? h('span', { class: 'embed-play' }, icon('play', 34)) : null),
      h('span', { class: 'card-body' },
        h('span', { class: 'card-site' }, [site, p.author].filter(Boolean).join(' · ')),
        p.title ? h('strong', { class: 'card-title' }, p.title) : null,
        p.desc ? h('span', { class: 'link-card-desc' }, p.desc) : null));
  }

  return h('a', { class: 'link-card', href, target: '_blank', rel: 'noopener noreferrer nofollow' },
    p.img ? lazyImage(p.img, '', 'link-card-img') : null,
    h('span', { class: 'link-card-text' },
      h('span', { class: 'link-card-site' }, site),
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
    tile.addEventListener('click', () => openViewer(convId, it.id, { from: tile }));
    grid.append(tile);
  });
  return grid;
}

/** The nodes for one message's content. */
export function messageContent(m, convId) {
  if (m.bad) return [h('p', { class: 'msg-text bad' }, 'This message could not be opened.')];
  if (m.type === 'unknown') return [h('p', { class: 'msg-text bad' }, 'This kind of message is not supported yet. Update Commu to see it.')];
  if (m.type === 'code') return [codeBlock(m.text, m.lang)];
  if (m.type === 'sticker') return [stickerView(m.sticker)];
  if (m.type === 'gif') return [gifView(m)];
  if (m.type === 'voice') return [voicePlayer(m.item || {}, { sending: !!(m.pending || m.failed) })];
  if (m.type === 'media') {
    if (m.pending || m.failed) {
      const n = m.count || 0;
      return [h('p', { class: 'msg-text media-sending' }, icon('image', 20), (n === 1 ? '1 photo or video' : n + ' photos or videos') + (m.text ? ': ' + m.text : ''))];
    }
    const out = [mediaGrid(m, convId)];
    if (m.text) out.push(h('p', { class: 'msg-text' }, linkify(m.text)));
    return out;
  }
  const text = (m.text || '').trim();
  const card = m.preview ? previewCard(m.preview) : null;
  // A link sent on its own: a short, tidy address (domain + start of the path, one line) above the card.
  const linkOnly = card && text && firstUrl(text) === text;
  const out = linkOnly ? [shortLink(text)] : richText(m.text || '');
  if (card) out.push(card);
  return out;
}

/**
 * While a message goes out, its bubble only shows a small clock where the ticks will be (see thread.js). Photos,
 * videos and voice messages also get a thin progress line, with no words: only a long video being made smaller
 * says "Keep this screen open", because closing it would stop the sending.
 */
export function progressLine(m) {
  if (m.type !== 'media' && m.type !== 'voice') return { el: null, set() {} };
  const fill = h('span', { class: 'send-bar-fill' });
  const note = h('span', { class: 'send-note', hidden: true });
  const el = h('span', { class: 'send-progress', role: 'progressbar', 'aria-label': 'Sending', 'aria-valuemin': '0', 'aria-valuemax': '100' },
    h('span', { class: 'send-bar' }, fill), note);
  const set = (mm) => {
    const pct = Math.round((mm.progress || 0) * 100);
    fill.style.width = pct + '%';
    el.setAttribute('aria-valuenow', String(pct));
    const keep = /keep this screen open/i.test(mm.status || '');
    note.hidden = !keep;
    note.textContent = keep ? 'Keep this screen open' : '';
  };
  set(m);
  return { el, set };
}

export { clear };
