// DOM helpers. User text is only ever inserted as text nodes. Icons are built with createElementNS.
const SVGNS = 'http://www.w3.org/2000/svg';

/** h('div', { class: 'x', onclick: fn, hidden: true, style: {color: 'red'} }, 'text', child, [more]) */
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  append(el, kids);
  return el;
}

export function append(el, kids) {
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function replace(el, ...kids) {
  clear(el);
  return append(el, kids);
}

const ICONS = {
  lock: [{ rect: [5, 11, 14, 9, 2] }, { d: 'M8 11V8a4 4 0 0 1 8 0v3' }],
  shield: [{ d: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z' }, { d: 'M8.5 12l2.5 2.5L15.5 10' }],
  shieldAlert: [{ d: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z' }, { d: 'M12 8v5M12 16v.5' }],
  phone: [{ d: 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z' }],
  video: [{ rect: [3, 6, 13, 12, 2] }, { d: 'M16 10l5-3v10l-5-3z' }],
  videoOff: [{ rect: [3, 6, 13, 12, 2] }, { d: 'M16 10l5-3v10l-5-3zM3 3l18 18' }],
  mic: [{ rect: [9, 3, 6, 11, 3] }, { d: 'M5 11a7 7 0 0 0 14 0M12 18v3' }],
  micOff: [{ rect: [9, 3, 6, 11, 3] }, { d: 'M5 11a7 7 0 0 0 14 0M12 18v3M3 3l18 18' }],
  trash: [{ d: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13' }],
  send: [{ d: 'M4 12l16-8-6 16-3-7z' }],
  key: [{ circle: [8, 15, 4] }, { d: 'M11 12l9-9M16 7l3 3' }],
  plus: [{ d: 'M12 5v14M5 12h14' }],
  chat: [{ d: 'M4 5h16v11H9l-5 4z' }],
  back: [{ d: 'M15 5l-7 7 7 7' }],
  close: [{ d: 'M6 6l12 12M18 6L6 18' }],
  more: [{ circle: [5, 12, 1.2] }, { circle: [12, 12, 1.2] }, { circle: [19, 12, 1.2] }],
  check: [{ d: 'M5 12.5l4.5 4.5L19 7.5' }],
  copy: [{ rect: [9, 9, 11, 11, 2] }, { d: 'M5 15V6a2 2 0 0 1 2-2h9' }],
  download: [{ d: 'M12 4v11M7 11l5 5 5-5M5 20h14' }],
  gear: [{ circle: [12, 12, 3] }, { d: 'M19 10.3L21.5 10.6V13.4L19 13.7L18.2 15.7L19.7 17.7L17.7 19.7L15.7 18.2L13.7 19L13.4 21.5H10.6L10.3 19L8.3 18.2L6.3 19.7L4.3 17.7L5.8 15.7L5 13.7L2.5 13.4V10.6L5 10.3L5.8 8.3L4.3 6.3L6.3 4.3L8.3 5.8L10.3 5L10.6 2.5H13.4L13.7 5L15.7 5.8L17.7 4.3L19.7 6.3L18.2 8.3Z' }],
  chevron: [{ d: 'M9 6l6 6-6 6' }],
  chevronDown: [{ d: 'M6 9l6 6 6-6' }],
  text: [{ d: 'M4 19L10 5l6 14M6.5 14h7M17 12h4M19 10v4' }],
  user: [{ circle: [12, 8, 4] }, { d: 'M4 21a8 8 0 0 1 16 0' }],
  link: [{ d: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1' }],
  endcall: [{ d: 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z' }],
  minimize: [{ d: 'M5 9l7 7 7-7' }],
  flip: [{ d: 'M19.5 10A8 8 0 0 0 5.3 7.6L4 9.5M4 4.5v5h5' }, { d: 'M4.5 14a8 8 0 0 0 14.2 2.4l1.3-1.9M20 19.5v-5h-5' }],
  eye: [{ d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' }, { circle: [12, 12, 3] }],
  eyeOff: [{ d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' }, { circle: [12, 12, 3] }, { d: 'M3 3l18 18' }],
  share: [{ circle: [18, 5, 3] }, { circle: [6, 12, 3] }, { circle: [18, 19, 3] }, { d: 'M8.6 10.7l6.8-4M8.6 13.3l6.8 4' }],
  userPlus: [{ circle: [9, 8, 4] }, { d: 'M2 21a7 7 0 0 1 14 0M19 8v6M16 11h6' }],
  clock: [{ circle: [12, 12, 9] }, { d: 'M12 7v5l3 2' }],
  device: [{ rect: [7, 3, 10, 18, 2] }, { d: 'M11 17.5h2' }],
  checks: [{ d: 'M2 12.5l4.5 4.5L16 7.5' }, { d: 'M11 16.5l.5.5L21 7.5' }],
  sound: [{ d: 'M4 9h4l5-4v14l-5-4H4z' }, { d: 'M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11' }],
  play: [{ d: 'M8 5.5v13l11-6.5z' }],
  pause: [{ d: 'M8 5v14M16 5v14' }],
  keyboard: [{ rect: [2.5, 6, 19, 12, 2.5] }, { d: 'M6.5 10h.01M9.5 10h.01M12.5 10h.01M15.5 10h.01M17.5 10h.01M6.5 13h.01M17.5 13h.01M9 15h6' }],
  sticker: [{ d: 'M20 12.5V7a3 3 0 0 0-3-3H7a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h5.5z' }, { d: 'M12.5 20L20 12.5h-4.5a3 3 0 0 0-3 3z' }, { d: 'M9 9.5h.01M15 9.5h.01' }, { d: 'M8.5 13.5a4.5 4.5 0 0 0 4 1.6' }],
  gif: [{ rect: [3, 5, 18, 14, 3] }, { d: 'M10 10H8.5a1.5 1.5 0 0 0-1.5 1.5v1A1.5 1.5 0 0 0 8.5 14H10v-2H9M13 10v4M16 14v-4h2M16 12h1.5' }],
  search: [{ circle: [11, 11, 6.5] }, { d: 'M16 16l4.5 4.5' }],
  pencil: [{ d: 'M4 20l1-4.5L16 4.5a2.1 2.1 0 0 1 3 3L8 18.5z' }, { d: 'M14 6.5l3 3' }],
  chevronUp: [{ d: 'M6 15l6-6 6 6' }],
  alert: [{ circle: [12, 12, 9] }, { d: 'M12 7.5v5.5M12 16.5v.01' }],
  image: [{ rect: [3, 4, 18, 16, 2] }, { circle: [9, 10, 2] }, { d: 'M21 16l-5-5-9 9' }],
  code: [{ d: 'M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14' }],
  gallery: [{ rect: [3, 3, 8, 8, 1.5] }, { rect: [13, 3, 8, 8, 1.5] }, { rect: [3, 13, 8, 8, 1.5] }, { rect: [13, 13, 8, 8, 1.5] }],
  info: [{ circle: [12, 12, 9] }, { d: 'M12 11v5.5M12 7.5v.01' }],
  bell: [{ d: 'M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0' }],
  logout: [{ d: 'M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l-5-5 5-5M5 12h11' }],
  database: [{ d: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3' }],
  smile: [{ circle: [12, 12, 9] }, { d: 'M8.5 14a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01' }],
  external: [{ d: 'M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4' }],
  upload: [{ d: 'M12 15V3M7.5 7.5L12 3l4.5 4.5M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7' }],
  reply: [{ d: 'M10 8L5 12.5 10 17' }, { d: 'M5 12.5h9.5a4.5 4.5 0 0 1 4.5 4.5v1' }],
  star: [{ d: 'M12 3.6l2.6 5.2 5.8.9-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.9z' }],
  starFull: [{ d: 'M12 3.6l2.6 5.2 5.8.9-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.9z', fill: true }],
  at: [{ circle: [12, 12, 4] }, { d: 'M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8' }]
};

export function icon(name, size = 20) {
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('icon');
  for (const part of ICONS[name] || []) {
    let node;
    if (part.d) { node = document.createElementNS(SVGNS, 'path'); node.setAttribute('d', part.d); if (part.fill) node.setAttribute('fill', 'currentColor'); }
    else if (part.rect) {
      node = document.createElementNS(SVGNS, 'rect');
      ['x', 'y', 'width', 'height', 'rx'].forEach((a, i) => node.setAttribute(a, String(part.rect[i])));
    } else if (part.circle) {
      node = document.createElementNS(SVGNS, 'circle');
      ['cx', 'cy', 'r'].forEach((a, i) => node.setAttribute(a, String(part.circle[i])));
    }
    if (node) svg.append(node);
  }
  return svg;
}

export function initials(name) {
  return (name || '?').trim().slice(0, 1).toUpperCase();
}

export function avatarClass(name) {
  let n = 0;
  for (const ch of name || '') n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return 'av av-' + (n % 4);
}

export function avatar(name, size = '') {
  return h('span', { class: avatarClass(name) + (size ? ' av-' + size : ''), 'aria-hidden': 'true' }, initials(name));
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const dateYearFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
const shortFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });

export const fmtTime = (ms) => timeFmt.format(new Date(ms));

export function dayKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
}

export function dayLabel(ms) {
  const today = Date.now();
  if (dayKey(ms) === dayKey(today)) return 'Today';
  if (dayKey(ms) === dayKey(today - 86400000)) return 'Yesterday';
  const d = new Date(ms);
  return d.getFullYear() === new Date(today).getFullYear() ? dateFmt.format(d) : dateYearFmt.format(d);
}

/** Short label for the conversation list: time today, otherwise the date. */
export function listStamp(ms) {
  if (!ms) return '';
  return dayKey(ms) === dayKey(Date.now()) ? fmtTime(ms) : shortFmt.format(new Date(ms));
}

export function fmtDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  const hh = Math.floor(m / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return hh ? hh + ':' + pad(m % 60) + ':' + pad(s % 60) : pad(m) + ':' + pad(s % 60);
}

export function fmtBytes(n) {
  if (n < 1024) return n + ' bytes';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

export function fmtExpiry(ms) {
  const left = ms - Date.now();
  if (left <= 0) return 'Expired';
  const hrs = Math.floor(left / 3600000);
  if (hrs >= 1) return 'Expires in ' + hrs + (hrs === 1 ? ' hour' : ' hours');
  return 'Expires in ' + Math.max(1, Math.round(left / 60000)) + ' minutes';
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = h('textarea', { 'aria-hidden': 'true', class: 'sr-only' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    ta.remove();
    return ok;
  }
}

export function downloadText(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
