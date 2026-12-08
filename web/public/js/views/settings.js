// Settings: text size, sounds, invites, devices (and adding one with a QR code), history, password note, lock and sign out.
import { h, icon, clear, copyText, fmtBytes, fmtExpiry, fmtTime } from '../dom.js';
import { get, post, del, plainError } from '../api.js';
import { S, clearAll } from '../store.js';
import { help, labelWithHelp, confirmDialog, toast, busy, section, openDialog, passwordField, errorBox } from '../ui.js';
import * as C from '../crypto.js';
import { checkKdf, strengthMeter } from './auth.js';
import { goList } from '../router.js';
import { createInvitePanel } from './connect.js';
import { openAddDevice } from './adddevice.js';
import { notificationSection } from './notifyui.js';
import { myAvatar, setMyAvatar, clearMyAvatar } from '../profile.js';
import { on } from '../store.js';
import { SIZES, getTextSize, setTextSize, getSounds, setSounds, getGifs, setGifs } from '../prefs.js';
import { play } from '../sounds.js';

const sessionDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

/**
 * Change password (PROTOCOL.md 6.1): the current password unlocks the key here (a wrong one fails on this device),
 * the key is locked again with the new one, and the server only receives the new locked copy and proofs.
 */
function openChangePassword() {
  const username = S.me.username;
  const oldF = passwordField({ label: 'Current password', autocomplete: 'current-password', noun: 'password' });
  const newF = passwordField({ label: 'New password', autocomplete: 'new-password', noun: 'password',
    helpText: 'At least ' + C.MIN_PASSPHRASE + ' characters. Three or four unrelated words are easy to remember and hard to guess. Nobody can reset it, so write it down somewhere safe at home.', helpLabel: 'About the password' });
  const new2F = passwordField({ label: 'Repeat the new password', autocomplete: 'new-password', noun: 'password' });
  const meter = strengthMeter(newF.input, () => [username]);
  const err = errorBox();
  const note = h('p', { class: 'hint' }, 'Your other devices will be signed out. Sign in there again with the new password.');
  // a hidden submit button so Enter in any box saves
  const form = h('form', { class: 'stack-lg' }, oldF.root, newF.root, meter.el, new2F.root, note, err.el, h('button', { type: 'submit', hidden: true }));
  let dlg = null;
  async function save(btn) {
    err.set('');
    if (!oldF.input.value) { err.set('Please type your current password.'); oldF.input.focus(); return; }
    const strength = meter.check();
    if (!strength.ok) { meter.update(); err.set(strength.label + '. ' + strength.hint); newF.input.focus(); return; }
    if (newF.input.value !== new2F.input.value) { err.set('The two new passwords are not the same. Please type them again.'); new2F.input.focus(); return; }
    if (newF.input.value === oldF.input.value) { err.set('The new password is the same as the current one.'); newF.input.focus(); return; }
    try {
      await busy(btn, 'Changing... this takes a moment', async () => {
        const k = await checkKdf(username);
        const old = await C.deriveFromPassphrase(oldF.input.value, C.unb64u(k.salt), k.iter);
        const me = await get('/api/me');
        let priv;
        try {
          priv = await C.unwrapIdentity(me.wrap_pass, old.kek, username, true);
          if (C.b64u(await C.rawPubFromPrivate(priv)) !== me.pub) throw new Error('mismatch');
        } catch (e) { throw new Error('wrong_current'); }
        const salt = C.randomBytes(16);
        const fresh = await C.deriveFromPassphrase(newF.input.value, salt, C.PBKDF2_ITER);
        const wrap_pass = await C.wrapIdentity(priv, fresh.kek, username);
        await post('/api/me/password', { old_auth: C.b64u(old.auth), kdf: { salt: C.b64u(salt), iter: C.PBKDF2_ITER }, auth: C.b64u(fresh.auth), wrap_pass });
      });
      dlg.close();
      toast('Your password is changed. Use the new one from now on.');
    } catch (ex) {
      err.set(ex && ex.message === 'wrong_current' ? 'Your current password is not right.' : plainError(ex));
    }
  }
  form.addEventListener('submit', (e) => { e.preventDefault(); save(dlg.foot.querySelector('.btn-primary')); });
  dlg = openDialog({
    title: 'Change password', content: form,
    actions: [
      { label: 'Cancel', kind: 'ghost' },
      { label: 'Change password', kind: 'primary', onClick: (close, btn) => save(btn) }
    ]
  });
  oldF.input.focus();
}

