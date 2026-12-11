// The conversation: message list, composer, header with safety number and clear history.
import * as C from '../crypto.js';
import { h, icon, avatar, clear, append, fmtTime, dayKey, dayLabel } from '../dom.js';
import { S, on, rec, messagesOf, loadMessages, sendDraft, retrySend, discardFailed, markRead, clearConversation, peerStatus, markVerified, tickOf, isTyping, sendTyping, canEdit, editMessage,
  REACTIONS, react, canDelete, deleteMessage, setSaved, loadSaved, quoteOf, loadUntil, previewOf, getDraft, saveDraft, setReplyTaker } from '../store.js';
import { canRecord, startRecording, fmt as fmtDur } from '../voice.js';
import { copyText } from '../dom.js';
import { createFunPanel } from './funpicker.js';
import { getGifs } from '../prefs.js';
import { play } from '../sounds.js';
import { help, menu, confirmDialog, toast, openDialog, iconBtn } from '../ui.js';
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

/** The words a message can be found by (search). */
function searchText(m) {
  const p = m.preview || {};
  return [m.text, p.title, p.desc, p.text, p.author, p.site].filter(Boolean).join('\n').toLowerCase();
}

const EMOJI_NAMES = { '👍': 'thumbs up', '❤️': 'a heart', '😂': 'laughing', '😮': 'surprised', '😢': 'sad', '🙏': 'thank you' };

/** One short line about a message, for a reply's quote and the saved list. */
export function quoteLine(m) {
  return previewOf(m).replace(/^You: /, '') || 'Message';
}

