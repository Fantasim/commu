// Gate (site password), sign in, create account, recovery with the recovery key, and unlock.
import * as C from '../crypto.js';
import { h, icon, clear, copyText, downloadText } from '../dom.js';
import { get, post, plainError } from '../api.js';
import { saveIdentity } from '../keystore.js';
import { field, passwordField, errorBox, busy, help, openDialog, toast } from '../ui.js';

function brand() {
  return h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }, icon('lock', 22)), h('span', { class: 'brand-name' }, 'Commu'));
}

function footer() {
  return h('div', { class: 'auth-foot' },
    icon('shield', 18), h('span', null, 'The server stores ciphertext only.'),
    h('a', { href: '/security.html', target: '_blank', rel: 'noopener' }, 'How is this private?'));
}

function shell(...kids) {
  return h('main', { class: 'auth' }, h('div', { class: 'auth-card' }, brand(), ...kids, footer()));
}

/* ---------- gate ---------- */

export function showGate(root, onDone) {
  const pw = passwordField({ label: 'Access password', autocomplete: 'off', placeholder: 'Given to you by the host' });
  const err = errorBox();
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, 'Enter');
  const form = h('form', { class: 'stack-lg' }, pw.root, err.el, btn);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.set('');
    if (!pw.input.value) { err.set('Please type the access password.'); return; }
    try {
      await busy(btn, 'Checking...', () => post('/api/gate', { password: pw.input.value }));
      onDone();
    } catch (ex) { err.set(plainError(ex)); pw.input.select(); }
  });
  clear(root).append(shell(
    h('div', { class: 'stack' },
      h('h1', { class: 'display' }, 'A private room for a few friends.'),
      h('p', { class: 'lead' }, 'Enter the access password to continue.', help('This password only opens the door. It does not protect your messages: those are locked separately, on your own device, with keys the server never sees.', 'What is the access password?'))),
    form));
  pw.input.focus();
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
  return { user: me.user, pub: me.pub, priv };
}

function validUsername(name) {
  return C.USERNAME_RE.test(name);
}

/* ---------- recovery key dialog (shown once) ---------- */

function showRecoveryKey(text, username) {
  return new Promise((resolve) => {
    const box = h('div', { class: 'recovery mono', 'aria-label': 'Your recovery key' }, text);
    const sure = h('input', { type: 'checkbox', id: 'rk-ok' });
    const cont = h('button', { type: 'button', class: 'btn btn-primary', disabled: true }, 'Continue');
    sure.addEventListener('change', () => { cont.disabled = !sure.checked; });
    const copy = h('button', { type: 'button', class: 'btn btn-ghost' }, icon('copy', 18), 'Copy');
    copy.addEventListener('click', async () => toast((await copyText(text)) ? 'Recovery key copied.' : 'Select the key and copy it by hand.'));
    const save = h('button', { type: 'button', class: 'btn btn-ghost' }, icon('download', 18), 'Save as a file');
    save.addEventListener('click', () => downloadText('commu-recovery-key-' + username + '.txt',
      'Commu recovery key for ' + username + '\n\n' + text + '\n\nKeep this somewhere safe and offline. It cannot be shown again.\n'));
    const content = h('div', { class: 'stack-lg' },
      h('p', null, 'Write this down or save it. It is the only way back in if you forget your passphrase.',
        help('Your history is locked with keys only you have. Forget your passphrase and this recovery key lets you set a new one without losing anything. We cannot show it again or recover it for you, and if you lose both, old messages stay locked for good.', 'About the recovery key')),
      box,
      h('div', { class: 'row' }, copy, save),
      h('label', { class: 'check', for: 'rk-ok' }, sure, h('span', null, 'I have saved my recovery key somewhere safe.')),
      cont);
    const dlg = openDialog({ title: 'Your recovery key', content, dismissable: false, onClose: resolve });
    cont.addEventListener('click', () => dlg.close());
  });
}

/* ---------- sign in / create / restore ---------- */

