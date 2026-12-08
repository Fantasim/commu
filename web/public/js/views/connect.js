// Pieces shared by the get-started card, the "Add someone" dialog and Settings:
// the open invite links (one row each: copy, share, cancel) and the exact-username request.
import { h, icon, clear, copyText } from '../dom.js';
import { get, post, del, ApiError, plainError } from '../api.js';
import { sendRequest, on } from '../store.js';
import { busy, errorBox, field, menu, toast } from '../ui.js';

export const MAX_INVITES = 3;

/** The link a friend opens. The part after # never reaches the server. */
export const inviteLink = (code) => location.origin + '/#join=' + encodeURIComponent(code);

/** Reads #join=CODE, #add=TOKEN and #device=SECRET (a QR code, PROTOCOL.md 3.1) from a location hash (or any text). */
export function parseHash(text) {
  const t = String(text || '');
  const join = /[#&]join=([^&\s]+)/.exec(t);
  const add = /[#&]add=([^&\s]+)/.exec(t);
  const device = /[#&]device=([A-Za-z0-9_-]+)/.exec(t);
  const conv = /[#&]conv=([A-Za-z0-9_-]{1,64})/.exec(t); // from a tapped notification
  const dec = (v) => { try { return decodeURIComponent(v); } catch (e) { return v; } };
  return { join: join ? dec(join[1]) : '', add: add ? dec(add[1]) : '', device: device ? device[1] : '', conv: conv ? conv[1] : '' };
}

const LIFE_MS = 48 * 3600000; // an invite lives 48 hours (PROTOCOL.md 6)
const hourFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const weekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const dayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long' });

/** "Today, 09:12": when the link was made (the server gives only when it ends). */
function madeWords(expiresAt) {
  const made = new Date(expiresAt - LIFE_MS);
  const day = (d) => d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
  const now = new Date();
  const yesterday = new Date(now.getTime() - 86400000);
  const when = day(made) === day(now) ? 'Today' : day(made) === day(yesterday) ? 'Yesterday'
    : now - made < 6 * 86400000 ? weekdayFmt.format(made) : dayFmt.format(made);
  return when.charAt(0).toUpperCase() + when.slice(1) + ', ' + hourFmt.format(made);
}

/** "Expires in 47 hours"; soon = under 6 hours left. */
function lifeWords(expiresAt) {
  const left = expiresAt - Date.now();
  if (left <= 0) return { text: 'This link has expired', soon: true };
  const hrs = Math.floor(left / 3600000);
  const span = hrs >= 1 ? hrs + (hrs === 1 ? ' hour' : ' hours') : Math.max(1, Math.round(left / 60000)) + ' minutes';
  return { text: 'Expires in ' + span, soon: left < 6 * 3600000 };
}

/**
 * One invite as a row: when it was made, how long it still works, a Copy button, and a menu with Share, Show the
 * link and Cancel. The link itself shows only when asked (or when copying did not work), so the row stays calm.
 */
export function inviteRow(inv, { onCancel } = {}) {
  const link = inviteLink(inv.code);
  const life = lifeWords(inv.expires_at);
  const linkBox = h('textarea', { class: 'input mono invite-link', readonly: true, rows: '2', spellcheck: 'false', 'aria-label': 'Invitation link', hidden: true });
  linkBox.value = link;
  linkBox.addEventListener('focus', () => linkBox.select());
  const showLink = () => { linkBox.hidden = false; linkBox.focus(); linkBox.select(); };

  const copyLabel = h('span', null, 'Copy');
  const copyIcon = h('span', { class: 'copy-icon', 'aria-hidden': 'true' }, icon('copy', 17));
  const copy = h('button', { type: 'button', class: 'copy-pill', 'aria-label': 'Copy this link' }, copyIcon, copyLabel);
  let resetTimer = 0;
  copy.addEventListener('click', async () => {
    if (await copyText(link)) {
      copyLabel.textContent = 'Copied';
      copyIcon.replaceChildren(icon('check', 17));
      copy.classList.add('done');
      toast('Link copied. Paste it into a message to the person.');
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => { copyLabel.textContent = 'Copy'; copyIcon.replaceChildren(icon('copy', 17)); copy.classList.remove('done'); }, 2500);
    } else {
      showLink();
      toast('Could not copy by itself. The link is selected: press Ctrl+C, or hold it and choose Copy.', 'error');
    }
  });

  const items = [];
  if (typeof navigator.share === 'function') {
    items.push({ label: 'Share...', icon: 'upload', onSelect: () => {
      navigator.share({ title: 'Join me on Commu', text: 'Join me on Commu, a private chat for friends. This link works once:', url: link }).catch(() => { /* closed the share sheet */ });
    } });
  }
  items.push({ label: 'Show the link', icon: 'link', onSelect: showLink });
  if (onCancel) items.push({ label: 'Cancel this link', icon: 'trash', danger: true, onSelect: () => onCancel(copy) });
  const more = menu({ iconName: 'more', ariaLabel: 'More for this link', tip: 'More', className: 'icon-btn', items });

  return h('li', { class: 'inv-row' },
    h('div', { class: 'inv-main' },
      h('span', { class: 'tile tile-mint', 'aria-hidden': 'true' }, icon('link', 19)),
      h('span', { class: 'inv-text' },
        h('span', { class: 'inv-made' }, madeWords(inv.expires_at)),
        h('span', { class: 'inv-left' + (life.soon ? ' soon' : '') }, life.text)),
      copy, more),
    linkBox);
}

/**
 * All open invites as rows, newest first, and a "New link" button under them (off at the limit).
 * options.createLabel: the big button when there is no link yet; autoCreate: make the first link at once.
 */
export function createInvitePanel({ createLabel = 'Make an invitation link', showCancel = true, autoCreate = false } = {}) {
  const el = h('div', { class: 'invite-panel' });
  const err = errorBox();
  let invites = [];
  let loaded = false;
  let focusNewest = false;
  let triedAuto = false;

  async function load() {
    try { invites = await get('/api/invites'); } catch (e) { invites = []; err.set(plainError(e)); }
    loaded = true;
    if (autoCreate && !invites.length && !triedAuto) { // nothing to copy yet: make the link right away
      triedAuto = true;
      try { await post('/api/invites'); focusNewest = true; invites = await get('/api/invites'); } catch (e) { err.set(plainError(e)); }
    }
    render();
  }

  async function cancelInvite(inv, btn) {
    try { await busy(btn, 'Cancelling...', () => del('/api/invites/' + encodeURIComponent(inv.code))); toast('The link was cancelled. It no longer works.'); await load(); }
    catch (e) { err.set(plainError(e)); }
  }

  async function create(btn) {
    err.set('');
    try {
      await busy(btn, 'Making your link...', () => post('/api/invites'));
      focusNewest = true;
    } catch (e) {
      if (e instanceof ApiError && e.code === 'invite_limit') err.set('You already have ' + MAX_INVITES + ' open links, the most allowed. Cancel one to make another.');
      else err.set(plainError(e));
    }
    await load();
  }

  function render() {
    clear(el);
    if (!loaded) { el.append(h('p', { class: 'muted inv-loading' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), ' Loading your links...')); return; }
    const list = [...invites].sort((a, b) => b.expires_at - a.expires_at);
    if (!list.length) {
      const btn = h('button', { type: 'button', class: 'btn btn-primary btn-big btn-wide' }, icon('link', 20), createLabel);
      btn.addEventListener('click', () => create(btn));
      el.append(btn, err.el);
      return;
    }
    el.append(
      h('div', { class: 'grp-head' }, h('h3', { class: 'grp-label' }, list.length === 1 ? 'Your open link' : 'Your open links'),
        h('span', { class: 'grp-count' }, list.length + ' of ' + MAX_INVITES)),
      h('ul', { class: 'grp inv-list' }, list.map((inv) => inviteRow(inv, showCancel ? { onCancel: (btn) => cancelInvite(inv, btn) } : {}))));
    const full = list.length >= MAX_INVITES;
    const add = h('button', { type: 'button', class: 'btn new-link', disabled: full }, icon('plus', 18), 'New link');
    add.addEventListener('click', () => create(add));
    el.append(add);
    if (full) el.append(h('p', { class: 'hint center-text' }, MAX_INVITES + ' links at a time. Cancel one to make another.'));
    el.append(err.el);
    if (focusNewest) {
      focusNewest = false;
      const firstCopy = el.querySelector('.copy-pill');
      if (firstCopy) firstCopy.focus();
    }
  }

  render();
  load();
  // When a friend uses a link the chat appears live; refresh so a used link does not stay on screen.
  const off = on('invites', () => { if (!el.isConnected) { off(); return; } load(); });
  return { el, reload: load };
}

/** "Chat with someone already here": exact username, then they accept. */
export function usernameRequestForm({ onSent } = {}) {
  const f = field({ label: 'Username', placeholder: 'Their exact username', autocomplete: 'off' });
  f.wrap.classList.add('has-lead');
  f.wrap.prepend(h('span', { class: 'input-lead', 'aria-hidden': 'true' }, icon('user', 20)));
  const err = errorBox();
  const ok = h('p', { class: 'ok-line', role: 'status', hidden: true });
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-big btn-wide' }, icon('send', 19), 'Send request');
  const form = h('form', { class: 'stack' }, f.root, btn, err.el, ok);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = f.input.value.trim().toLowerCase();
    ok.hidden = true;
    if (!username) { err.set('Please type their name.'); f.input.focus(); return; }
    err.set('');
    try {
      await busy(btn, 'Sending...', () => sendRequest(username));
      f.input.value = '';
      clear(ok).append(h('span', { class: 'ok-mark', 'aria-hidden': 'true' }, icon('check', 16)),
        h('span', null, 'Request sent to ', h('strong', null, username), '. You can chat once they accept.'));
      ok.hidden = false;
      if (onSent) onSent(username);
    } catch (ex) { err.set(plainError(ex)); }
  });
  return { el: form, input: f.input };
}

/** Pasted contact link or token to a bare token. */
export function tokenFromText(text) {
  const t = String(text).trim();
  const m = /[#&?]add=([A-Za-z0-9_-]+)/.exec(t);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{8,}$/.test(t) ? t : null;
}

export const contactLink = (token) => location.origin + '/#add=' + token;
