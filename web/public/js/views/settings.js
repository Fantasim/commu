// Settings: grouped rows. Picture, text size, notifications, sounds, GIFs, invite links and devices (each in a dialog),
// password, history, lock and sign out.
import { h, icon, clear, fmtBytes } from '../dom.js';
import { get, post, del, plainError } from '../api.js';
import { S, clearAll } from '../store.js';
import { help, confirmDialog, toast, busy, openDialog, passwordField, errorBox, iconBtn, toggleSwitch, settingRow, settingGroup } from '../ui.js';
import * as C from '../crypto.js';
import { checkKdf, strengthMeter } from './auth.js';
import { goList } from '../router.js';
import { openNewConversation } from './newconv.js';
import { openAddDevice } from './adddevice.js';
import { notificationRow } from './notifyui.js';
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

/** What each sound means, with a button to hear it: people learn what they hear. */
const SOUND_LIST = [
  ['Chats', [
    ['received', 'A new message'],
    ['here', 'A new message in the chat you have open'],
    ['sent', 'Your message is sent'],
    ['delivered', 'It reached their phone or computer'],
    ['read', 'They read it'],
    ['sticker', 'You sent a sticker or a GIF'],
    ['request', 'Someone wants to chat with you'],
    ['connected', 'A new chat starts'],
    ['recStart', 'A voice message starts recording'],
    ['recCancel', 'A recording is deleted'],
    ['error', 'Something did not work']
  ]],
  ['Calls', [
    ['ring', 'Someone is calling you'],
    ['ringback', 'You are calling: waiting for an answer'],
    ['callStart', 'The call is connected'],
    ['muteOn', 'Your microphone is off'],
    ['muteOff', 'Your microphone is on again'],
    ['callEnd', 'The call has ended']
  ]]
];

function openSoundList() {
  const groups = SOUND_LIST.map(([title, list]) => settingGroup(title, list.map(([name, label]) => {
    const b = iconBtn('play', 'Play: ' + label, { tip: 'Play', size: 18, className: 'small play-sound' });
    b.addEventListener('click', () => play(name, { force: true }));
    const always = name === 'ring' || name === 'ringback';
    return settingRow({ iconName: always || name.startsWith('call') || name.startsWith('mute') ? 'phone' : 'sound',
      tint: name === 'error' ? 'red' : 'amber', label, sub: always ? 'Plays even with the sounds off' : '', end: [b] });
  })));
  openDialog({ title: 'Commu\'s sounds', className: 'dlg-add', content: h('div', { class: 'set-page' }, ...groups) });
}

/** "Your devices": every signed-in device, sign out the others, add a phone or tablet. onChange(count) after each load. */
function openDevices(onChange) {
  const list = h('ul', { class: 'grp dev-list' });
  async function load() {
    let rows = [];
    try { rows = await get('/api/sessions'); } catch (e) { toast(plainError(e), 'error'); }
    clear(list);
    for (const s of rows) {
      const label = s.label || 'A device';
      const end = [];
      if (s.current) end.push(h('span', { class: 'chip chip-ok' }, 'This device'));
      else {
        const out = iconBtn('logout', 'Sign out ' + label, { tip: 'Sign out', size: 20, className: 'danger' });
        out.addEventListener('click', async () => {
          try { await del('/api/sessions/' + s.id); toast(label + ' is signed out.'); await load(); } catch (e) { toast(plainError(e), 'error'); }
        });
        end.push(out);
      }
      list.append(h('li', null, settingRow({
        iconName: 'device', tint: s.current ? 'mint' : 'grey', label,
        sub: s.current ? 'In use now' : 'Last used ' + sessionDate.format(new Date(s.last_seen)), end
      })));
    }
    if (onChange) onChange(rows.length);
  }
  load();
  const dlg = openDialog({
    title: 'Your devices', className: 'dlg-add',
    content: h('div', { class: 'stack' },
      h('p', { class: 'lead-text with-help' }, 'Where you are signed in, with your whole history.',
        help('To add a phone or tablet without typing anything on it, press "Add a phone or tablet" and scan the code with its camera. You can also simply sign in there with your name and password.', 'About devices')),
      list),
    actions: [{ label: 'Add a phone or tablet', kind: 'primary', onClick: () => openAddDevice({ onLinked: load }) }]
  });
  dlg.foot.querySelector('.btn').prepend(icon('device', 18));
}