export function showAuth(root, { onSignedIn, mode: startMode = 'signin' }) {
  let mode = startMode;
  const body = h('div', { class: 'stack-lg' });
  const tabs = h('div', { class: 'seg tabs', role: 'group', 'aria-label': 'Sign in or create an account' });

  function renderTabs() {
    clear(tabs);
    for (const [id, label] of [['signin', 'Sign in'], ['create', 'Create account']]) {
      const on = mode === id || (id === 'signin' && mode === 'restore');
      const b = h('button', { type: 'button', class: 'seg-btn' + (on ? ' on' : ''), 'aria-pressed': String(on) }, h('span', null, label));
      b.addEventListener('click', () => { mode = id; render(); });
      tabs.append(b);
    }
  }

  function signinForm() {
    const name = field({ label: 'Name', autocomplete: 'username', placeholder: 'Your username' });
    const pass = passwordField({ label: 'Passphrase', autocomplete: 'current-password' });
    const err = errorBox();
    const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, 'Unlock my chats');
    const forgot = h('button', { type: 'button', class: 'link-btn' }, 'I forgot my passphrase');
    forgot.addEventListener('click', () => { mode = 'restore'; render(); });
    const form = h('form', { class: 'stack-lg' }, name.root, pass.root, err.el, btn, forgot);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.set('');
      const username = name.input.value.trim().toLowerCase();
      if (!username || !pass.input.value) { err.set('Please type your name and passphrase.'); return; }
      try {
        const ctx = await busy(btn, 'Unlocking... this takes a moment', () => signIn(username, pass.input.value));
        onSignedIn(ctx);
      } catch (ex) { err.set(plainError(ex)); }
    });
    return form;
  }

  function createForm() {
    const invite = field({ label: 'Invite code', mono: true, placeholder: 'From the person who invited you', autocomplete: 'off',
      helpText: 'Each code works once. Ask a friend who already uses Commu to make one for you in Settings.', helpLabel: 'About invite codes' });
    const name = field({ label: 'Choose a name', autocomplete: 'username', placeholder: 'Letters, numbers, - and _',
      helpText: 'Your friends type this exact name to find you. 3 to 24 characters: lowercase letters, numbers, dash or underscore.', helpLabel: 'About names' });
    const pass = passwordField({ label: 'Choose a passphrase', autocomplete: 'new-password',
      helpText: 'At least ' + C.MIN_PASSPHRASE + ' characters. Three or four unrelated words is easy to remember and hard to guess. It never leaves your device, and nobody can reset it for you. That is why you also get a recovery key.', helpLabel: 'About the passphrase' });
    const pass2 = passwordField({ label: 'Type the passphrase again', autocomplete: 'new-password' });
    const err = errorBox();
    const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, 'Create my keys and account');
    const form = h('form', { class: 'stack-lg' }, invite.root, name.root, pass.root, pass2.root, err.el, btn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.set('');
      const username = name.input.value.trim().toLowerCase();
      const code = invite.input.value.trim();
      if (!code) { err.set('Please type your invite code.'); return; }
      if (!validUsername(username)) { err.set('Names are 3 to 24 characters: lowercase letters, numbers, dash or underscore.'); return; }
      if (pass.input.value.length < C.MIN_PASSPHRASE) { err.set('The passphrase needs at least ' + C.MIN_PASSPHRASE + ' characters.'); return; }
      if (pass.input.value !== pass2.input.value) { err.set('The two passphrases are not the same.'); return; }
      try {
        const result = await busy(btn, 'Making your keys... this takes a moment', async () => {
          const mat = await C.createAccountMaterial(username, pass.input.value);
          const me = await post('/api/register', { invite: code, username, ...mat.body });
          const priv = await C.unwrapIdentity(mat.body.wrap_pass, mat.kek, me.user.username, false);
          await saveIdentity({ username: me.user.username, pub: me.pub || mat.body.pub, priv });
          return { user: me.user, pub: me.pub || mat.body.pub, priv, recoveryText: mat.recoveryText };
        });
        await showRecoveryKey(result.recoveryText, result.user.username);
        onSignedIn({ user: result.user, pub: result.pub, priv: result.priv });
      } catch (ex) { err.set(plainError(ex)); }
    });
    return form;
  }

  function restoreForm() {
    const name = field({ label: 'Name', autocomplete: 'username' });
    const rk = field({ label: 'Recovery key', mono: true, placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX', autocomplete: 'off',
      helpText: 'The 32 letters and numbers you saved when you made your account. Dashes and capital letters do not matter.', helpLabel: 'About the recovery key' });
    const pass = passwordField({ label: 'New passphrase', autocomplete: 'new-password' });
    const pass2 = passwordField({ label: 'Type the new passphrase again', autocomplete: 'new-password' });
    const err = errorBox();
    const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, 'Set a new passphrase');
    const back = h('button', { type: 'button', class: 'link-btn' }, 'Back to sign in');
    back.addEventListener('click', () => { mode = 'signin'; render(); });
    const form = h('form', { class: 'stack-lg' }, h('p', { class: 'lead' }, 'Use your recovery key to choose a new passphrase. Your old messages stay readable.'), name.root, rk.root, pass.root, pass2.root, err.el, btn, back);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.set('');
      const username = name.input.value.trim().toLowerCase();
      if (!username) { err.set('Please type your name.'); return; }
      if (pass.input.value.length < C.MIN_PASSPHRASE) { err.set('The passphrase needs at least ' + C.MIN_PASSPHRASE + ' characters.'); return; }
      if (pass.input.value !== pass2.input.value) { err.set('The two passphrases are not the same.'); return; }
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
          return { user: me.user, pub: me.pub || start.pub, priv };
        });
        toast('Your new passphrase is set.');
        onSignedIn(ctx);
      } catch (ex) { err.set(plainError(ex)); }
    });
    return form;
  }

  const title = h('h1', { class: 'display small' });
  const TITLES = { signin: 'Unlock your chats.', create: 'Join your friends.', restore: 'Choose a new passphrase.' };

  function render() {
    renderTabs();
    title.textContent = TITLES[mode];
    clear(body);
    if (mode === 'restore') body.append(restoreForm());
    else if (mode === 'create') body.append(createForm());
    else body.append(signinForm());
    const first = body.querySelector('input');
    if (first) first.focus();
  }

  clear(root).append(shell(
    h('div', { class: 'stack' },
      h('span', { class: 'eyebrow' }, 'Step 2 of 2 · Your keys'),
      title,
      h('p', { class: 'lead' }, 'Your passphrase unlocks your keys on this device.',
        help('It never leaves your device and nobody can reset it for you. Your keys are stored on the server only in locked form, so you can sign in on any device with the same passphrase.', 'About the passphrase'))),
    tabs, body));
  render();
}

/* ---------- unlock (session still valid, key not on this device) ---------- */

export function showUnlock(root, username, { onUnlocked, onSignOut }) {
  const pass = passwordField({ label: 'Passphrase', autocomplete: 'current-password' });
  const err = errorBox();
  const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, 'Unlock');
  const out = h('button', { type: 'button', class: 'link-btn' }, 'Sign out instead');
  out.addEventListener('click', onSignOut);
  const form = h('form', { class: 'stack-lg' }, pass.root, err.el, btn, out);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.set('');
    if (!pass.input.value) { err.set('Please type your passphrase.'); return; }
    try {
      const ctx = await busy(btn, 'Unlocking... this takes a moment', () => signIn(username, pass.input.value));
      onUnlocked(ctx);
    } catch (ex) { err.set(plainError(ex)); }
  });
  clear(root).append(shell(
    h('div', { class: 'stack' },
      h('h1', { class: 'display small' }, 'Welcome back, ' + username + '.'),
      h('p', { class: 'lead' }, 'Type your passphrase to unlock your chats on this device.')),
    form));
  pass.input.focus();
}
