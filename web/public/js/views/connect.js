// Pieces shared by the get-started card, the "Add someone" dialog and Settings:
// the invite LINK (shown at once, copyable, shareable), the list of open invites, and the exact-username request.
import { h, icon, clear, copyText } from '../dom.js';
import { get, post, del, ApiError, plainError } from '../api.js';
import { sendRequest, on } from '../store.js';
import { busy, errorBox, field, help, toast } from '../ui.js';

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

function lifeWords(expiresAt) {
  const left = expiresAt - Date.now();
  if (left > 47.5 * 3600000) return 'Works once, for 48 hours.';
  if (left <= 0) return 'This link has expired.';
  const hrs = Math.floor(left / 3600000);
  return 'Works once. It expires in ' + (hrs >= 1 ? hrs + (hrs === 1 ? ' hour' : ' hours') : Math.max(1, Math.round(left / 60000)) + ' minutes') + '.';
}

let boxSeq = 0;

/** One invite: the full link in a read-only field, a big Copy link button, Share when the device has it. */
export function inviteBox(inv, { onCancel } = {}) {
  const link = inviteLink(inv.code);
  const id = 'invite-link-' + (++boxSeq);
  const input = h('textarea', { id, class: 'input mono invite-link', readonly: true, rows: '2', spellcheck: 'false' });
  input.value = link;
  input.addEventListener('focus', () => input.select());
  const status = h('p', { class: 'copy-status', role: 'status' });
  const copyLabel = h('span', null, 'Copy link');
  const copy = h('button', { type: 'button', class: 'btn btn-primary btn-big' }, icon('copy', 20), copyLabel);
  copy.addEventListener('click', async () => {
    const ok = await copyText(link);
    if (ok) {
      copyLabel.textContent = 'Copied';
      status.textContent = 'Link copied. Now paste it into a message to the person.';
      setTimeout(() => { copyLabel.textContent = 'Copy link'; }, 2500);
    } else {
      input.focus();
      input.select();
      status.textContent = 'Could not copy by itself. The link is selected: press Ctrl+C (or hold and choose Copy).';
    }
  });
  const actions = h('div', { class: 'row' }, copy);
  if (typeof navigator.share === 'function') {
    const share = h('button', { type: 'button', class: 'btn btn-ghost btn-big' }, icon('share', 20), 'Share');
    share.addEventListener('click', () => {
      navigator.share({ title: 'Join me on Commu', text: 'Join me on Commu, a private chat for friends. This link works once:', url: link }).catch(() => { /* closed the share sheet */ });
    });
    actions.append(share);
  }
  if (onCancel) {
    const cancel = h('button', { type: 'button', class: 'btn btn-ghost small danger-text', 'aria-label': 'Cancel this invite link' }, 'Cancel invite');
    cancel.addEventListener('click', () => onCancel(cancel));
    actions.append(cancel);
  }
  return h('div', { class: 'invite-box' },
    h('label', { for: id, class: 'label' }, 'Invitation link'),
    input, actions,
    h('p', { class: 'invite-note' }, lifeWords(inv.expires_at) + ' Send it only to the person you want to chat with.'),
    status);
}

/**
 * All open invites as links, newest first, plus the button to make one. Shows the link the moment it exists.
 * options.createLabel: text of the first button, options.showCancel: show "Cancel invite" on each.
 */
export function createInvitePanel({ createLabel = 'Create an invite link', showCancel = true, autoCreate = false } = {}) {
  const el = h('div', { class: 'invite-panel stack' });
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
    try { await busy(btn, 'Cancelling...', () => del('/api/invites/' + encodeURIComponent(inv.code))); await load(); } catch (e) { err.set(plainError(e)); }
  }

  async function create(btn) {
    err.set('');
    try {
      await busy(btn, 'Making your link...', () => post('/api/invites'));
      focusNewest = true;
    } catch (e) {
      if (e instanceof ApiError && e.code === 'invite_limit') err.set('You already have ' + MAX_INVITES + ' open invite links, the most allowed. Send one of these, or cancel one to make another.');
      else err.set(plainError(e));
    }
    await load();
  }

  function render() {
    clear(el);
    const list = [...invites].sort((a, b) => b.expires_at - a.expires_at);
    for (const inv of list) el.append(inviteBox(inv, showCancel ? { onCancel: (btn) => cancelInvite(inv, btn) } : {}));
    if (loaded && list.length < MAX_INVITES) {
      const label = list.length ? 'Make another link' : createLabel;
      const btn = h('button', { type: 'button', class: 'btn ' + (list.length ? 'btn-ghost' : 'btn-primary btn-big') }, icon('userPlus', 20), label);
      btn.addEventListener('click', () => create(btn));
      el.append(h('div', null, btn));
    } else if (loaded) {
      el.append(h('p', { class: 'muted' }, 'You have ' + MAX_INVITES + ' open invite links, the most allowed. Cancel one to make another.'));
    }
    el.append(err.el);
    if (focusNewest) {
      focusNewest = false;
      const firstCopy = el.querySelector('.invite-box .btn-primary');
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
  const f = field({
    label: 'Their exact username', placeholder: 'For example: noor', autocomplete: 'off',
    helpText: 'Nobody can browse a list of members, so type the exact name your friend uses. They have to accept before anything is shared.',
    helpLabel: 'About usernames'
  });
  const err = errorBox();
  const ok = h('p', { class: 'ok-line', role: 'status', hidden: true });
  const btn = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Send request');
  const form = h('form', { class: 'stack' }, f.root, err.el, ok, h('div', null, btn));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = f.input.value.trim().toLowerCase();
    ok.hidden = true;
    if (!username) { err.set('Please type their name.'); f.input.focus(); return; }
    err.set('');
    try {
      await busy(btn, 'Sending...', () => sendRequest(username));
      f.input.value = '';
      ok.textContent = 'Request sent to ' + username + '. You can chat as soon as they accept.';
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