export function createSettings({ onLock, onSignOut }) {
  const el = h('div', { class: 'settings' });

  /* my picture and name */
  const picInput = h('input', { type: 'file', accept: 'image/*', hidden: true });
  const profile = h('div', { class: 'profile-card' });
  function renderPic() {
    const edit = iconBtn('pencil', S.myAvatar ? 'Change your picture' : 'Choose a picture', { tip: S.myAvatar ? 'Change picture' : 'Add a picture', size: 16, className: 'pic-edit', onClick: () => picInput.click() });
    const kids = [h('span', { class: 'pic-wrap' }, myAvatar('xl'), edit), h('div', { class: 'profile-text' },
      h('span', { class: 'profile-name' }, S.me.username),
      h('span', { class: 'set-sub with-help' }, 'Your picture is seen only by the people you chat with',
        help('Your picture is locked like your photos: only the people you have a conversation with can see it, not the server. It is made square and small before it is sent.', 'About your picture')))];
    if (S.myAvatar) {
      const rm = h('button', { type: 'button', class: 'link-btn small-link' }, 'Remove picture');
      rm.addEventListener('click', async () => {
        try { await busy(rm, 'Removing...', clearMyAvatar); toast('Your picture was removed.'); } catch (e) { toast(plainError(e), 'error'); }
      });
      kids[1].append(rm);
    }
    profile.replaceChildren(...kids, picInput);
  }
  picInput.addEventListener('change', async () => {
    const f = picInput.files[0];
    picInput.value = '';
    if (!f) return;
    const btn = profile.querySelector('.pic-edit');
    btn.disabled = true;
    btn.classList.add('working');
    try { await setMyAvatar(f); toast('Your picture is saved.'); }
    catch (e) { toast(e && e.message === 'picture_too_big' ? 'That picture could not be made small enough. Try another one.' : plainError(e), 'error'); }
    finally { if (btn.isConnected) { btn.disabled = false; btn.classList.remove('working'); } }
  });
  renderPic();
  const offMe = on('me', renderPic);

  /* text size: three letters A in three sizes */
  const sizeGroup = h('span', { class: 'mini-seg', role: 'radiogroup', 'aria-label': 'Text size' });
  function renderSizes() {
    clear(sizeGroup);
    for (const s of SIZES) {
      const sel = getTextSize() === s.value;
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(sel), 'aria-label': s.label, 'data-tip': s.label, class: 'mini-seg-btn size-' + s.value + (sel ? ' on' : '') }, 'A');
      b.addEventListener('click', () => { setTextSize(s.value); renderSizes(); });
      sizeGroup.append(b);
    }
  }
  renderSizes();

  /* sounds and GIFs: switches */
  const soundSwitch = toggleSwitch({ checked: getSounds(), label: 'Sounds', onChange: (v) => { setSounds(v); if (v) play('received'); } });
  const trySounds = iconBtn('play', 'Hear each sound', { size: 18, className: 'small', onClick: openSoundList });
  const funSwitch = toggleSwitch({ checked: getGifs(), label: 'GIFs and stickers', onChange: (v) => setGifs(v) });
  const funHelp = 'Stickers come with Commu: nothing is fetched from outside. ' + (S.gifsServer
    ? 'GIFs come from GIPHY, through the Commu server: GIPHY sees the words you search, never who you are. The GIF you pick is locked and sent like a photo, so your friend\'s phone never contacts GIPHY.'
    : 'GIF search is not set up on this server, so only stickers are offered.');

  /* invites and devices: rows that open a dialog, with a count */
  const inviteCount = h('span', { class: 'set-value' });
  async function countInvites() {
    try { const n = (await get('/api/invites')).length; inviteCount.textContent = n ? n + ' open' : ''; } catch (e) { inviteCount.textContent = ''; }
  }
  const offInvites = on('invites', countInvites);
  const deviceCount = h('span', { class: 'set-value' });
  const showDevices = (n) => { deviceCount.textContent = n ? String(n) : ''; };
  get('/api/sessions').then((l) => showDevices(l.length)).catch(() => {});

  /* history */
  const historyRow = settingRow({ iconName: 'database', label: 'Your history', sub: 'Counting...', end: [],
    helpText: 'The server holds your messages only as locked data. It cannot read them. Clearing a conversation erases it for both people.', helpLabel: 'About stored history' });
  const historySize = h('span', { class: 'set-value' });
  historyRow.insertBefore(historySize, null);
  async function loadStats() {
    try {
      const s = await get('/api/stats');
      const n = (k, one, many) => k + ' ' + (k === 1 ? one : many);
      const files = s.files || 0, fileBytes = s.file_bytes || 0;
      historyRow.setSub(n(s.messages, 'message', 'messages') + ' · ' + n(files, 'photo, video or voice message', 'photos, videos and voice messages'));
      historySize.textContent = fmtBytes(s.bytes + fileBytes);
    } catch (e) { historyRow.setSub(''); }
  }
  async function clearEverything() {
    const ok = await confirmDialog({
      title: 'Erase all conversations?',
      message: 'Every conversation is erased for you and for the people you talked to, on the server and on their devices. This cannot be undone.',
      confirmLabel: 'Yes, erase everything', cancelLabel: 'Keep everything', danger: true
    });
    if (!ok) return;
    try { await clearAll(); toast('Everything was erased.'); loadStats(); } catch (e) { toast(plainError(e), 'error'); }
  }

  const back = iconBtn('back', 'Back to all conversations', { tip: 'Back', size: 22, className: 'back-btn', onClick: goList });

  el.append(
    h('header', { class: 'pane-head' }, back, h('h1', null, 'Settings')),
    h('div', { class: 'pane-scroll' },
      h('div', { class: 'set-page' },
        profile,
        settingGroup('Appearance', [
          settingRow({ iconName: 'text', label: 'Text size', sub: 'Bigger words on this device', end: [sizeGroup] })
        ]),
        settingGroup('Chats', [
          notificationRow(),
          settingRow({ iconName: 'sound', tint: 'amber', label: 'Sounds', sub: 'For messages and calls. A call always rings.', end: [trySounds, soundSwitch] }),
          settingRow({ iconName: 'smile', tint: 'purple', label: 'GIFs and stickers', sub: 'Adds a button next to the message box', end: [funSwitch], helpText: funHelp, helpLabel: 'About GIFs and stickers' })
        ]),
        settingGroup('People and devices', [
          settingRow({ iconName: 'link', tint: 'mint', label: 'Invite links', sub: 'Links that start a chat with you', end: [inviteCount], onClick: () => openNewConversation() }),
          settingRow({ iconName: 'device', tint: 'blue', label: 'Your devices', sub: 'Where you are signed in', end: [deviceCount], onClick: () => openDevices(showDevices) }),
          settingRow({ iconName: 'userPlus', tint: 'blue', label: 'Add a phone or tablet', sub: 'Scan a code, nothing to type there', onClick: () => openAddDevice({ onLinked: () => get('/api/sessions').then((l) => showDevices(l.length)).catch(() => {}) }) })
        ]),
        settingGroup('Privacy', [
          settingRow({ iconName: 'key', tint: 'amber', label: 'Change password', sub: 'Nobody can reset it. Keep it written down at home.', onClick: openChangePassword }),
          settingRow({ iconName: 'shield', tint: 'mint', label: 'How Commu keeps chats private', external: true, onClick: () => window.open('/security.html', '_blank', 'noopener') })
        ], { helpText: 'Your password locks your key, and only you know it. Not even the person who runs Commu can reset it. If you forget it, you will need a new account, and the chats of this one stay locked for good.', helpLabel: 'About your password' }),
        settingGroup('Storage', [
          historyRow,
          settingRow({ iconName: 'trash', label: 'Clear all conversations', danger: true, onClick: clearEverything })
        ]),
        settingGroup('This device', [
          settingRow({ iconName: 'lock', label: 'Lock now', sub: 'Your password is needed to open Commu again', onClick: onLock }),
          settingRow({ iconName: 'logout', label: 'Sign out', danger: true, onClick: onSignOut })
        ]),
        h('p', { class: 'set-foot' }, h('span', null, 'Signed in as ' + S.me.username), h('span', { 'aria-hidden': 'true' }, '·'),
          h('span', null, 'Commu is open source'), h('span', { 'aria-hidden': 'true' }, '·'),
          h('a', { href: 'https://github.com/Fantasim/commu', target: '_blank', rel: 'noopener noreferrer' }, 'See the code')))
    )
  );
  countInvites();
  loadStats();
  return { el, destroy() { offMe(); offInvites(); } };
}
