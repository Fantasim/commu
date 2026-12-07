// "Add a phone or tablet": type the password once here, a QR code appears, the other device scans it with its
// camera and is signed in with the whole account and history (PROTOCOL.md 3.1).
import * as C from '../crypto.js';
import { h, icon, clear } from '../dom.js';
import { get, post, del, plainError } from '../api.js';
import { S, on } from '../store.js';
import { openDialog, passwordField, errorBox, busy, help } from '../ui.js';
import { checkKdf } from './auth.js';
import { qrMatrix, qrPath } from '../qr.js';

const SVGNS = 'http://www.w3.org/2000/svg';

function qrImage(text) {
  const m = qrMatrix(text);
  const n = m.length + 8;
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('viewBox', '0 0 ' + n + ' ' + n);
  svg.setAttribute('class', 'qr');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR code to add your other device');
  svg.setAttribute('shape-rendering', 'crispEdges');
  const bg = document.createElementNS(SVGNS, 'rect');
  bg.setAttribute('width', String(n));
  bg.setAttribute('height', String(n));
  bg.setAttribute('fill', '#fff');
  const path = document.createElementNS(SVGNS, 'path');
  path.setAttribute('d', qrPath(m, 4));
  path.setAttribute('fill', '#000');
  svg.append(bg, path);
  return svg;
}

/** Unwraps the key with the password (proves it), wraps it for the QR secret, uploads it. Returns { url, id, expiresAt }. */
async function makeLink(password) {
  const username = S.me.username;
  const me = await get('/api/me');
  const k = await checkKdf(username);
  const { kek } = await C.deriveFromPassphrase(password, C.unb64u(k.salt), k.iter);
  const priv = await C.unwrapIdentity(me.wrap_pass, kek, username, true); // a wrong password fails here
  if (C.b64u(await C.rawPubFromPrivate(priv)) !== me.pub) throw new Error('bad_wrap');
  const secret = C.randomBytes(C.DEVICE_SECRET_BYTES);
  const dl = await C.deriveDeviceLink(secret);
  const wrap = await C.wrapIdentity(priv, dl.kek, username);
  const r = await post('/api/devices/links', { id: dl.id, auth: C.b64u(dl.auth), wrap });
  return { url: C.deviceLinkUrl(location.origin, secret), id: dl.id, expiresAt: r.expires_at };
}

function minutesLeft(expiresAt) {
  const mins = Math.ceil((expiresAt - Date.now()) / 60000);
  return mins <= 1 ? 'Works once, for about 1 more minute.' : 'Works once, for ' + mins + ' more minutes.';
}

/** Opens the dialog. onLinked() runs when the other device is in (to refresh the device list). */
export function openAddDevice({ onLinked } = {}) {
  const body = h('div', { class: 'stack-lg add-device' });
  let link = null;      // { id, expiresAt } while a code is on screen
  let timer = 0;
  let done = false;

  const stopTimer = () => { clearInterval(timer); timer = 0; };
  const cancelLink = () => {
    if (link && !done) del('/api/devices/links/' + encodeURIComponent(link.id)).catch(() => { /* it expires anyway */ });
    link = null;
  };

  const off = on('device.linked', (ev) => {
    if (!link) return;
    done = true;
    stopTimer();
    clear(body).append(
      h('div', { class: 'linked' }, icon('check', 40), h('p', { class: 'lead-text' }, 'Your ' + (ev && ev.label ? ev.label : 'device') + ' is connected.')),
      h('p', { class: 'muted' }, 'You can now use Commu on it. Your chats are there too.'),
      h('button', { type: 'button', class: 'btn btn-primary btn-big', onclick: () => dlg.close() }, 'Done'));
    if (onLinked) onLinked();
  });

  function askPassword() {
    const pass = passwordField({ label: 'Your password', autocomplete: 'current-password' });
    const err = errorBox();
    const btn = h('button', { type: 'submit', class: 'btn btn-primary btn-big' }, 'Show the code');
    const form = h('form', { class: 'stack-lg' },
      h('p', { class: 'lead-text' }, 'First, type your password. This makes sure it is really you.',
        help('The code you are about to see lets a phone or tablet into your account without typing anything there. That is why it needs your password first, works only once, and stops working after 10 minutes.', 'Why the password?')),
      pass.root, err.el, btn);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.set('');
      if (!pass.input.value) { err.set('Please type your password.'); pass.input.focus(); return; }
      try {
        const l = await busy(btn, 'Checking... this takes a moment', () => makeLink(pass.input.value));
        showCode(l);
      } catch (ex) { err.set(plainError(ex)); pass.input.select(); }
    });
    clear(body).append(form);
    pass.input.focus();
  }

  function showCode(l) {
    link = l;
    const life = h('p', { class: 'muted' }, minutesLeft(l.expiresAt));
    clear(body).append(
      h('div', { class: 'qr-box' }, qrImage(l.url)),
      h('ol', { class: 'plain-steps' },
        h('li', null, 'On your phone or tablet, open the camera.'),
        h('li', null, 'Point it at the square above.'),
        h('li', null, 'Tap the link that appears.')),
      h('p', { class: 'warn-line' }, icon('shieldAlert', 18), h('span', null, 'Only scan it with your own device. This code opens your account.')),
      life);
    timer = setInterval(() => {
      if (Date.now() >= l.expiresAt) {
        stopTimer();
        link = null;
        const again = h('button', { type: 'button', class: 'btn btn-primary btn-big', onclick: askPassword }, 'Make a new code');
        clear(body).append(h('p', { class: 'lead-text' }, 'This code has expired.'), again);
        return;
      }
      life.textContent = minutesLeft(l.expiresAt);
    }, 15000);
  }

  const dlg = openDialog({
    title: 'Add a phone or tablet', content: body,
    actions: [{ label: 'Close', kind: 'ghost', onClick: (close) => close() }], // always in view, even on a short phone screen
    onClose: () => { stopTimer(); cancelLink(); off(); }
  });
  askPassword();
  return dlg;
}
