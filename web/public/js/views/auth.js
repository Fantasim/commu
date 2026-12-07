// Door (site password), sign in, create account (from an invite link, or with a typed code), forgotten passphrase,
// unlock, and the "this invite no longer works" screen. No step counters anywhere.
import * as C from '../crypto.js';
import { h, icon, clear, copyText, downloadText } from '../dom.js';
import { get, post, plainError } from '../api.js';
import { saveIdentity } from '../keystore.js';
import { field, passwordField, errorBox, busy, help, openDialog, toast } from '../ui.js';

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

async function checkKdf(username) {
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

/* ---------- recovery key dialog (shown once) ---------- */

function showRecoveryKey(text, username) {
  return new Promise((resolve) => {
    const groups = text.split('-');
    const box = h('div', { class: 'recovery mono', 'aria-label': 'Your recovery key: ' + text },
      h('span', { class: 'rk-line' }, groups.slice(0, 4).join('-')), h('span', { class: 'rk-line' }, groups.slice(4).join('-')));
    const sure = h('input', { type: 'checkbox', id: 'rk-ok' });
    const cont = h('button', { type: 'button', class: 'btn btn-primary', disabled: true }, 'Continue');
    sure.addEventListener('change', () => { cont.disabled = !sure.checked; });
    const copy = h('button', { type: 'button', class: 'btn btn-ghost' }, icon('copy', 18), 'Copy');
    copy.addEventListener('click', async () => toast((await copyText(text)) ? 'Recovery key copied.' : 'Select the key and copy it by hand.'));
    const save = h('button', { type: 'button', class: 'btn btn-ghost' }, icon('download', 18), 'Save as a file');
    save.addEventListener('click', () => downloadText('commu-recovery-key-' + username + '.txt',
      'Commu recovery key for ' + username + '\n\n' + text + '\n\nKeep this somewhere safe and offline. It cannot be shown again.\n'));
    const content = h('div', { class: 'stack-lg' },
      h('p', { class: 'lead-text' }, 'Write this down or save it. It is the only way back in if you forget your passphrase.',
        help('Your history is locked with keys only you have. If you forget your passphrase, this recovery key lets you choose a new one without losing anything. We cannot show it again or recover it for you. If you lose both, old messages stay locked for good.', 'About the recovery key')),
      box,
      h('div', { class: 'row' }, copy, save),
      h('label', { class: 'check', for: 'rk-ok' }, sure, h('span', null, 'I have saved my recovery key somewhere safe.')),
      cont);
    const dlg = openDialog({ title: 'Your recovery key', content, dismissable: false, onClose: resolve });
    cont.addEventListener('click', () => dlg.close());
  });
}

/* ---------- sign in / create / restore ---------- */

/**
 * mode: 'signin' | 'invite' (opened an invite link: code already accepted) | 'create' (typed invite code) | 'restore'.
 * invite: { code, inviter } when the person came through an invite link.
 */
export function showAuth(root, { onSignedIn, mode: startMode = 'signin', invite = null, notice = '' }) {
  let mode = startMode;
  const body = h('div', { class: 'stack-lg' });
  const nameRules = 'Your friends type this exact name to find you. 3 to 24 characters: lowercase letters, numbers, dash or underscore.';
  const passRules = 'At least ' + C.MIN_PASSPHRASE + ' characters. Three or four unrelated words is easy to remember and hard to guess. It never leaves your device, and nobody can reset it for you. That is why you also get a recovery key.';

  function signinView() {
    const prefilled = lastUser();
    const name = field({ label: 'Name', value: prefilled, autocomplete: 'username', placeholder: 'Your username' });
    const pass = passwordField({ label: 'Passphrase', autocomplete: 'current-password' });
    const err = errorBox();
    const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide btn-big' }, 'Sign in');
    const forgot = h('button', { type: 'button', class: 'link-btn' }, 'I forgot my passphrase');
    forgot.addEventListener('click', () => { mode = 'restore'; render(); });
    const code = h('button', { type: 'button', class: 'link-btn' }, 'I have an invite code');
    code.addEventListener('click', () => { mode = 'create'; render(); });
    const form = h('form', { class: 'stack-lg' }, name.root, pass.root, err.el, btn, forgot);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.set('');
      const username = name.input.value.trim().toLowerCase();
      if (!username || !pass.input.value) { err.set('Please type your name and your passphrase.'); (username ? pass.input : name.input).focus(); return; }
      try {
        const ctx = await busy(btn, 'Signing in... this takes a moment', () => signIn(username, pass.input.value));
        onSignedIn(ctx);
      } catch (ex) { err.set(plainError(ex)); pass.input.select(); }
    });
    const newHere = h('div', { class: 'new-here' },
      h('p', null, 'New here? Open the invite link a friend sent you.'),
      code);
    return { el: h('div', { class: 'stack-lg' }, form, newHere), focus: prefilled ? pass.input : name.input };
  }

  function createView(withCode) {
    const codeF = withCode ? field({ label: 'Invite code', mono: true, placeholder: 'From a friend who already uses Commu', autocomplete: 'off',
      helpText: 'Each code works once. Better still, ask your friend for an invite link: it needs no typing.', helpLabel: 'About invite codes' }) : null;
    const name = field({ label: 'Your name', autocomplete: 'username', placeholder: 'Letters and numbers, no spaces', helpText: nameRules, helpLabel: 'About names' });
    const pass = passwordField({ label: 'Passphrase', autocomplete: 'new-password', helpText: passRules, helpLabel: 'About the passphrase' });
    const pass2 = passwordField({ label: 'Repeat the passphrase', autocomplete: 'new-password' });
    const err = errorBox();
    const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide btn-big' }, 'Create my account');
    const back = h('button', { type: 'button', class: 'link-btn' }, withCode ? 'Back to sign in' : 'I already have an account');
    back.addEventListener('click', () => { mode = 'signin'; render(); });
    const form = h('form', { class: 'stack-lg' }, codeF ? codeF.root : null, name.root, pass.root, pass2.root, err.el, btn, back);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.set('');
      const username = name.input.value.trim().toLowerCase();
      const code = withCode ? codeF.input.value.trim() : invite.code;
      if (!code) { err.set('Please type your invite code.'); codeF.input.focus(); return; }
      if (!C.USERNAME_RE.test(username)) { err.set('Names are 3 to 24 characters: lowercase letters, numbers, dash or underscore.'); name.input.focus(); return; }
      if (pass.input.value.length < C.MIN_PASSPHRASE) { err.set('The passphrase needs at least ' + C.MIN_PASSPHRASE + ' characters.'); pass.input.focus(); return; }
      if (pass.input.value !== pass2.input.value) { err.set('The two passphrases are not the same. Please type them again.'); pass2.input.focus(); return; }
      try {
        const result = await busy(btn, 'Making your keys... this takes a moment', async () => {
          const mat = await C.createAccountMaterial(username, pass.input.value);
          const me = await post('/api/register', { invite: code, username, ...mat.body });
          const priv = await C.unwrapIdentity(mat.body.wrap_pass, mat.kek, me.user.username, false);
          const pub = me.pub || mat.body.pub;
          await saveIdentity({ username: me.user.username, pub, priv });
          rememberUser(me.user.username);
          return { user: me.user, pub, priv, connect: me.connect || '', recoveryText: mat.recoveryText };
        });
        await showRecoveryKey(result.recoveryText, result.user.username);
        onSignedIn({ user: result.user, pub: result.pub, priv: result.priv, connect: result.connect });
      } catch (ex) { err.set(plainError(ex)); }
    });
    return { el: form, focus: withCode ? codeF.input : name.input };
  }

  function restoreView() {
    const name = field({ label: 'Name', value: lastUser(), autocomplete: 'username' });
    const rk = field({ label: 'Recovery key', mono: true, placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX', autocomplete: 'off',
      helpText: 'The 32 letters and numbers you saved when you made your account. Dashes and capital letters do not matter.', helpLabel: 'About the recovery key' });
    const pass = passwordField({ label: 'New passphrase', autocomplete: 'new-password', helpText: passRules, helpLabel: 'About the passphrase' });
    const pass2 = passwordField({ label: 'Repeat the new passphrase', autocomplete: 'new-password' });
    const err = errorBox();
    const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide btn-big' }, 'Save new passphrase');
    const back = h('button', { type: 'button', class: 'link-btn' }, 'Back to sign in');
    back.addEventListener('click', () => { mode = 'signin'; render(); });
    const form = h('form', { class: 'stack-lg' }, name.root, rk.root, pass.root, pass2.root, err.el, btn, back);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.set('');
      const username = name.input.value.trim().toLowerCase();
      if (!username) { err.set('Please type your name.'); name.input.focus(); return; }
      if (pass.input.value.length < C.MIN_PASSPHRASE) { err.set('The passphrase needs at least ' + C.MIN_PASSPHRASE + ' characters.'); pass.input.focus(); return; }
      if (pass.input.value !== pass2.input.value) { err.set('The two passphrases are not the same. Please type them again.'); pass2.input.focus(); return; }
      try {
        const ctx = await busy(btn, 'Working... this takes a moment', async () => {
          const rkBytes = C.parseRecoveryKey(rk.input.value);
          const r = await C.deriveFromRecoveryKey(rkBytes);
          const rkAuth = C.b64u(r.auth);
          const start = await post('/api/recover/start', { username, rk_auth: rkAuth });
          const exportable = await C.unwrapIdentity(start.wrap_rk, r.kek, username, true);
          if (C.b64u(await C.rawPubFromPrivate(exportable)) !== start.pub) throw new Error('bad_wrap');
          const salt = C.randomBytes(16);
          const { kek, auth } = await C.deriveFromPassphrase(pass.input.value, salt, C.PBKDF2_ITER);
          const wrap_pass = await C.wrapIdentity(exportable, kek, username);
          const me = await post('/api/recover/finish', {
            username, rk_auth: rkAuth, kdf: { salt: C.b64u(salt), iter: C.PBKDF2_ITER }, auth: C.b64u(auth), wrap_pass
          });
          const priv = await C.unwrapIdentity(wrap_pass, kek, username, false);
          await saveIdentity({ username: me.user.username, pub: me.pub || start.pub, priv });
          rememberUser(me.user.username);
          return { user: me.user, pub: me.pub || start.pub, priv };
        });
        toast('Your new passphrase is set.');
        onSignedIn(ctx);
      } catch (ex) { err.set(plainError(ex)); }
    });
    return { el: form, focus: name.input.value ? rk.input : name.input };
  }

  function titleBlock() {
    if (mode === 'invite') {
      const who = invite && invite.inviter;
      return heading(who ? who + ' invited you to Commu' : 'You are invited to Commu', 'Choose a name and a passphrase to create your account. It takes a minute.');
    }
    if (mode === 'create') return heading('Create your account', 'You need an invite from a friend who already uses Commu.');
    if (mode === 'restore') return heading('Choose a new passphrase', 'Use your recovery key. Your old messages stay readable.');
    return heading('Sign in', 'Welcome back. Type your name and passphrase.',
      help('Your passphrase unlocks your private key on this device. It never leaves your device, and nobody can reset it for you. You can sign in on any phone or computer with the same name and passphrase.', 'About the passphrase'));
  }

  function render() {
    const view = mode === 'restore' ? restoreView() : mode === 'signin' ? signinView() : createView(mode === 'create');
    clear(root).append(shell(titleBlock(), notice && mode === 'signin' ? h('p', { class: 'hint' }, notice) : null, view.el));
    view.focus.focus();
  }

  render();
}

/* ---------- unlock (session still valid, key not on this device) ---------- */

export function showUnlock(root, username, { onUnlocked, onSignOut }) {
  const pass = passwordField({ label: 'Passphrase', autocomplete: 'current-password' });
  const err = errorBox();
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide btn-big' }, 'Unlock');
  const out = h('button', { type: 'button', class: 'link-btn' }, 'Sign out instead');
  out.addEventListener('click', onSignOut);
  const form = h('form', { class: 'stack-lg' }, pass.root, err.el, btn, out);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.set('');
    if (!pass.input.value) { err.set('Please type your passphrase.'); pass.input.focus(); return; }
    try {
      const ctx = await busy(btn, 'Unlocking... this takes a moment', () => signIn(username, pass.input.value));
      onUnlocked(ctx);
    } catch (ex) { err.set(plainError(ex)); pass.input.select(); }
  });
  clear(root).append(shell(
    heading('Welcome back, ' + username, 'Type your passphrase to unlock your chats on this device.'),
    form));
  pass.input.focus();
}