export function createMessageList(convId, { compact = false, onEdit = null, onReply = null, unreadAtOpen = 0 } = {}) {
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
    const cls = 'msg ' + (mine ? 'out' : 'in') + (m.failed ? ' failed' : '') + (m.pending ? ' pending' : '') + (wide ? ' wide' : '') + (m.type === 'media' && !m.pending && !m.failed ? ' has-media' : '')
      + (m.type === 'sticker' ? ' sticker-msg' : '') + (m.type === 'gif' ? ' gif-msg' : '');
    const stored = mine && !m.failed && !m.pending && typeof m.id === 'number';
    let status = null;
    if (m.pending) {
      const pl = progressLine(m);
      progress.set(m, pl);
      status = pl.el;
    }
    const sending = m.pending ? h('span', { class: 'ticks ticks-pending', title: 'Sending', 'aria-label': 'Sending' }, icon('clock', 15)) : null;
    const meta = h('span', { class: 'msg-time' }, m.saved ? h('span', { class: 'saved-mark', 'aria-label': 'Saved' }, icon('starFull', 13)) : null,
      m.edited_at && !m.pending ? h('span', { class: 'edited', title: 'Edited ' + fmtTime(m.edited_at) }, 'edited') : null,
      m.failed ? 'Not sent' : fmtTime(m.at), stored ? ticks(m, m === lastMine) : sending);
    const kids = [m.reply ? quoteBox(m.reply) : null, ...messageContent(m, convId), status, reactRow(m), meta];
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
    const hit = search.hits.has(key);
    const b = h('div', { class: cls + (fresh ? ' arrive' : '') + (hit ? ' hit' : '') + (search.cur === key ? ' hit-now' : '') + (flashId === key ? ' flash' : '') + (m.reply ? ' has-quote' : '') }, kids);
    if (typeof key === 'number') { b.dataset.mid = String(key); byEl.set(b, m); }
    if (hit && search.q) markText(b, search.q);
    return b;
  }

  /* a reply shows the message it answers; a tap goes there */
  function quoteBox(id) {
    const who = h('strong', { class: 'quote-who' });
    const what = h('span', { class: 'quote-text' }, 'Loading...');
    const box = h('button', { type: 'button', class: 'quote', onclick: () => jumpTo(id) }, who, what);
    const fill = (q) => {
      if (!q) {
        box.classList.add('gone');
        box.disabled = true;
        who.textContent = '';
        what.textContent = 'This message was deleted.';
        box.setAttribute('aria-label', 'Reply to a message that was deleted');
        return;
      }
      const name = q.sender === S.me.username ? 'You' : q.sender;
      who.textContent = name;
      what.textContent = quoteLine(q);
      box.setAttribute('aria-label', 'Reply to ' + name + ': ' + what.textContent + '. Show it');
    };
    const here = messagesOf(convId).find((x) => x.id === id);
    if (here) fill(here); else quoteOf(convId, id).then(fill);
    return box;
  }

  /* reactions under a message: tap one to add the same (or take yours back) */
  function doReact(m, e) {
    react(convId, m, e).catch((er) => toast(plainError(er), 'error'));
  }
  function reactRow(m) {
    const rs = m.reactions || [];
    if (!rs.length || m.pending || m.failed) return null;
    const groups = new Map();
    for (const r of rs) groups.set(r.e, (groups.get(r.e) || []).concat(r.user));
    return h('div', { class: 'reacts' }, [...groups].map(([e, users]) => {
      const mineR = users.includes(S.me.username);
      const names = users.map((u) => (u === S.me.username ? 'you' : u));
      const label = names.join(' and ');
      return h('button', {
        type: 'button', class: 'react-chip' + (mineR ? ' mine' : ''), 'data-tip': label.charAt(0).toUpperCase() + label.slice(1),
        'aria-label': e + ' from ' + label + (mineR ? '. Remove yours' : '. Add the same'),
        onclick: () => doReact(m, mineR ? '' : e)
      }, h('span', { class: 'react-e', 'aria-hidden': 'true' }, e), users.length > 1 ? h('span', { class: 'react-n' }, String(users.length)) : null);
    }));
  }

  /* going to a message (a reply's quote, a saved message): it lights up for a moment */
  let flashId = null;
  let flashTimer = 0;
  async function jumpTo(id) {
    let b = el.querySelector('.msg[data-mid="' + id + '"]');
    if (!b) {
      let ok = false;
      try { ok = await loadUntil(convId, id); } catch (e) { ok = false; }
      if (!ok) { toast('That message is not there any more.'); return; }
      b = el.querySelector('.msg[data-mid="' + id + '"]');
      if (!b) return;
    }
    flashId = id;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { flashId = null; const x = el.querySelector('.msg.flash'); if (x) x.classList.remove('flash'); }, 1800);
    b.classList.remove('flash'); void b.offsetWidth; b.classList.add('flash');
    b.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  /* search (PROTOCOL.md 4.5): done here, on the device */
  const search = { q: '', hits: new Set(), cur: null };
  const byEl = new WeakMap();
  function markText(b, q) {
    const walker = document.createTreeWalker(b, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => n.parentElement.closest('.msg-time, button') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      const low = n.data.toLowerCase();
      if (low.length !== n.data.length) continue; // rare letters that change length: the bubble is outlined anyway
      let i = low.indexOf(q);
      if (i < 0) continue;
      const frag = document.createDocumentFragment();
      let at = 0;
      while (i >= 0) {
        frag.append(n.data.slice(at, i), h('mark', null, n.data.slice(i, i + q.length)));
        at = i + q.length;
        i = low.indexOf(q, at);
      }
      frag.append(n.data.slice(at));
      n.replaceWith(frag);
    }
  }
  function setSearch(q, hits, cur) {
    search.q = q;
    search.hits = new Set(hits);
    search.cur = cur;
    render({ search: true });
  }

  /* press and hold a message (right click on a computer): reactions, Reply, Copy, Edit, Save, Delete */
  let actionsOpen = null;
  function closeActions() { if (actionsOpen) { actionsOpen(); actionsOpen = null; } }
  function openActions(b, x, y) {
    const m = byEl.get(b);
    if (!m || m.kind !== 'msg') return false;
    const items = [];
    if (onReply) items.push({ label: 'Reply', icon: 'reply', run: () => onReply(m) });
    if (m.text) items.push({ label: 'Copy', icon: 'copy', run: () => copyText(m.text).then(() => toast('Copied.'), () => toast('Could not copy.', 'error')) });
    if (onEdit && canEdit(m)) items.push({ label: 'Edit', icon: 'pencil', run: () => onEdit(m) });
    if (!m.bad) {
      items.push(m.saved
        ? { label: 'Remove from saved', icon: 'starFull', run: () => setSaved(convId, m, false).then(() => toast('Removed from saved messages.'), (e) => toast(plainError(e), 'error')) }
        : { label: 'Save', icon: 'star', run: () => setSaved(convId, m, true).then(() => toast('Saved. Find it in the menu, under Saved messages.'), (e) => toast(plainError(e), 'error')) });
    }
    if (canDelete(m)) items.push({ label: 'Delete', icon: 'trash', danger: true, run: () => askDelete(m) });
    closeActions();
    const myE = ((m.reactions || []).find((r) => r.user === S.me.username) || {}).e || '';
    const bar = m.bad ? null : h('li', { role: 'none', class: 'react-bar' }, REACTIONS.map((e) => h('button', {
      type: 'button', role: 'menuitem', class: 'react-pick' + (myE === e ? ' on' : ''),
      'aria-label': (myE === e ? 'Remove ' : 'React with ') + (EMOJI_NAMES[e] || e), 'aria-pressed': String(myE === e),
      onclick: () => { closeActions(); doReact(m, myE === e ? '' : e); }
    }, e)));
    const pop = h('ul', { class: 'menu msg-menu', role: 'menu', 'aria-label': 'Message options', popover: 'manual' }, bar,
      items.map((it) => h('li', { role: 'none' }, h('button', {
        type: 'button', role: 'menuitem', class: 'menu-item' + (it.danger ? ' danger' : ''),
        onclick: () => { closeActions(); it.run(); }
      }, icon(it.icon, 18), h('span', { class: 'grow' }, it.label)))));
    document.body.append(pop);
    // the top layer, so a toast never covers it
    if (pop.showPopover) { try { pop.showPopover(); } catch (e) { /* plain fixed menu */ } }
    b.classList.add('picked');
    // Next to the message, never over its words: below it, or above it when there is no room, on its side.
    const r = pop.getBoundingClientRect();
    const br = b.getBoundingClientRect();
    const area = el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const below = br.bottom + 6, above = br.top - r.height - 6;
    let top = below + r.height <= area.bottom ? below : above >= area.top ? above : Math.max(area.top + 6, Math.min(y + 12, area.bottom - r.height - 6));
    const left = b.classList.contains('out') ? br.right - r.width : br.left;
    pop.style.top = Math.round(top) + 'px';
    pop.style.left = Math.round(Math.max(8, Math.min(left, vw - r.width - 8))) + 'px';
    const outside = (e) => { if (!pop.contains(e.target)) closeActions(); };
    const esc = (e) => { if (e.key === 'Escape') closeActions(); };
    setTimeout(() => { document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', esc); }, 0);
    el.addEventListener('scroll', closeActions, { once: true });
    actionsOpen = () => {
      try { if (pop.hidePopover && pop.matches(':popover-open')) pop.hidePopover(); } catch (e) { /* closed */ }
      pop.remove();
      b.classList.remove('picked');
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', esc);
    };
    const first = pop.querySelector('button');
    if (first) first.focus({ preventScroll: true });
    return true;
  }
  async function askDelete(m) {
    const ok = await confirmDialog({
      title: 'Delete this message?',
      message: 'It disappears for both of you, with its photos and videos. This cannot be undone.',
      confirmLabel: 'Delete for both of us', cancelLabel: 'Keep it', danger: true
    });
    if (!ok) return;
    try { await deleteMessage(convId, m); } catch (e) { toast(plainError(e), 'error'); }
  }

  let holdTimer = 0;
  let holdAt = null;
  let lastOpen = 0;
  const target = (e) => {
    const b = e.target.closest && e.target.closest('.msg[data-mid]');
    return b && !e.target.closest('button, a, video, input, textarea') ? b : null;
  };
  /* swipe a message to the left to answer it (phones and tablets) */
  let swipe = null; // { b, x, y, id, active, armed, arrow }
  let swipeEndedAt = 0;
  const SWIPE_AT = 56;
  function endSwipe(reply) {
    const sw = swipe;
    swipe = null;
    if (!sw || !sw.active) return;
    swipeEndedAt = Date.now();
    sw.b.classList.remove('swiping');
    sw.b.style.transform = '';
    if (sw.arrow) sw.arrow.remove();
    if (reply && sw.armed) { const m = byEl.get(sw.b); if (m && onReply) onReply(m); }
  }
  el.addEventListener('pointermove', (e) => {
    if (!swipe || e.pointerId !== swipe.id) return;
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
    if (!swipe.active) {
      if (Math.abs(dy) > 12) { swipe = null; return; }
      if (dx < -12 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        swipe.active = true;
        cancelHold();
        try { swipe.b.setPointerCapture(e.pointerId); } catch (er) { /* fine without */ }
        const br = swipe.b.getBoundingClientRect();
        swipe.arrow = h('span', { class: 'swipe-reply', 'aria-hidden': 'true' }, icon('reply', 20));
        swipe.arrow.style.top = Math.round(br.top + br.height / 2 - 18) + 'px';
        swipe.arrow.style.left = Math.round(el.getBoundingClientRect().right - 52) + 'px'; // at the edge, where the finger goes
        document.body.append(swipe.arrow);
        swipe.b.classList.add('swiping');
      } else return;
    }
    e.preventDefault();
    const d = Math.max(-90, Math.min(0, dx));
    swipe.b.style.transform = 'translateX(' + d + 'px)';
    const p = Math.min(1, -d / SWIPE_AT);
    swipe.arrow.style.opacity = String(p);
    swipe.arrow.style.transform = 'scale(' + (0.6 + p * 0.4) + ')';
    const armed = -d >= SWIPE_AT;
    if (armed && !swipe.armed && navigator.vibrate) navigator.vibrate(10);
    swipe.armed = armed;
    swipe.arrow.classList.toggle('ready', armed);
  });
  el.addEventListener('pointerup', (e) => { if (swipe && e.pointerId === swipe.id) endSwipe(true); });
  el.addEventListener('pointercancel', (e) => { if (swipe && e.pointerId === swipe.id) endSwipe(false); });
  // a swipe that ended on a photo or a quote is not also a tap on it
  el.addEventListener('click', (e) => { if (Date.now() - swipeEndedAt < 350) { e.preventDefault(); e.stopPropagation(); } }, true);

  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    const sb = e.target.closest && e.target.closest('.msg[data-mid]');
    if (sb && onReply && !e.target.closest('input, textarea, video, .voice-wave, .code-pre')) swipe = { b: sb, x: e.clientX, y: e.clientY, id: e.pointerId, active: false, armed: false, arrow: null };
    const b = target(e);
    if (!b) return;
    holdAt = { x: e.clientX, y: e.clientY };
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      if (openActions(b, holdAt.x, holdAt.y)) { lastOpen = Date.now(); if (navigator.vibrate) navigator.vibrate(12); }
    }, 480);
  });
  const cancelHold = () => clearTimeout(holdTimer);
  el.addEventListener('pointerup', cancelHold);
  el.addEventListener('pointercancel', cancelHold);
  el.addEventListener('pointermove', (e) => { if (holdAt && Math.hypot(e.clientX - holdAt.x, e.clientY - holdAt.y) > 10) cancelHold(); });
  el.addEventListener('contextmenu', (e) => { // Android sends this on a long press too: one menu only
    const b = target(e);
    if (!b) return;
    if (Date.now() - lastOpen < 1000) { e.preventDefault(); return; }
    if (openActions(b, e.clientX, e.clientY)) e.preventDefault();
  });

  /* "New messages": a line above the first message that came in since the person last looked, where the chat opens */
  let firstNew = null;       // id of the first unread message, once known
  let newPending = unreadAtOpen > 0;
  let scrolledToNew = false;
  function findFirstNew(r) {
    if (!newPending || !r.loaded) return;
    const theirs = r.list.filter((m) => m.kind === 'msg' && typeof m.id === 'number' && m.sender !== S.me.username);
    const i = theirs.length - unreadAtOpen;
    if (i < 0 && r.more && r.list.length < 400) { if (!r.loading) queueMicrotask(() => loadMessages(convId, true)); return; } // older pages first
    newPending = false;
    if (theirs.length) firstNew = theirs[Math.max(0, i)].id;
  }

  function render(detail) {
    if (detail && detail.type === 'progress') {
      const pl = progress.get(detail.tmp);
      if (pl) { pl.set(detail.tmp); return; }
    }
    progress.clear();
    const r = rec(convId);
    findFirstNew(r);
    if (detail && detail.sent) firstNew = null; // answering: the line has done its job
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
      if (m.id === firstNew) el.append(h('div', { class: 'new-line', role: 'separator' }, h('span', null, 'New messages')));
      el.append(m.kind === 'clear' ? systemLine(m) : bubble(m, lastMine));
    }
    if (detail && detail.incoming && !stick) jump.hidden = false;
    el.append(jump);
    if (r.loaded) firstDraw = false;
    const now = search.cur != null && el.querySelector('.msg[data-mid="' + search.cur + '"]');
    const line = !scrolledToNew && firstNew != null && el.querySelector('.new-line');
    if (line) {
      scrolledToNew = true;
      el.scrollTop = Math.max(0, el.scrollTop + line.getBoundingClientRect().top - el.getBoundingClientRect().top - 12);
      stick = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    } else if (newPending && r.loading) { /* still finding where the new messages start */ }
    else if (detail && detail.search && now) now.scrollIntoView({ block: 'center' });
    else if (detail && detail.search && !search.q) { el.scrollTop = el.scrollHeight; jump.hidden = true; }
    else if (detail && detail.older) el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
    else if (detail && detail.edited) el.scrollTop = prevTop;
    else if (stick || (detail && detail.sent)) { el.scrollTop = el.scrollHeight; jump.hidden = true; }
    else el.scrollTop = prevTop;
  }

  const off = on('conv:' + convId, render);
  render();
  requestAnimationFrame(() => { if (!scrolledToNew) el.scrollTop = el.scrollHeight; });
  return { el, render, setSearch, jumpTo, destroy: () => { off(); closeActions(); endSwipe(false); clearTimeout(flashTimer); } };
}