export function createSettings({ onLock, onSignOut }) {
  const el = h('div', { class: 'settings' });

  /* text size */
  const sizeGroup = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Text size' });
  function renderSizes() {
    clear(sizeGroup);
    for (const s of SIZES) {
      const on = getTextSize() === s.value;
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(on), class: 'seg-btn' + (on ? ' on' : '') },
        h('span', { class: 'seg-big size-' + s.value }, s.short), h('span', null, s.label));
      b.addEventListener('click', () => { setTextSize(s.value); renderSizes(); });
      sizeGroup.append(b);
    }
  }
  renderSizes();

  /* my picture */
  const picBox = h('div', { class: 'pic-row' });
  const picInput = h('input', { type: 'file', accept: 'image/*', hidden: true });
  function renderPic() {
    const choose = h('button', { type: 'button', class: 'btn btn-primary' }, icon('image', 18), S.myAvatar ? 'Change picture' : 'Choose a picture');
    choose.addEventListener('click', () => picInput.click());
    const kids = [myAvatar('xl'), h('div', { class: 'stack' }, h('div', { class: 'row' }, choose), picInput)];
    if (S.myAvatar) {
      const rm = h('button', { type: 'button', class: 'btn btn-ghost' }, 'Remove');
      rm.addEventListener('click', async () => {
        try { await busy(rm, 'Removing...', clearMyAvatar); toast('Your picture was removed.'); } catch (e) { toast(plainError(e), 'error'); }
      });
      kids[1].firstChild.append(rm);
    }
    picBox.replaceChildren(...kids);
  }
  picInput.addEventListener('change', async () => {
    const f = picInput.files[0];
    picInput.value = '';
    if (!f) return;
    const btn = picBox.querySelector('.btn-primary');
    try { await busy(btn, 'Saving...', () => setMyAvatar(f)); toast('Your picture is saved.'); }
    catch (e) { toast(e && e.message === 'picture_too_big' ? 'That picture could not be made small enough. Try another one.' : plainError(e), 'error'); }
  });
  renderPic();
  const offMe = on('me', renderPic);

  /* sounds */
  const soundGroup = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Sounds' });
  function renderSounds() {
    clear(soundGroup);
    for (const opt of [{ on: true, label: 'On' }, { on: false, label: 'Off' }]) {
      const sel = getSounds() === opt.on;
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(sel), class: 'seg-btn' + (sel ? ' on' : '') },
        h('span', { class: 'seg-big' }, opt.label));
      b.addEventListener('click', () => { setSounds(opt.on); renderSounds(); if (opt.on) play('received'); });
      soundGroup.append(b);
    }
  }
  renderSounds();

  /* GIFs and stickers: off until turned on */
  const funGroup = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'GIFs and stickers' });
  function renderFun() {
    clear(funGroup);
    for (const opt of [{ on: true, label: 'On' }, { on: false, label: 'Off' }]) {
      const sel = getGifs() === opt.on;
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(sel), class: 'seg-btn' + (sel ? ' on' : '') },
        h('span', { class: 'seg-big' }, opt.label));
      b.addEventListener('click', () => {
        setGifs(opt.on);
        renderFun();
      });
      funGroup.append(b);
    }
  }
  renderFun();
  const funHelp = 'Stickers come with Commu: nothing is fetched from outside. ' + (S.gifsServer
    ? 'GIFs come from GIPHY, through the Commu server: GIPHY sees the words you search, never who you are. The GIF you pick is locked and sent like a photo, so your friend\'s phone never contacts GIPHY.'
    : 'GIF search is not set up on this server, so only stickers are offered.');
  const tryBtn = h('button', { type: 'button', class: 'btn btn-ghost small' }, icon('sound', 18), 'Play the sounds');
  tryBtn.addEventListener('click', () => {
    ['sent', 'delivered', 'read', 'received', 'connected'].forEach((n, i) => setTimeout(() => play(n, { force: true }), i * 900));
  });

  /* invites: the LINKS, with Copy link and Cancel */
  const invites = createInvitePanel({ createLabel: 'Make an invite link' });

  /* devices */
  const sessionList = h('div', { class: 'stack' });
  async function loadSessions() {
    let list = [];
    try { list = await get('/api/sessions'); } catch (e) { toast(plainError(e), 'error'); }
    clear(sessionList);
    for (const s of list) {
      const row = h('div', { class: 'row-item' },
        h('div', { class: 'grow' }, h('div', null, s.label || 'A device'),
          h('div', { class: 'muted' }, s.current ? 'This device, in use now' : 'Last used ' + sessionDate.format(new Date(s.last_seen)))));
      if (!s.current) {
        const b = h('button', { type: 'button', class: 'btn btn-ghost small danger-text', 'aria-label': 'Sign out ' + (s.label || 'that device') }, 'Sign out');
        b.addEventListener('click', async () => {
          try { await del('/api/sessions/' + s.id); await loadSessions(); } catch (e) { toast(plainError(e), 'error'); }
        });
        row.append(b);
      } else row.append(h('span', { class: 'chip chip-ok' }, 'This device'));
      sessionList.append(row);
    }
  }

  const addDevice = h('button', { type: 'button', class: 'btn btn-primary' }, icon('device', 18), 'Add a phone or tablet');
  addDevice.addEventListener('click', () => openAddDevice({ onLinked: loadSessions }));

  /* history */
  const stats = h('div', { class: 'muted' }, 'Counting...');
  async function loadStats() {
    try {
      const s = await get('/api/stats');
      const n = (k, one, many) => k + ' ' + (k === 1 ? one : many);
      const files = s.files || 0, fileBytes = s.file_bytes || 0;
      clear(stats).append(h('ul', { class: 'stat-list' },
        h('li', null, h('span', null, n(s.conversations, 'conversation', 'conversations'))),
        h('li', null, h('span', null, n(s.messages, 'message', 'messages')), h('strong', null, fmtBytes(s.bytes))),
        h('li', null, h('span', null, n(files, 'photo, video or voice message', 'photos, videos and voice messages')), h('strong', null, fmtBytes(fileBytes))),
        h('li', { class: 'stat-total' }, h('span', null, 'In all, locked'), h('strong', null, fmtBytes(s.bytes + fileBytes)))));
    } catch (e) { stats.textContent = ''; }
  }
  const clearBtn = h('button', { type: 'button', class: 'btn btn-danger-outline' }, icon('trash', 18), 'Clear all conversations');
  clearBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Erase all conversations?',
      message: 'Every conversation is erased for you and for the people you talked to, on the server and on their devices. This cannot be undone.',
      confirmLabel: 'Yes, erase everything', cancelLabel: 'Keep everything', danger: true
    });
    if (!ok) return;
    try { await clearAll(); toast('Everything was erased.'); loadStats(); } catch (e) { toast(plainError(e), 'error'); }
  });

  const back = h('button', { type: 'button', class: 'icon-btn back-btn', 'aria-label': 'Back to all conversations', onclick: goList }, icon('back', 22));

  el.append(
    h('header', { class: 'pane-head' }, back, h('h1', null, 'Settings')),
    h('div', { class: 'pane-scroll' },
      section('Text size', h('p', { class: 'muted' }, 'Makes every word in Commu bigger. Saved on this device.'), sizeGroup),
      section('Your picture',
        h('div', { class: 'card-sub' }, labelWithHelp('Seen by the people you chat with',
          'Your picture is locked like your photos: only the people you have a conversation with can see it, not the server. It is made square and small before it is sent.', 'About your picture')),
        picBox),
      section('GIFs and stickers',
        h('div', { class: 'card-sub' }, labelWithHelp('Adds a smiley button next to the message box', funHelp, 'About GIFs and stickers')),
        h('p', { class: 'muted' }, 'Saved on this device.'), funGroup),
      section('Notifications', notificationSection()),
      section('Sounds', h('p', { class: 'muted' }, 'A short sound when you send a message, when it arrives and is read, when a message comes in, and when a new chat starts. Saved on this device.'),
        soundGroup, h('div', null, tryBtn)),
      section('Invite someone',
        h('div', { class: 'card-sub' }, labelWithHelp('Invite links',
          'Send the link to a friend. When they open it, your chat starts: they make an account if they do not have one yet. It works once and expires after 48 hours. You can have up to 3 open links at a time. Only invite people you trust.', 'About invite links')),
        invites.el),
      section('Your devices',
        h('div', { class: 'card-sub' }, labelWithHelp('Signed in on',
          'Every device where you are signed in, with your whole history. To add a phone or tablet without typing anything on it, press "Add a phone or tablet" and scan the code with its camera. You can also simply sign in there with your name and password.', 'About devices')),
        sessionList, h('div', null, addDevice)),
      section('Your history',
        h('div', { class: 'card-sub' }, labelWithHelp('Stored on the server',
          'The server holds your messages only as locked data. It cannot read them. Clearing a conversation erases it for both people.', 'About stored history')),
        stats, h('div', null, clearBtn)),
      section('Your password',
        h('div', { class: 'card-sub' }, labelWithHelp('Nobody can reset it',
          'Your password locks your key, and only you know it. Not even the person who runs Commu can reset it. If you forget it, you will need a new account, and the chats of this one stay locked for good.', 'About your password')),
        h('p', { class: 'muted' }, 'Keep your password written down somewhere safe at home.'),
        h('div', null, h('button', { type: 'button', class: 'btn btn-ghost', onclick: openChangePassword }, icon('lock', 18), 'Change password')),
        h('p', null, h('a', { href: '/security.html', target: '_blank', rel: 'noopener' }, 'How Commu keeps your chats private')),
        h('p', { class: 'source-line' }, icon('code', 18), h('span', null, 'Commu is open source. '),
          h('a', { href: 'https://github.com/Fantasim/commu', target: '_blank', rel: 'noopener noreferrer' }, 'See its code on GitHub'))),
      section('This device',
        h('p', { class: 'muted' }, 'Signed in as ' + S.me.username + '.'),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn btn-ghost', onclick: onLock }, icon('lock', 18), 'Lock now'),
          h('button', { type: 'button', class: 'btn btn-ghost', onclick: onSignOut }, 'Sign out')))
    )
  );
  loadSessions();
  loadStats();
  return { el, destroy() { offMe(); } };
}
