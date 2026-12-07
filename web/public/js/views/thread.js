// The conversation: message list, composer, header with safety number and clear history.
import * as C from '../crypto.js';
import { h, icon, avatar, clear, append, fmtTime, dayKey, dayLabel } from '../dom.js';
import { S, on, rec, messagesOf, loadMessages, sendDraft, retrySend, discardFailed, markRead, clearConversation, peerStatus, markVerified, tickOf, isTyping, sendTyping } from '../store.js';
import { help, menu, confirmDialog, toast, openDialog } from '../ui.js';
import { get, plainError } from '../api.js';
import { messageContent, progressLine, firstUrl, codeBlock } from './content.js';
import { openGallery } from './gallery.js';
import { isImageFile, isVideoFile, MAX_ITEMS, prepareThumb } from '../media.js';
import { LANGS, detectLang } from '../highlight.js';
import { peerAvatar } from '../profile.js';
import { startCall, getCall } from '../calls.js';
import { goList } from '../router.js';
import { getTextSize, setTextSize, SIZES } from '../prefs.js';

const MAX_CHARS = 12000;
const MAX_BYTES = 30000; // stays under the server's ciphertext limit after padding and base64

const tooLong = (text) => new TextEncoder().encode(text).length > MAX_BYTES;

/* ---------- message list ---------- */

