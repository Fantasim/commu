// The conversation: message list, composer, header with safety number and clear history.
import * as C from '../crypto.js';
import { h, icon, avatar, clear, append, fmtTime, dayKey, dayLabel } from '../dom.js';
import { S, on, rec, messagesOf, loadMessages, sendText, discardFailed, markRead, clearConversation, peerStatus, markVerified, tickOf } from '../store.js';
import { help, menu, confirmDialog, toast } from '../ui.js';
import { plainError } from '../api.js';
import { startCall, getCall } from '../calls.js';
import { goList } from '../router.js';
import { getTextSize, setTextSize, SIZES } from '../prefs.js';

const MAX_CHARS = 3000;

/* ---------- message list ---------- */

export function createMessageList(convId, { compact = false } = {}) {
  const el = h('div', { class: 'msgs' + (compact ? ' compact' : ''), role: 'log', 'aria-live': 'polite', 'aria-label': 'Messages', tabindex: '0' });
  let stick = true;
  el.addEventListener('scroll', () => { stick = el.scrollHeight - el.scrollTop - el.clientHeight < 96; });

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

  function bubble(m, lastMine) {
    const mine = m.sender === S.me.username;
    const cls = 'msg ' + (mine ? 'out' : 'in') + (m.failed ? ' failed' : '') + (m.pending ? ' pending' : '');
    const body = m.bad
      ? h('p', { class: 'msg-text bad' }, 'This message could not be opened.')
      : h('p', { class: 'msg-text' }, m.text);
    const stored = mine && !m.failed && !m.pending && typeof m.id === 'number';
    const meta = h('span', { class: 'msg-time' }, m.failed ? 'Not sent' : m.pending ? 'Sending...' : fmtTime(m.at),
      stored ? ticks(m, m === lastMine) : null);
    const kids = [body, meta];
    if (m.failed) {
      kids.push(h('div', { class: 'msg-fail' },
        h('span', null, m.error || 'It could not be sent.'),
        h('button', { type: 'button', class: 'btn btn-ghost small', onclick: () => sendText(convId, m.text, m) }, 'Try again'),
        h('button', { type: 'button', class: 'btn btn-ghost small', onclick: () => discardFailed(convId, m) }, 'Remove')));
    }
    return h('div', { class: cls }, kids);
  }

  function render(detail) {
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
    if (detail && detail.older) el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
    else if (stick || (detail && detail.sent)) el.scrollTop = el.scrollHeight;
    else el.scrollTop = prevTop;
  }

  const off = on('conv:' + convId, render);
  render();
  requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
  return { el, render, destroy: off };
}

/* ---------- composer ---------- */

export function createComposer(convId, { compact = false } = {}) {
  const conv = S.convs.get(convId);
  const area = h('textarea', {
    class: 'input composer-input', rows: '1', maxlength: String(MAX_CHARS), 'aria-label': 'Write a message to ' + conv.peer.username,
    placeholder: 'Write a message...', enterkeyhint: 'send', autocomplete: 'off', spellcheck: 'true'
  });
  const sendBtn = h('button', { type: 'submit', class: 'btn btn-primary composer-send' }, icon('send', 18), h('span', null, 'Send'));
  const form = h('form', { class: 'composer' + (compact ? ' compact' : '') }, area, sendBtn);

  function grow() {
    area.style.height = 'auto';
    area.style.height = Math.min(area.scrollHeight, 160) + 'px';
  }
  area.addEventListener('input', grow);
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = area.value.trim();
    if (!text) return;
    area.value = '';
    grow();
    sendText(convId, text);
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

  const presence = h('span', { class: 'presence-text' });
  const chip = h('button', { type: 'button', class: 'chip', 'aria-expanded': 'false' });
  const panel = h('section', { class: 'safety', 'aria-label': 'Safety number', hidden: true });
  let panelOpen = false;
  let numberToken = 0;

  function statusParts() {
    const s = peerStatus(conv);
    if (s === 'verified') return { cls: 'ok', icon: 'shield', text: 'Verified · encrypted' };
    if (s === 'changed') return { cls: 'warn', icon: 'shieldAlert', text: 'Safety number changed' };
    return { cls: 'amber', icon: 'shield', text: 'Encrypted · not verified yet' };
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
    clear(chip);
    chip.className = 'chip chip-' + p.cls;
    chip.append(icon(p.icon, 16), h('span', null, p.text));
    const online = S.online.has(name);
    presence.textContent = online ? 'Online' : '';
    presence.className = 'presence-text' + (online ? ' on' : '');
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
    label: 'More', ariaLabel: 'More options for this conversation',
    items: [
      { label: 'Safety number', icon: 'shield', onSelect: () => togglePanel(true) },
      { label: 'Text size', icon: 'text', submenu: sizeItems },
      { label: 'Clear history', icon: 'trash', danger: true, onSelect: askClear }
    ]
  });

  function callBtn(kind, label, video) {
    return h('button', {
      type: 'button', class: 'btn btn-ghost call-btn', 'aria-label': label + ' with ' + name,
      onclick: () => { if (getCall()) toast('You are already in a call.'); else startCall(convId, video); }
    }, icon(kind, 20), h('span', null, label));
  }

  const head = h('header', { class: 'thread-head' },
    h('button', { type: 'button', class: 'icon-btn back-btn', 'aria-label': 'Back to all conversations', onclick: goList }, icon('back', 22)),
    avatar(name),
    h('div', { class: 'thread-title' }, h('h1', null, name), presence),
    h('div', { class: 'thread-actions' }, callBtn('phone', 'Voice call', false), callBtn('video', 'Video call', true), more),
    h('div', { class: 'thread-status' }, chip));
  chip.addEventListener('click', () => togglePanel());

  const el = h('div', { class: 'thread' }, head, panel, list.el, composer);

  renderHead();
  const offs = [
    on('conv:' + convId, (d) => { if (d && d.type === 'verify') { renderHead(); if (panelOpen) renderPanel(); } }),
    on('presence', renderHead)
  ];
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
