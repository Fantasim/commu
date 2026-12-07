// Door (site password), sign in, create account (from an invite link, or with a typed code), unlock, a device added
// with a QR code, and the "this invite no longer works" screen. No step counters anywhere.
// Accounts are a name and a password: there is no recovery (PROTOCOL.md 1).
import * as C from '../crypto.js';
import { h, icon, clear } from '../dom.js';
import { get, post, plainError, ApiError } from '../api.js';
import { saveIdentity } from '../keystore.js';
import { field, passwordField, errorBox, busy, help, infoDialog } from '../ui.js';
import { passwordStrength } from '../strength.js';

/* ---------- small helpers ---------- */

const LAST_KEY = 'commu.lastuser';
const lastUser = () => { try { return localStorage.getItem(LAST_KEY) || ''; } catch (e) { return ''; } };
const rememberUser = (u) => { try { localStorage.setItem(LAST_KEY, u); } catch (e) { /* storage blocked */ } };

function brand() {
  return h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }, icon('lock', 22)), h('span', { class: 'brand-name' }, 'Commu'));
}

function footer() {
  return h('div', { class: 'auth-foot' },
    icon('shield', 18), h('span', null, 'Your messages are locked on your device.'),
    h('a', { href: '/security.html', target: '_blank', rel: 'noopener' }, 'How is this private?'));
}

function shell(...kids) {
  return h('main', { class: 'auth' }, h('div', { class: 'auth-card' }, brand(), ...kids, footer()));
}

function heading(title, lead, tip) {
  return h('div', { class: 'stack' },
    h('h1', { class: 'display' }, title),
    lead ? h('p', { class: 'lead' }, lead, tip || null) : null);
}

/* ---------- the door ---------- */

export function showGate(root, onDone) {
  const pw = passwordField({ noun: 'password', label: 'Access password', autocomplete: 'off', placeholder: 'Given to you by the person who runs Commu' });
  const err = errorBox();
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide btn-big' }, 'Continue');
  const form = h('form', { class: 'stack-lg' }, pw.root, err.el, btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.set('');
    if (!pw.input.value) { err.set('Please type the access password.'); pw.input.focus(); return; }
    try {
      await busy(btn, 'Checking...', () => post('/api/gate', { password: pw.input.value }));
      onDone();
    } catch (ex) { err.set(plainError(ex)); pw.input.select(); }
  });
  clear(root).append(shell(
    heading('Enter the access password', 'Commu is private. Ask the person who runs it for the password.',
      help('This password only opens the door. It does not protect your messages: those are locked separately, on your own device, with keys the server never sees.', 'What is the access password?')),
    form,
    h('p', { class: 'hint' }, 'Did a friend send you an invite link? Open that link instead. It works without this password.')));
  pw.input.focus();
}

/* ---------- invite no longer valid ---------- */

export function showBadInvite(root, onContinue) {
  clear(root).append(shell(
    heading('This invite no longer works', 'This invite has expired or was already used. Ask your friend for a new one.'),
    h('button', { type: 'button', class: 'btn btn-primary btn-wide btn-big', onclick: onContinue }, 'Go to sign in')));
}

/* ---------- shared sign-in step ---------- */

export async function checkKdf(username) {
  const k = await get('/api/kdf?username=' + encodeURIComponent(username));
  // A hostile server could ask for a cheap derivation; refuse anything weaker than the protocol's.
  if (!k || !(k.iter >= 200000 && k.iter <= 5000000) || typeof k.salt !== 'string' || C.unb64u(k.salt).length < 16) throw new Error('bad_kdf');
  return k;
}

/** Derives, logs in, unwraps the private key as non-extractable, stores it. Returns { user, pub, priv }. */
export async function signIn(username, passphrase) {
  const k = await checkKdf(username);
  const { kek, auth } = await C.deriveFromPassphrase(passphrase, C.unb64u(k.salt), k.iter);
  const me = await post('/api/login', { username, auth: C.b64u(auth) });
  const priv = await C.unwrapIdentity(me.wrap_pass, kek, me.user.username, false);
  await saveIdentity({ username: me.user.username, pub: me.pub, priv });
  rememberUser(me.user.username);
  return { user: me.user, pub: me.pub, priv };
}