export function createMessageList(convId, { compact = false } = {}) {
  const el = h('div', { class: 'msgs' + (compact ? ' compact' : ''), role: 'log', 'aria-live': 'polite', 'aria-label': 'Messages', tabindex: '0' });
  let stick = true;
  // When the person has scrolled up, a new message does not yank the view: a button says it is there.
  const jump = h('button', { type: 'button', class: 'jump-new', hidden: true }, icon('chevronDown', 18), h('span', null, 'New message'));
  jump.addEventListener('click', () => { el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); jump.hidden = true; });
  el.addEventListener('scroll', () => {
    stick = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    if (stick) jump.hidden = true;
  });
  // Pictures arrive after the bubble is drawn: keep the newest message in view while they load.
  el.addEventListener('load', () => { if (stick) el.scrollTop = el.scrollHeight; }, true);
  // The list gets shorter when the keyboard opens, photos are chosen, or the message box grows: stay at the bottom.
  if ('ResizeObserver' in window) {
    let lastH = 0;
    new ResizeObserver(() => {
      const hgt = el.clientHeight;
      if (hgt !== lastH && stick) el.scrollTop = el.scrollHeight;
      lastH = hgt;
    }).observe(el);
  }

  function systemLine(m) {
    const who = m.sender === S.me.username ? 'You' : m.sender;
    return h('p', { class: 'sys-line' }, who + ' cleared this conversation. The history was erased on both devices.');
  }

  const TICK_WORDS = { sent: 'Sent', delivered: 'Delivered', read: 'Read' };

  /** One tick = sent (the server has it), two = delivered to their device, two in color = read. */
  function ticks(m, withWord) {
    const state = tickOf(S.convs.get(convId) || {}, m);
    return h('span', { class: 'ticks ticks-' + state, title: TICK_WORDS[state], 'aria-label': TICK_WORDS[state] },
      icon(state === 'sent' ? 'check' : 'checks', 16), withWord ? h('span', { class: 'tick-word' }, TICK_WORDS[state]) : null);
  }

  const progress = new Map(); // pending message -> its progress line, updated without redrawing the list
  const seen = new Set();     // messages already on screen: only new ones glide in
  let firstDraw = true;

  function bubble(m, lastMine) {
    const mine = m.sender === S.me.username;
    const wide = m.type === 'code' || m.type === 'media' || /```/.test(m.text || '') || !!m.preview;
    const cls = 'msg ' + (mine ? 'out' : 'in') + (m.failed ? ' failed' : '') + (m.pending ? ' pending' : '') + (wide ? ' wide' : '') + (m.type === 'media' && !m.pending && !m.failed ? ' has-media' : '');
    const stored = mine && !m.failed && !m.pending && typeof m.id === 'number';
    let status = null;
    if (m.pending) {
      const pl = progressLine(m);
      progress.set(m, pl);
      status = pl.el;
    }
    const meta = h('span', { class: 'msg-time' }, m.failed ? 'Not sent' : m.pending ? status : fmtTime(m.at),
      stored ? ticks(m, m === lastMine) : null);
    const kids = [...messageContent(m, convId), meta];
    if (m.failed) {
      kids.push(h('div', { class: 'msg-fail' },
        h('span', null, m.error || 'It could not be sent.'),
        h('button', { type: 'button', class: 'btn btn-ghost small', onclick: () => retrySend(convId, m) }, 'Try again'),
        h('button', { type: 'button', class: 'btn btn-ghost small', onclick: () => discardFailed(convId, m) }, 'Remove')));
    }
    const key = m.id;
    // mine glide in once, while sending (the stored copy then takes its place quietly); theirs when they arrive
    const fresh = !firstDraw && !seen.has(key) && !m.failed && !(mine && typeof m.id === 'number');
    seen.add(key);
    return h('div', { class: cls + (fresh ? ' arrive' : '') }, kids);
  }

  function render(detail) {
    if (detail && detail.type === 'progress') {
      const pl = progress.get(detail.tmp);
      if (pl) { pl.set(detail.tmp); return; }
    }
    progress.clear();
    const r = rec(convId);
    const prevHeight = el.scrollHeight;
    const prevTop = el.scrollTop;
    clear(el);
    el.append(h('div', { class: 'sealed-note' }, icon('lock', 16), h('span', null, 'End-to-end encrypted'),
      help('Messages are locked on your device before they leave it, and unlocked only on your friend\'s device. The server stores and carries them but has no key to read them.', 'About encryption')));
    if (r.more) {
      el.append(h('button', { type: 'button', class: 'btn btn-ghost small load-more', onclick: () => loadMessages(convId, true) }, r.loading ? 'Loading...' : 'Show earlier messages'));
    }
    const list = messagesOf(convId);
    if (!list.length && !r.loaded) el.append(h('p', { class: 'empty-note' }, 'Loading messages...'));
    else if (!list.length) el.append(h('p', { class: 'empty-note' }, 'No messages yet. Say hello. Only the two of you can read this.'));
    let day = null;
    const lastMine = [...list].reverse().find((m) => m.kind === 'msg' && m.sender === S.me.username && typeof m.id === 'number');
    for (const m of list) {
      const k = dayKey(m.at);
      if (k !== day) { day = k; el.append(h('div', { class: 'day' }, h('span', null, dayLabel(m.at)))); }
      el.append(m.kind === 'clear' ? systemLine(m) : bubble(m, lastMine));
    }
    if (detail && detail.incoming && !stick) jump.hidden = false;
    el.append(jump);
    if (r.loaded) firstDraw = false;
    if (detail && detail.older) el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
    else if (stick || (detail && detail.sent)) { el.scrollTop = el.scrollHeight; jump.hidden = true; }
    else el.scrollTop = prevTop;
  }

  const off = on('conv:' + convId, render);
  render();
  requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
  return { el, render, destroy: off };
}

/* ---------- composer: text, photos/videos, code, link preview ---------- */

/** The "Send code" dialog: a language, a big monospace box, and a live coloured preview. */
export function openCodeDialog(convId, initial = '') {
  const sel = h('select', { class: 'input', id: 'code-lang', 'aria-label': 'Language' },
    LANGS.map((l) => h('option', { value: l.id }, l.label)));
  const area = h('textarea', { class: 'input mono code-input', rows: '12', spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off',
    'aria-label': 'Your code', placeholder: 'Paste or type your code here' });
  area.value = initial;
  const look = h('div', { class: 'code-look' });
  let picked = false;
  sel.value = initial ? detectLang(initial) : 'plaintext';
  const redraw = () => { clear(look); if (area.value.trim()) look.append(codeBlock(area.value, sel.value)); };
  area.addEventListener('input', () => { if (!picked) sel.value = detectLang(area.value); redraw(); });
  area.addEventListener('keydown', (e) => { // Tab inserts spaces instead of leaving the box
    if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); area.setRangeText('  ', area.selectionStart, area.selectionEnd, 'end'); redraw(); }
  });
  sel.addEventListener('change', () => { picked = true; redraw(); });
  const err = h('p', { class: 'msg-error', hidden: true });
  const content = h('div', { class: 'stack' },
    h('label', { class: 'label', for: 'code-lang' }, 'Language'), sel, area, err,
    h('p', { class: 'hint' }, 'It is shown with colours, exactly as typed, with a Copy button. It is never run.'), look);
  redraw();
  openDialog({
    title: 'Send code', content, wide: true,
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      {
        label: 'Send code', kind: 'primary', onClick: (close) => {
          const text = area.value.replace(/\s+$/, '');
          if (!text.trim()) { err.textContent = 'There is no code to send yet.'; err.hidden = false; return; }
          if (tooLong(text)) { err.textContent = 'This is too long for one message. Send it in two parts.'; err.hidden = false; return; }
          close();
          sendDraft(convId, { kind: 'code', lang: sel.value, text });
        }
      }
    ]
  });
  area.focus();
}

export function createComposer(convId, { compact = false } = {}) {
  const conv = S.convs.get(convId);
  const area = h('textarea', {
    class: 'input composer-input', rows: '1', maxlength: String(MAX_CHARS), 'aria-label': 'Write a message to ' + conv.peer.username,
    placeholder: 'Write a message...', enterkeyhint: 'send', autocomplete: 'off', spellcheck: 'true'
  });
  const sendBtn = h('button', { type: 'submit', class: 'btn btn-primary composer-send', 'aria-label': 'Send' }, icon('send', 20), h('span', null, 'Send'));
  const picker = h('input', { type: 'file', accept: 'image/*,video/*', multiple: true, hidden: true });
  const tray = h('div', { class: 'tray', hidden: true });
  const previewBox = h('div', { class: 'compose-preview', hidden: true });
  let files = [];
  let preview = null;      // { url, title, desc, site, image } for the link in the text
  let previewFor = '';     // the link it belongs to ('' = none; '-' + url = dismissed)
  let previewTimer = 0;

  const plus = menu({
    iconName: 'plus', ariaLabel: 'Add a photo, video or code', className: 'icon-btn composer-plus',
    items: [
      { label: 'Photo or video', icon: 'image', onSelect: () => picker.click() },
      { label: 'Code', icon: 'code', onSelect: () => openCodeDialog(convId) }
    ]
  });
  // While typing on a phone, the + glides away so the message box gets the whole width; a small arrow brings it back.
  const plusWrap = h('span', { class: 'composer-plus-wrap' }, plus);
  const expand = h('button', { type: 'button', class: 'composer-expand', 'aria-label': 'Show more buttons', tabindex: '-1' }, icon('chevron', 18));
  let keepPlus = false;
  const form = h('form', { class: 'composer empty' + (compact ? ' compact' : '') },
    h('div', { class: 'composer-extras' }, tray, previewBox),
    plusWrap, expand, area, sendBtn, picker);
  function syncState() {
    const hasText = !!area.value.trim();
    form.classList.toggle('typing', !keepPlus && (document.activeElement === area || hasText));
    form.classList.toggle('empty', !hasText && !files.length);
  }
  expand.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the keyboard open
  // Tapping Send must not take the focus from the message box: on a phone that would close the keyboard.
  // So the press keeps the focus where it is, and the send happens when the finger lifts. (Safari drops the click
  // after a cancelled press, Chrome still sends it: that late click is ignored, so nothing goes out twice.)
  let pressing = false;
  let justSent = false;
  sendBtn.addEventListener('pointerdown', (e) => {
    if (document.activeElement !== area) return;
    e.preventDefault();
    pressing = true;
  });
  sendBtn.addEventListener('pointercancel', () => { pressing = false; });
  sendBtn.addEventListener('pointerleave', () => { pressing = false; });
  sendBtn.addEventListener('pointerup', (e) => {
    if (!pressing) return;
    pressing = false;
    e.preventDefault();
    justSent = true;
    setTimeout(() => { justSent = false; }, 500);
    form.requestSubmit();
  });
  sendBtn.addEventListener('click', (e) => { if (justSent) { e.preventDefault(); justSent = false; } });
  expand.addEventListener('click', () => { keepPlus = true; syncState(); });
  area.addEventListener('focus', syncState);
  area.addEventListener('blur', () => setTimeout(() => { if (!area.value.trim()) keepPlus = false; syncState(); }, 120));

  function grow() {
    area.style.height = 'auto';
    area.style.height = Math.min(area.scrollHeight, 160) + 'px';
  }

  function renderTray() {
    clear(tray);
    tray.hidden = !files.length;
    files.forEach((f, i) => {
      const thumb = isImageFile(f) ? h('img', { alt: '', class: 'tray-img' }) : h('span', { class: 'tray-video' }, icon('video', 22));
      if (thumb.tagName === 'IMG') { const u = URL.createObjectURL(f); thumb.src = u; thumb.onload = () => URL.revokeObjectURL(u); }
      const rm = h('button', { type: 'button', class: 'tray-x', 'aria-label': 'Remove ' + (f.name || 'this file') }, icon('close', 16));
      rm.addEventListener('click', () => { files.splice(i, 1); renderTray(); });
      tray.append(h('div', { class: 'tray-item' }, thumb, rm));
    });
    syncState();
    if (files.length) tray.append(h('span', { class: 'tray-note' }, files.length === 1 ? '1 file ready. Add a caption if you like, then Send.' : files.length + ' files ready. Add a caption if you like, then Send.'));
    placeholder();
  }

  // On a narrow phone with big text, a short hint fits on one line.
  function placeholder() {
    const narrow = area.clientWidth > 0 && area.clientWidth < 230;
    area.placeholder = files.length ? (narrow ? 'Caption...' : 'Add a caption (optional)...') : (narrow ? 'Message...' : 'Write a message...');
  }
  if ('ResizeObserver' in window) new ResizeObserver(placeholder).observe(area);

  function addFiles(list) {
    let refused = 0;
    for (const f of list) {
      if (!(isImageFile(f) || isVideoFile(f))) { refused++; continue; }
      if (files.length >= MAX_ITEMS) { toast('At most ' + MAX_ITEMS + ' photos or videos per message.'); break; }
      files.push(f);
    }
    if (refused) toast('Only photos and videos can be sent this way.');
    renderTray();
    area.focus();
  }
  picker.addEventListener('change', () => { addFiles([...picker.files]); picker.value = ''; });
  area.addEventListener('paste', (e) => {
    const pasted = [...(e.clipboardData ? e.clipboardData.files : [])];
    if (pasted.length) { e.preventDefault(); addFiles(pasted); }
  });
  form.addEventListener('dragover', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  form.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) { e.preventDefault(); addFiles([...e.dataTransfer.files]); } });

  /* link preview: fetched by our server for the sender only (PROTOCOL.md 4.2) */
  function renderPreview() {
    clear(previewBox);
    previewBox.hidden = !preview;
    if (!preview) return;
    const x = h('button', { type: 'button', class: 'tray-x', 'aria-label': 'Send without the preview' }, icon('close', 16));
    x.addEventListener('click', () => { previewFor = '-' + preview.url; preview = null; renderPreview(); });
    const img = h('img', { alt: '', class: 'compose-preview-img', hidden: true });
    if (preview.image) {
      prepareThumb(preview.image, 160).then((t) => { img.src = URL.createObjectURL(t.blob); img.hidden = false; }).catch(() => {});
    }
    previewBox.append(img, h('div', { class: 'compose-preview-text' },
      h('strong', null, preview.title || (preview.author ? preview.author + ' on ' + preview.site : '') || preview.site || preview.url),
      h('span', { class: 'muted' }, [preview.site, preview.author && preview.kind !== 'post' ? preview.author : ''].filter(Boolean).join(' · '))), x);
  }
  function checkLink() {
    const url = files.length ? '' : firstUrl(area.value);
    if (!url) { if (preview) { preview = null; renderPreview(); } previewFor = ''; return; }
    if (url === previewFor || '-' + url === previewFor) return;
    previewFor = url;
    get('/api/preview?url=' + encodeURIComponent(url)).then((p) => {
      if (previewFor !== url) return;
      const bytes = (b64) => { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
      preview = {
        url, title: p.title || '', desc: p.description || '', site: p.site || '', kind: p.kind || 'link', large: !!p.large,
        author: p.author || '', handle: p.handle || '', text: p.text || '', date: p.published || '',
        image: p.image ? bytes(p.image) : null, extra: (p.extra || []).slice(0, 3).map((x) => bytes(x.image)),
        embed: p.embed && p.embed.provider === 'youtube' ? { id: p.embed.id } : null
      };
      renderPreview();
    }).catch(() => { /* no preview for this link: the text goes as it is */ });
  }

  // "is typing": at most one signal every 3 s while there is text, and "stopped" when it is sent or cleared.
  let typingSentAt = 0;
  const typingStop = () => { if (typingSentAt) { sendTyping(convId, true); typingSentAt = 0; } };
  area.addEventListener('blur', () => { if (!area.value.trim()) typingStop(); });
  area.addEventListener('input', () => {
    if (area.value.trim()) {
      if (Date.now() - typingSentAt > 3000) { sendTyping(convId); typingSentAt = Date.now(); }
    } else typingStop();
    grow();
    syncState();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(checkLink, 700);
  });
  // On a phone, Enter is a new line (like Telegram and WhatsApp) and the round button sends; on a computer Enter sends
  // and Shift+Enter is a new line.
  const touchFirst = window.matchMedia && matchMedia('(pointer: coarse)').matches;
  if (touchFirst) area.setAttribute('enterkeyhint', 'enter');
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchFirst) { e.preventDefault(); form.requestSubmit(); }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const typingNow = document.activeElement === area || document.activeElement === sendBtn;
    const text = area.value.trim();
    if (!text && !files.length) return;
    if (tooLong(text)) { toast('This message is too long. Please split it in two.', 'error'); return; }
    if (files.length) sendDraft(convId, { kind: 'media', files: files.slice(), text });
    else sendDraft(convId, { kind: 'text', text, preview: preview && firstUrl(text) === preview.url ? preview : null });
    files = [];
    preview = null;
    previewFor = '';
    renderTray();
    renderPreview();
    area.value = '';
    grow();
    keepPlus = false;
    typingStop();
    if (typingNow) area.focus({ preventScroll: true }); // the keyboard stays up for the next message
    syncState();
    sendBtn.classList.remove('sent'); void sendBtn.offsetWidth; sendBtn.classList.add('sent'); // a little "whoosh"
  });
  return form;
}

/* ---------- full thread ---------- */

export function createThread(convId) {
  const conv = S.convs.get(convId);
  const name = conv.peer.username;
  S.viewing = convId;

  const list = createMessageList(convId);
  const composer = createComposer(convId);

  // The name is a button: it opens the safety number. Under it, one quiet line: online, and how safe the chat is.
  const presence = h('span', { class: 'presence-text' });
  const dot = h('span', { class: 'dot-online', 'aria-hidden': 'true', hidden: true });
  const headAv = h('span', { class: 'conv-av' }, peerAvatar(conv), dot);
  const trust = h('span', { class: 'trust' });
  const chip = h('button', { type: 'button', class: 'trust-btn', 'aria-expanded': 'false', title: 'Safety number' }, trust);
  const typingLine = h('span', { class: 'typing-line', hidden: true }, 'typing', h('span', { class: 'typing-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')));
  const titleBox = h('div', { class: 'thread-title' }, h('h1', null, name), h('div', { class: 'thread-sub' }, typingLine, presence, chip));
  function renderTyping() { // takes the place of the status line, so nothing moves
    const on = isTyping(convId);
    typingLine.hidden = !on;
    chip.hidden = on;
    presence.hidden = on;
  }
  const panel = h('section', { class: 'safety', 'aria-label': 'Safety number', hidden: true });
  let panelOpen = false;
  let numberToken = 0;

  function statusParts() {
    const s = peerStatus(conv);
    if (s === 'verified') return { cls: 'ok', icon: 'shield', text: 'Verified' };
    if (s === 'changed') return { cls: 'warn', icon: 'shieldAlert', text: 'Safety number changed' };
    return { cls: 'amber', icon: 'shield', text: 'Not verified' };
  }

  async function renderPanel() {
    clear(panel);
    const s = peerStatus(conv);
    const token = ++numberToken;
    let groups = [];
    try { groups = await C.safetyNumber(S.pub, conv.peer.pub); } catch (e) { groups = []; }
    if (token !== numberToken) return;
    const head = h('div', { class: 'safety-head' },
      h('h2', null, 'Safety number with ' + name),
      help('Compare these numbers with ' + name + ', in person or on a call. If they match, nobody (including the server) is sitting between you. You only need to do this once per friend.', 'About the safety number'));
    const grid = h('div', { class: 'safety-grid mono', 'aria-label': 'Safety number: ' + groups.join(' ') }, groups.map((g) => h('span', null, g)));
    const kids = [head];
    if (s === 'changed') {
      kids.push(h('p', { class: 'warn-box', role: 'alert' },
        name + '\'s key is different from the one you saw before. This can happen if they started over, but it could also mean someone is interfering. Check the numbers with ' + name + ' before you share anything private.'));
    }
    kids.push(grid);
    kids.push(h('div', { class: 'row' },
      h('button', {
        type: 'button', class: 'btn ' + (s === 'verified' ? 'btn-ghost' : 'btn-primary'), disabled: s === 'verified',
        onclick: () => { markVerified(conv); toast('Marked as verified.'); }
      }, s === 'verified' ? 'Verified' : 'The numbers match'),
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => togglePanel(false) }, 'Close')));
    append(panel, kids);
  }

  function togglePanel(open) {
    panelOpen = open === undefined ? !panelOpen : open;
    panel.hidden = !panelOpen;
    chip.setAttribute('aria-expanded', String(panelOpen));
    if (panelOpen) renderPanel();
  }

  function renderHead() {
    const p = statusParts();
    clear(trust);
    trust.className = 'trust trust-' + p.cls;
    trust.append(icon(p.icon, 15), h('span', null, p.text));
    const online = S.online.has(name);
    presence.textContent = online ? 'Online' : '';
    presence.className = 'presence-text' + (online ? ' on' : '');
    dot.hidden = !online;
  }

  async function askClear() {
    const ok = await confirmDialog({
      title: 'Clear history with ' + name + '?',
      message: 'This erases the encrypted messages from the server and from both devices. Either of you can do this at any time, and it cannot be undone.',
      confirmLabel: 'Erase for both of us', cancelLabel: 'Keep history', danger: true,
      extra: h('p', { class: 'note' }, name + ' will see: "You cleared this conversation."')
    });
    if (!ok) return;
    try { await clearConversation(convId); toast('History erased for both of you.'); } catch (e) { toast(plainError(e), 'error'); }
  }

  const sizeItems = SIZES.map((s) => ({ label: s.label + ' (' + s.short + ')', checked: getTextSize() === s.value, onSelect: () => setTextSize(s.value) }));

  const more = menu({
    label: 'More', iconName: 'more', ariaLabel: 'More options for this conversation', className: 'head-act',
    items: [
      { label: 'Photos, videos and links', icon: 'gallery', onSelect: () => openGallery(convId) },
      { label: 'Send code', icon: 'code', onSelect: () => openCodeDialog(convId) },
      { label: 'Safety number', icon: 'shield', onSelect: () => togglePanel(true) },
      { label: 'Text size', icon: 'text', submenu: sizeItems },
      { label: 'Clear history', icon: 'trash', danger: true, onSelect: askClear }
    ]
  });

  // Labelled buttons, compact: on a phone the word sits under the icon.
  function callBtn(kind, label, long, video) {
    return h('button', {
      type: 'button', class: 'btn btn-ghost call-btn head-act', 'aria-label': long + ' with ' + name, title: long,
      onclick: () => { if (getCall()) toast('You are already in a call.'); else startCall(convId, video); }
    }, icon(kind, 22), h('span', null, label));
  }

  const head = h('header', { class: 'thread-head' },
    h('button', { type: 'button', class: 'icon-btn back-btn', 'aria-label': 'Back to all conversations', onclick: goList }, icon('back', 24)),
    headAv,
    titleBox,
    h('div', { class: 'thread-actions' }, callBtn('phone', 'Call', 'Voice call', false), callBtn('video', 'Video', 'Video call', true), more));
  chip.addEventListener('click', () => togglePanel());

  const el = h('div', { class: 'thread' }, head, panel, list.el, composer);

  renderHead();
  const offs = [
    on('conv:' + convId, (d) => {
      if (d && d.type === 'verify') { renderHead(); if (panelOpen) renderPanel(); }
      if (d && d.type === 'avatar') headAv.replaceChildren(peerAvatar(conv), dot);
    }),
    on('presence', renderHead),
    on('typing', (id) => { if (id === convId) renderTyping(); })
  ];
  renderTyping();
  if (peerStatus(conv) === 'changed') togglePanel(true);

  const r = rec(convId);
  if (!r.loaded) loadMessages(convId).then(() => markRead(convId)).catch((e) => toast(plainError(e), 'error'));
  else markRead(convId);

  return {
    el,
    destroy() {
      offs.forEach((f) => f());
      list.destroy();
      if (S.viewing === convId) S.viewing = null;
    }
  };
}