/* ---------- composer: text, photos/videos, code, link preview ---------- */

/** The "Send code" dialog: a language, a big monospace box, and a live coloured preview. */
export function openCodeDialog(convId, initial = '', { editing = null } = {}) {
  if (editing) initial = editing.text || '';
  const sel = h('select', { class: 'input', id: 'code-lang', 'aria-label': 'Language' },
    LANGS.map((l) => h('option', { value: l.id }, l.label)));
  const area = h('textarea', { class: 'input mono code-input', rows: '12', spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off',
    'aria-label': 'Your code', placeholder: 'Paste or type your code here' });
  area.value = initial;
  const look = h('div', { class: 'code-look' });
  let picked = false;
  sel.value = editing && editing.lang ? editing.lang : initial ? detectLang(initial) : 'plaintext';
  if (editing) picked = true;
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
    title: editing ? 'Edit code' : 'Send code', content, wide: true,
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      {
        label: editing ? 'Save' : 'Send code', kind: 'primary', onClick: (close) => {
          const text = area.value.replace(/\s+$/, '');
          if (!text.trim()) { err.textContent = 'There is no code to send yet.'; err.hidden = false; return; }
          if (tooLong(text)) { err.textContent = 'This is too long for one message. Send it in two parts.'; err.hidden = false; return; }
          close();
          if (editing) {
            if (text !== editing.text) editMessage(convId, { ...editing, lang: sel.value }, text).catch((e) => toast(plainError(e), 'error'));
          } else sendDraft(convId, { kind: 'code', lang: sel.value, text });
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
  const sendBtn = h('button', { type: 'submit', class: 'btn btn-primary composer-send', 'aria-label': 'Send', 'data-tip': 'Send', 'data-tip-pos': 'top' }, icon('send', 20));
  const picker = h('input', { type: 'file', accept: 'image/*,video/*', multiple: true, hidden: true });
  const tray = h('div', { class: 'tray', hidden: true });
  const previewBox = h('div', { class: 'compose-preview', hidden: true });
  let files = [];
  let preview = null;      // { url, title, desc, site, image } for the link in the text
  let previewFor = '';     // the link it belongs to ('' = none; '-' + url = dismissed)
  let previewTimer = 0;

  const plus = menu({
    iconName: 'plus', ariaLabel: 'Add a photo, video or code', tip: 'Photo, video or code', tipPos: 'top', className: 'icon-btn composer-plus', iconSize: 24,
    items: [
      { label: 'Photo or video', icon: 'image', onSelect: () => picker.click() },
      { label: 'Code', icon: 'code', onSelect: () => openCodeDialog(convId) },
      ...(canRecord() ? [{ label: 'Voice message', icon: 'mic', onSelect: () => startRec() }] : [])
    ]
  });
  // While typing on a phone, the + glides away so the message box gets the whole width; a small arrow brings it back.
  const plusWrap = h('span', { class: 'composer-plus-wrap' }, plus);
  const expand = h('button', { type: 'button', class: 'composer-expand', 'aria-label': 'Show more buttons', tabindex: '-1' }, icon('chevron', 18));
  let keepPlus = false;
  // On a phone, Enter is a new line (like Telegram and WhatsApp) and the round button sends; on a computer Enter sends.
  const touchFirst = window.matchMedia && matchMedia('(pointer: coarse)').matches;

  // Voice messages: when the box is empty the round button is a microphone.
  const voiceOk = canRecord();
  const micBtn = h('button', { type: 'button', class: 'btn btn-primary composer-send composer-mic', 'aria-label': 'Record a voice message', 'data-tip': 'Voice message', 'data-tip-pos': 'top', hidden: !voiceOk }, icon('mic', 22));
  const recTime = h('span', { class: 'rec-time' }, '0:00');
  const recBars = Array.from({ length: 24 }, () => h('i'));
  const recCancel = h('button', { type: 'button', class: 'btn btn-ghost rec-cancel', 'aria-label': 'Delete this recording' }, icon('trash', 20), h('span', null, 'Delete'));
  const recSend = h('button', { type: 'button', class: 'btn btn-primary composer-send rec-send', 'aria-label': 'Send voice message', 'data-tip': 'Send', 'data-tip-pos': 'top' }, icon('send', 20));
  const recBar = h('div', { class: 'rec-bar', role: 'status', 'aria-label': 'Recording a voice message' }, recCancel,
    h('span', { class: 'rec-dot', 'aria-hidden': 'true' }), recTime, h('span', { class: 'rec-level', 'aria-hidden': 'true' }, recBars), recSend);

  // Editing one of my messages: the box shows it, a strip above says so.
  let editing = null;
  let stash = '';          // what was typed before Edit, put back afterwards
  const editBox = h('div', { class: 'edit-strip', hidden: true });

  // Answering a message: a strip above the box shows which one; whatever is sent next answers it.
  let replyTo = 0;
  const replyBox = h('div', { class: 'edit-strip reply-strip', hidden: true });

  // GIFs and stickers (only when turned on in Settings): a smiley inside the message box opens the panel.
  const funBtn = h('button', { type: 'button', class: 'composer-fun', 'aria-label': 'GIFs and stickers', 'aria-expanded': 'false', 'data-tip': 'GIFs and stickers', 'data-tip-pos': 'top', hidden: compact || !getGifs() }, icon('smile', 22));
  const field = h('div', { class: 'composer-field' }, area, funBtn);
  let fun = null;

  const form = h('form', { class: 'composer empty' + (compact ? ' compact' : '') + (voiceOk ? ' can-voice' : '') },
    h('div', { class: 'composer-extras' }, editBox, replyBox, tray, previewBox),
    plusWrap, expand, field, sendBtn, micBtn, recBar, picker);
  form.classList.toggle('has-fun', !funBtn.hidden);
  function syncState() {
    const hasText = !!area.value.trim();
    form.classList.toggle('replying', !!replyTo && !editing);
    form.classList.toggle('typing', !keepPlus && (document.activeElement === area || hasText || !!editing));
    form.classList.toggle('empty', !hasText && !files.length && !editing);
    form.classList.toggle('editing', !!editing);
  }

  /* recording */
  let recording = null;
  let levels = [];
  async function startRec() {
    if (recording) return;
    setFun(false);
    levels = [];
    recBars.forEach((b) => { b.style.transform = 'scaleY(.15)'; });
    recTime.textContent = '0:00';
    form.classList.add('recording');
    play('recStart'); // before the microphone opens, so the beep is not in the recording
    try {
      recording = await startRecording((lvl, secs) => {
        recTime.textContent = fmtDur(secs);
        levels.push(lvl);
        if (levels.length > recBars.length) levels.shift();
        for (let i = 0; i < recBars.length; i++) {
          const v = levels[levels.length - recBars.length + i];
          recBars[i].style.transform = 'scaleY(' + (v === undefined ? 0.15 : Math.max(0.15, Math.min(1, v * 1.6))) + ')';
        }
      });
      recording.onAutoStop = () => finishRec(true);
      recSend.focus({ preventScroll: true });
    } catch (e) {
      form.classList.remove('recording');
      recording = null;
      toast(e && e.message === 'no_mic' ? 'Commu may not use the microphone. Allow it in your browser settings, then try again.' : 'Recording does not work on this device.', 'error');
    }
  }
  async function finishRec(send) {
    const r = recording;
    if (!r) return;
    recording = null;
    form.classList.remove('recording');
    if (!send) { r.cancel(); play('recCancel'); return; }
    const out = await r.stop();
    if (!out || !out.blob.size) { toast('Nothing was recorded.', 'error'); return; }
    sendDraft(convId, { kind: 'voice', ...out });
  }
  // On a phone, Send and the microphone sit in the same place: the moment a message goes, the box is empty and the
  // microphone takes Send's place, and the phone then delivers its late "click" to it. So a tap starts a recording
  // only when the finger also went down on the microphone itself, and never right after a send.
  let micArmed = false;
  let sentAt = 0;
  micBtn.addEventListener('pointerdown', () => { micArmed = Date.now() - sentAt > 400; });
  micBtn.addEventListener('pointercancel', () => { micArmed = false; });
  micBtn.addEventListener('click', (e) => {
    const byPointer = e.detail !== 0; // 0 = Enter or Space on the keyboard
    const ok = !byPointer || micArmed;
    micArmed = false;
    if (!ok || Date.now() - sentAt < 600) { e.preventDefault(); return; }
    startRec();
  });
  recCancel.addEventListener('click', () => finishRec(false));
  recSend.addEventListener('click', () => finishRec(true));
  form.cleanup = () => {
    if (recording) { recording.cancel(); recording = null; }
    window.removeEventListener('commu:gifs', onPref);
    flushDraft();
    setReplyTaker(convId, null);
  };

  /* replying */
  function startReply(m) {
    if (!m || typeof m.id !== 'number') return;
    if (editing) stopEdit();
    setReply(m.id, m);
    area.focus();
    keepDraft();
  }
  function setReply(id, m) {
    replyTo = id;
    const who = h('strong', null, 'Reply');
    const what = h('span', { class: 'reply-what' });
    const fill = (q) => {
      if (!q) { stopReply(); return; }
      who.textContent = 'Reply to ' + (q.sender === S.me.username ? 'yourself' : q.sender);
      what.textContent = quoteLine(q);
    };
    clear(replyBox).append(icon('reply', 18), h('span', { class: 'grow reply-body' }, who, what),
      h('button', { type: 'button', class: 'tray-x', 'aria-label': 'Do not reply', 'data-tip': 'Cancel reply', onclick: () => { stopReply(); keepDraft(); area.focus(); } }, icon('close', 16)));
    replyBox.hidden = false;
    if (m) fill(m); else quoteOf(convId, id).then((q) => { if (replyTo === id) fill(q); });
    syncState();
  }
  function stopReply() {
    if (!replyTo) return;
    replyTo = 0;
    replyBox.hidden = true;
    syncState();
  }
  form.startReply = startReply;
  // Anything sent from here (text, photo, voice, sticker, GIF, code) takes the reply with it.
  setReplyTaker(convId, () => { const id = replyTo; if (id) { stopReply(); keepDraft(); } return id; });

  /* unsent text stays, sealed on this device, until it is sent (PROTOCOL.md 4) */
  let draftTimer = 0;
  function flushDraft() {
    if (!draftTimer) return;
    clearTimeout(draftTimer);
    draftTimer = 0;
    saveDraft(convId, { text: editing ? stash : area.value, reply: replyTo });
  }
  function keepDraft() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(flushDraft, 400);
  }
  const pageHide = () => flushDraft();
  window.addEventListener('pagehide', pageHide);
  document.addEventListener('visibilitychange', pageHide);
  const prevCleanup = form.cleanup;
  form.cleanup = () => { prevCleanup(); window.removeEventListener('pagehide', pageHide); document.removeEventListener('visibilitychange', pageHide); };

  /* editing */
  function startEdit(m) {
    setFun(false);
    if (m.type === 'code') { openCodeDialog(convId, '', { editing: m }); return; }
    files = [];
    renderTray();
    preview = null;
    renderPreview();
    if (!editing) stash = area.value;
    stopReply();
    editing = m;
    syncState();
    clear(editBox).append(icon('pencil', 18), h('span', { class: 'grow' }, h('strong', null, 'Edit your message')),
      h('button', { type: 'button', class: 'tray-x', 'aria-label': 'Stop editing', onclick: stopEdit }, icon('close', 16)));
    editBox.hidden = false;
    area.value = m.text || '';
    grow();
    syncState();
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
  }
  function stopEdit() {
    if (!editing) return;
    editing = null;
    editBox.hidden = true;
    area.value = stash;
    stash = '';
    grow();
    syncState();
  }
  form.startEdit = startEdit;

  /* the GIFs and stickers panel */
  function setFun(on, { keyboard = false } = {}) {
    if (on && !fun) { fun = createFunPanel(convId); fun.closeBtn.addEventListener('click', () => setFun(false)); form.prepend(fun.el); }
    if (!fun) return;
    fun.setOpen(on);
    form.classList.toggle('fun-open', on);
    funBtn.setAttribute('aria-expanded', String(on));
    funBtn.replaceChildren(icon(on && touchFirst ? 'keyboard' : 'sticker', 22));
    funBtn.setAttribute('aria-label', on && touchFirst ? 'Back to the keyboard' : 'GIFs and stickers');
    if (on && touchFirst && document.activeElement === area) area.blur(); // the panel takes the keyboard's place
    if (!on && keyboard) area.focus();
  }
  funBtn.addEventListener('pointerdown', (e) => { if (document.activeElement === area && !touchFirst) e.preventDefault(); });
  funBtn.addEventListener('click', () => {
    const open = !!(fun && fun.open);
    if (open) setFun(false, { keyboard: touchFirst });
    else setFun(true);
  });
  area.addEventListener('focus', () => { if (fun && fun.open && touchFirst) setFun(false); }); // keyboard and panel never both
  form.addEventListener('keydown', (e) => { if (e.key === 'Escape' && fun && fun.open) { e.preventDefault(); setFun(false, { keyboard: true }); } });
  const onPref = (e) => {
    funBtn.hidden = compact || !e.detail;
    form.classList.toggle('has-fun', !funBtn.hidden);
    if (funBtn.hidden) setFun(false);
  };
  window.addEventListener('commu:gifs', onPref);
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
  // Someone typing in this chat has read it: catches any message that arrived without a live event.
  area.addEventListener('focus', () => { if (S.viewing === convId && !document.hidden) markRead(convId); });
  area.addEventListener('input', () => {
    if (area.value.trim() && !editing) {
      if (Date.now() - typingSentAt > 3000) { sendTyping(convId); typingSentAt = Date.now(); if (!document.hidden) markRead(convId); }
    } else typingStop();
    grow();
    syncState();
    if (!editing) keepDraft();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(checkLink, 700);
  });
  // On a phone, Enter is a new line (like Telegram and WhatsApp) and the round button sends; on a computer Enter sends
  // and Shift+Enter is a new line.
  if (touchFirst) area.setAttribute('enterkeyhint', 'enter');
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchFirst) { e.preventDefault(); form.requestSubmit(); }
    if (e.key === 'Escape' && editing) { e.preventDefault(); stopEdit(); }
    else if (e.key === 'Escape' && replyTo) { e.preventDefault(); stopReply(); keepDraft(); }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    sentAt = Date.now();
    const typingNow = document.activeElement === area || document.activeElement === sendBtn;
    const text = area.value.trim();
    if (editing) {
      const m = editing;
      if (!text) { toast('A message cannot be empty.', 'error'); return; }
      if (tooLong(text)) { toast('This message is too long.', 'error'); return; }
      stopEdit();
      if (typingNow) area.focus({ preventScroll: true });
      if (text !== (m.text || '').trim()) editMessage(convId, m, text).catch((er) => toast(plainError(er), 'error'));
      return;
    }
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
    clearTimeout(draftTimer); draftTimer = 0;
    saveDraft(convId, null);
    if (typingNow) area.focus({ preventScroll: true }); // the keyboard stays up for the next message
    syncState();
    sendBtn.classList.remove('sent'); void sendBtn.offsetWidth; sendBtn.classList.add('sent'); // a little "whoosh"
  });
  const kept = getDraft(convId);
  if (kept) {
    area.value = kept.text || '';
    if (kept.reply) setReply(kept.reply, null);
    requestAnimationFrame(grow);
    syncState();
  }
  return form;
}