/** The phone side of a QR code (PROTOCOL.md 3.1): claim the link, unwrap the key, check it matches the account. */
export async function claimDevice(secretText) {
  let secret;
  try { secret = C.unb64u(secretText); } catch (e) { secret = null; }
  if (!secret || secret.length !== C.DEVICE_SECRET_BYTES) throw new ApiError(404, 'bad_device_link');
  const dl = await C.deriveDeviceLink(secret);
  const r = await post('/api/devices/claim', { id: dl.id, auth: C.b64u(dl.auth) });
  const check = await C.unwrapIdentity(r.wrap_dl, dl.kek, r.user.username, true);
  if (C.b64u(await C.rawPubFromPrivate(check)) !== r.pub) throw new Error('bad_wrap');
  const priv = await C.unwrapIdentity(r.wrap_dl, dl.kek, r.user.username, false);
  await saveIdentity({ username: r.user.username, pub: r.pub, priv });
  rememberUser(r.user.username);
  return { user: r.user, pub: r.pub, priv };
}

export function showDeviceLinking(root) {
  clear(root).append(shell(heading('Connecting this device...', 'This takes a few seconds.')));
}

export function showBadDeviceLink(root, message, onContinue) {
  clear(root).append(shell(
    heading('This code did not work', message),
    h('button', { type: 'button', class: 'btn btn-primary btn-wide btn-big', onclick: onContinue }, 'Go to sign in')));
}

/* ---------- password strength, shown live while choosing one ---------- */

function strengthMeter(input, others) {
  const fill = h('span', { class: 'meter-fill' });
  const label = h('strong', null);
  const hint = h('span', null);
  const el = h('div', { class: 'meter', hidden: true }, h('div', { class: 'meter-bar', 'aria-hidden': 'true' }, fill), h('p', { class: 'meter-text', 'aria-live': 'polite' }, label, ' ', hint));
  const check = () => passwordStrength(input.value, others());
  function update() {
    if (!input.value) { el.hidden = true; return; }
    const r = check();
    el.hidden = false;
    el.dataset.level = String(r.level);
    label.textContent = r.label + '.';
    hint.textContent = r.level === 3 ? '' : r.hint.replace(/^Good\. /, '');
  }
  input.addEventListener('input', update);
  return { el, check, update };
}

const FORGOT_TEXT = 'Nobody can reset a Commu password, not even the person who runs it: that is what keeps your chats yours. ' +
  'If it is really lost, ask a friend for a new invite link and make a new account. The chats of the old account stay locked for good.';

/* ---------- sign in / create ---------- */

/**
 * mode: 'signin' | 'invite' (opened an invite link: code already accepted) | 'create' (typed invite code).
 * invite: { code, inviter } when the person came through an invite link.
 */