/* ---------- full thread ---------- */

export function createThread(convId) {
  const conv = S.convs.get(convId);
  const name = conv.peer.username;
  S.viewing = convId;

  let composer = null;
  const unreadAtOpen = conv.unread || 0; // before it is marked read: where the "New messages" line goes
  const list = createMessageList(convId, {
    unreadAtOpen,
    onEdit: (m) => composer && composer.startEdit(m),
    onReply: (m) => composer && composer.startReply(m)
  });
  composer = createComposer(convId);

  /* saved messages of this conversation: a list to go back to them */
  async function openSaved() {
    const body = h('div', { class: 'saved-list' }, h('p', { class: 'muted' }, 'Loading...'));
    const dlg = openDialog({
      title: 'Saved messages', content: body,
      description: 'Only you see what you saved.',
      actions: [{ label: 'Close', kind: 'ghost' }]
    });
    let items;
    try { items = await loadSaved(convId); } catch (e) { clear(body).append(h('p', { class: 'msg-error' }, plainError(e))); return; }
    clear(body);
    if (!items.length) {
      body.append(h('p', { class: 'empty-note' }, 'Nothing saved yet. Press and hold a message (right click on a computer), then choose Save.'));
      return;
    }
    for (const m of items.slice().reverse()) {
      const who = m.sender === S.me.username ? 'You' : m.sender;
      body.append(h('button', {
        type: 'button', class: 'saved-item',
        onclick: () => { dlg.close(); list.jumpTo(m.id); }
      },
        h('span', { class: 'saved-top' }, h('strong', null, who), h('span', { class: 'muted' }, dayLabel(m.at) + ', ' + fmtTime(m.at))),
        h('span', { class: 'saved-text' }, quoteLine(m))));
    }
  }

  /* search in this conversation: the whole history is opened here and searched on this device */
  const sInput = h('input', { type: 'search', class: 'input search-input', placeholder: 'Search in this chat', 'aria-label': 'Search in this conversation', enterkeyhint: 'search', autocomplete: 'off' });
  const sCount = h('span', { class: 'search-count', 'aria-live': 'polite' });
  const sUp = iconBtn('chevronUp', 'Earlier match', { size: 20 });
  const sDown = iconBtn('chevronDown', 'Later match', { size: 20 });
  const sClose = iconBtn('close', 'Close search', { size: 20 });
  const searchBar = h('div', { class: 'search-bar', role: 'search', hidden: true }, icon('search', 18), sInput, sCount, sUp, sDown, sClose);
  let hits = [];
  let at = -1;
  let searchTimer = 0;
  let loadingAll = null;
  async function loadAll() {
    while (rec(convId).more) await loadMessages(convId, true);
  }
  function showHit() {
    sUp.disabled = at <= 0;
    sDown.disabled = at < 0 || at >= hits.length - 1;
    const q = sInput.value.trim().toLowerCase();
    sCount.textContent = !q ? '' : hits.length ? (hits.length - at) + ' of ' + hits.length : 'No match';
    list.setSearch(q, hits, at >= 0 ? hits[at] : null);
  }
  async function runSearch() {
    const q = sInput.value.trim().toLowerCase();
    if (!q) { hits = []; at = -1; showHit(); return; }
    if (rec(convId).more) {
      sCount.textContent = 'Searching...';
      loadingAll = loadingAll || loadAll().catch(() => {});
      await loadingAll;
      if (sInput.value.trim().toLowerCase() !== q) return;
    }
    hits = messagesOf(convId).filter((m) => m.kind === 'msg' && typeof m.id === 'number' && searchText(m).includes(q)).map((m) => m.id);
    at = hits.length - 1; // the newest match first
    showHit();
  }
  function openSearch() {
    searchBar.hidden = false;
    el.classList.add('searching');
    sInput.focus();
    sInput.select();
  }
  function closeSearch() {
    searchBar.hidden = true;
    el.classList.remove('searching');
    sInput.value = '';
    hits = []; at = -1;
    list.setSearch('', [], null);
  }
  sInput.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 220); });
  sInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (e.shiftKey) { if (at < hits.length - 1) { at++; showHit(); } } else if (at > 0) { at--; showHit(); } }
    if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
  });
  sUp.addEventListener('click', () => { if (at > 0) { at--; showHit(); } });
  sDown.addEventListener('click', () => { if (at < hits.length - 1) { at++; showHit(); } });
  sClose.addEventListener('click', closeSearch);

  // The name is a button: it opens the safety number. Under it, one quiet line: online, and how safe the chat is.
  const presence = h('span', { class: 'presence-text' });
  const dot = h('span', { class: 'dot-online', 'aria-hidden': 'true', hidden: true });
  const headAv = h('span', { class: 'conv-av' }, peerAvatar(conv), dot);
  const trust = h('span', { class: 'trust' });
  const chip = h('button', { type: 'button', class: 'trust-btn', 'aria-expanded': 'false', 'data-tip': 'Safety number' }, trust);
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
    iconName: 'more', ariaLabel: 'More options for this conversation', tip: 'More', className: 'icon-btn head-act', iconSize: 22,
    items: [
      { label: 'Search in this chat', icon: 'search', onSelect: openSearch },
      { label: 'Saved messages', icon: 'star', onSelect: openSaved },
      { label: 'Photos, videos and links', icon: 'gallery', onSelect: () => openGallery(convId) },
      { label: 'Send code', icon: 'code', onSelect: () => openCodeDialog(convId) },
      { label: 'Safety number', icon: 'shield', onSelect: () => togglePanel(true) },
      { label: 'Text size', icon: 'text', submenu: sizeItems },
      { label: 'Clear history', icon: 'trash', danger: true, onSelect: askClear }
    ]
  });

  // Round icon buttons, named in a tooltip (and for screen readers, with the person's name).
  function callBtn(kind, long, video) {
    return iconBtn(kind, long + ' with ' + name, {
      tip: long, className: 'head-act call-btn',
      onClick: () => { if (getCall()) toast('You are already in a call.'); else startCall(convId, video); }
    });
  }

  const head = h('header', { class: 'thread-head' },
    h('button', { type: 'button', class: 'icon-btn back-btn', 'aria-label': 'Back to all conversations', onclick: goList }, icon('back', 24)),
    headAv,
    titleBox,
    h('div', { class: 'thread-actions' }, callBtn('phone', 'Voice call', false), callBtn('video', 'Video call', true),
      iconBtn('search', 'Search in this chat', { tip: 'Search', size: 21, className: 'head-act only-wide-flex', onClick: () => openSearch() }),
      h('span', { class: 'head-sep only-wide-flex', 'aria-hidden': 'true' }), more));
  chip.addEventListener('click', () => togglePanel());

  const el = h('div', { class: 'thread' }, head, searchBar, panel, list.el, composer);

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
      clearTimeout(searchTimer);
      if (composer.cleanup) composer.cleanup();
      if (S.viewing === convId) S.viewing = null;
    }
  };
}