export function showAuth(root, { onSignedIn, mode: startMode = 'signin', invite = null, notice = '' }) {
  let mode = startMode;
  const body = h('div', { class: 'stack-lg' });
  const nameRules = 'Your friends type this exact name to find you. 3 to 24 characters: lowercase letters, numbers, dash or underscore.';
  const passRules = 'At least ' + C.MIN_PASSPHRASE + ' characters. Three or four unrelated words, like "grandma likes blue tea", are easy to remember and hard to guess. It never leaves your device. Nobody can reset it: if you forget it, you will need a new account, so write it down somewhere safe at home.';

  function signinView() {
    const prefilled = lastUser();
    const name = field({ label: 'Name', value: prefilled, autocomplete: 'username', placeholder: 'Your username' });
    const pass = passwordField({ label: 'Password', autocomplete: 'current-password' });
    const err = errorBox();
    const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide btn-big' }, 'Sign in');
    const forgot = h('button', { type: 'button', class: 'link-btn' }, 'I forgot my password');
    forgot.addEventListener('click', () => infoDialog({ title: 'Forgotten password', message: FORGOT_TEXT }));
    const code = h('button', { type: 'button', class: 'link-btn' }, 'I have an invite code');
    code.addEventListener('click', () => { mode = 'create'; render(); });
    const form = h('form', { class: 'stack-lg' }, name.root, pass.root, err.el, btn, forgot);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.set('');
      const username = name.input.value.trim().toLowerCase();
      if (!username || !pass.input.value) { err.set('Please type your name and your password.'); (username ? pass.input : name.input).focus(); return; }
      try {
        const ctx = await busy(btn, 'Signing in... this takes a moment', () => signIn(username, pass.input.value));
        onSignedIn(ctx);
      } catch (ex) { err.set(plainError(ex)); pass.input.select(); }
    });
    const newHere = h('div', { class: 'new-here' },
      h('p', null, 'New here? Open the invite link a friend sent you.'),
      code,
      h('p', { class: 'hint' }, 'Already use Commu on another device? Add this one with a QR code.',
        help('On the device where you are already signed in, open Settings and press "Add a phone or tablet". Type your password there, then point this device\'s camera at the square code that appears and open the link. Nothing to type here.', 'How to add a device')));
    return { el: h('div', { class: 'stack-lg' }, form, newHere), focus: prefilled ? pass.input : name.input };
  }

  function createView(withCode) {
    const codeF = withCode ? field({ label: 'Invite code', mono: true, placeholder: 'From a friend who already uses Commu', autocomplete: 'off',
      helpText: 'Each code works once. Better still, ask your friend for an invite link: it needs no typing.', helpLabel: 'About invite codes' }) : null;
    const name = field({ label: 'Your name', autocomplete: 'username', placeholder: 'Letters and numbers, no spaces', helpText: nameRules, helpLabel: 'About names' });
    const pass = passwordField({ label: 'Password', autocomplete: 'new-password', helpText: passRules, helpLabel: 'About the password' });
    const pass2 = passwordField({ label: 'Repeat the password', autocomplete: 'new-password' });
    const meter = strengthMeter(pass.input, () => [name.input.value]);
    name.input.addEventListener('input', meter.update);
    const err = errorBox();
    pass.input.addEventListener('input', () => err.set(''));
    const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide btn-big' }, 'Create my account');
    const back = h('button', { type: 'button', class: 'link-btn' }, withCode ? 'Back to sign in' : 'I already have an account');
    back.addEventListener('click', () => { mode = 'signin'; render(); });
    const note = h('p', { class: 'hint' }, 'Nobody can reset your password. Write it down and keep it somewhere safe at home.');
    const form = h('form', { class: 'stack-lg' }, codeF ? codeF.root : null, name.root, pass.root, meter.el, pass2.root, note, err.el, btn, back);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.set('');
      const username = name.input.value.trim().toLowerCase();
      const code = withCode ? codeF.input.value.trim() : invite.code;
      if (!code) { err.set('Please type your invite code.'); codeF.input.focus(); return; }
      if (!C.USERNAME_RE.test(username)) { err.set('Names are 3 to 24 characters: lowercase letters, numbers, dash or underscore.'); name.input.focus(); return; }
      const strength = meter.check();
      if (!strength.ok) { meter.update(); err.set(strength.label + '. ' + strength.hint); pass.input.focus(); return; }
      if (pass.input.value !== pass2.input.value) { err.set('The two passwords are not the same. Please type them again.'); pass2.input.focus(); return; }
      try {
        const ctx = await busy(btn, 'Making your keys... this takes a moment', async () => {
          const mat = await C.createAccountMaterial(username, pass.input.value);
          const me = await post('/api/register', { invite: code, username, ...mat.body });
          const priv = await C.unwrapIdentity(mat.body.wrap_pass, mat.kek, me.user.username, false);
          const pub = me.pub || mat.body.pub;
          await saveIdentity({ username: me.user.username, pub, priv });
          rememberUser(me.user.username);
          return { user: me.user, pub, priv, conversation: me.conversation || null };
        });
        onSignedIn(ctx);
      } catch (ex) { err.set(plainError(ex)); }
    });
    return { el: form, focus: withCode ? codeF.input : name.input };
  }

  function titleBlock() {
    if (mode === 'invite') {
      const who = invite && invite.inviter;
      return heading(who ? who + ' invited you to Commu' : 'You are invited to Commu', 'Choose a name and a password to create your account. It takes a minute.');
    }
    if (mode === 'create') return heading('Create your account', 'You need an invite from a friend who already uses Commu.');
    return heading('Sign in', 'Welcome back. Type your name and password.',
      help('Your password unlocks your private key on this device. It never leaves your device, and nobody can reset it. You can sign in on any phone or computer with the same name and password.', 'About the password'));
  }

  function render() {
    const view = mode === 'signin' ? signinView() : createView(mode === 'create');
    clear(root).append(shell(titleBlock(), notice && mode === 'signin' ? h('p', { class: 'hint' }, notice) : null, view.el));
    view.focus.focus();
  }

  render();
}

/* ---------- unlock (session still valid, key not on this device) ---------- */

export function showUnlock(root, username, { onUnlocked, onSignOut }) {
  const pass = passwordField({ label: 'Password', autocomplete: 'current-password' });
  const err = errorBox();
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide btn-big' }, 'Unlock');
  const out = h('button', { type: 'button', class: 'link-btn' }, 'Sign out instead');
  out.addEventListener('click', onSignOut);
  const form = h('form', { class: 'stack-lg' }, pass.root, err.el, btn, out);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.set('');
    if (!pass.input.value) { err.set('Please type your password.'); pass.input.focus(); return; }
    try {
      const ctx = await busy(btn, 'Unlocking... this takes a moment', () => signIn(username, pass.input.value));
      onUnlocked(ctx);
    } catch (ex) { err.set(plainError(ex)); pass.input.select(); }
  });
  clear(root).append(shell(
    heading('Welcome back, ' + username, 'Type your password to unlock your chats on this device.'),
    form));
  pass.input.focus();
}
