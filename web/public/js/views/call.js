// The call screen and the incoming-call dialog.
// Full screen: the other person's video fills the screen (or their picture for a voice call); round controls float
// at the bottom and fade away during a video call until the screen is tapped; my own camera is a small tile that can
// be dragged to any corner. Made small, the same element becomes a floating window that stays above every screen
// and can be dragged too: tap it to come back. The voice itself is played by calls.js, not here, so it never stops
// when this screen changes. The call code (four words) lives behind the lock button: it is there for whoever wants
// it, not in the way.
import { h, icon, avatar, fmtDuration } from '../dom.js';
import { S, on } from '../store.js';
import { getCall, acceptIncoming, declineIncoming, hangup, toggleMute, toggleCamera, flipCamera, setMinimized } from '../calls.js';
import { openDialog, iconBtn, hideLabel } from '../ui.js';
import { openConv } from '../router.js';
import { peerAvatar } from '../profile.js';

const callAvatar = (c, size = 'xl') => { const conv = S.convs.get(c.conv); return conv ? peerAvatar(conv, size) : avatar(c.peer, size); };

let ui = null;           // { el, destroy }
let incoming = null;     // dialog handle

const IDLE_MS = 4000;
const rem = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

function statusText(c) {
  if (c.phase === 'ringing') return c.dir === 'out' ? 'Calling...' : 'Incoming call';
  if (c.phase === 'connecting') return 'Connecting...';
  if (c.reconnecting) return 'Weak connection. Reconnecting...';
  return c.startedAt ? fmtDuration((Date.now() - c.startedAt) / 1000) : '';
}

/**
 * Drag an absolutely placed element with a finger or the mouse; on release it glides to the nearest corner.
 * box(): { w, h } of the area it lives in. insets(): { top, right, bottom, left } kept free in that area.
 * A press that does not move is a tap (onTap). Returns { place(animate), corner }.
 */
function cornerDrag(el, { box, insets, enabled, onTap, corner = 'br' }) {
  let drag = null;
  const xy = (cn) => {
    const b = box(), m = insets(), w = el.offsetWidth, ht = el.offsetHeight;
    return {
      x: cn[1] === 'l' ? m.left : Math.max(m.left, b.w - w - m.right),
      y: cn[0] === 't' ? m.top : Math.max(m.top, b.h - ht - m.bottom)
    };
  };
  function place(animate) {
    if (drag && drag.moved) return; // never yank it from under the finger
    if (!enabled()) { el.style.transform = ''; return; }
    const p = xy(corner);
    el.classList.toggle('gliding', !!animate);
    el.style.transform = `translate3d(${p.x}px, ${p.y}px, 0)`;
  }
  el.addEventListener('pointerdown', (e) => {
    if (!enabled() || e.button > 0 || e.target.closest('button:not([data-drag])')) return;
    const p = xy(corner);
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: p.x, y: p.y, moved: false };
    el.classList.remove('gliding');
    try { el.setPointerCapture(e.pointerId); } catch (err) { /* pointer already gone */ }
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 8) return;
    if (!drag.moved) { drag.moved = true; el.classList.add('dragging'); hideLabel(); }
    const b = box(), w = el.offsetWidth, ht = el.offsetHeight;
    const x = Math.min(Math.max(0, drag.x + dx), b.w - w), y = Math.min(Math.max(0, drag.y + dy), b.h - ht);
    drag.cx = x; drag.cy = y;
    el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  });
  const up = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    el.classList.remove('dragging');
    if (!d.moved) { if (e.type === 'pointerup' && onTap) onTap(e); return; }
    const b = box();
    const midX = d.cx + el.offsetWidth / 2, midY = d.cy + el.offsetHeight / 2;
    corner = (midY < b.h / 2 ? 't' : 'b') + (midX < b.w / 2 ? 'l' : 'r');
    place(true);
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  return { place, get corner() { return corner; } };
}

function ctl(name, label, onClick, cls = '') {
  return h('button', { type: 'button', class: 'ctl ' + cls, 'aria-label': label, 'data-tip': label, 'data-tip-pos': 'top', onclick: onClick }, icon(name, 26));
}
function setCtl(b, { name, label, pressed, hidden }) {
  if (hidden !== undefined) b.hidden = hidden;
  if (label && b.getAttribute('aria-label') !== label) { b.setAttribute('aria-label', label); b.dataset.tip = label; }
  if (pressed !== undefined) { b.setAttribute('aria-pressed', String(!!pressed)); b.classList.toggle('on', !!pressed); }
  if (name && b.dataset.icon !== name) { b.dataset.icon = name; b.replaceChildren(icon(name, 26)); }
}

function routeWords(c) {
  if (!c.route) return 'Connecting...';
  return (c.route === 'direct' ? 'Direct between your two devices' : 'Passed through your Commu server, still locked')
    + (c.rtt !== null ? ' · ' + c.rtt + ' ms' : '');
}

/** The lock button: what protects this call, and the four words for whoever wants to check. */
function openSecurity() {
  const c = getCall();
  if (!c) return;
  const content = h('div', { class: 'stack' },
    h('p', { class: 'sec-lead' }, icon('lock', 20), h('span', null, 'Only you and ' + c.peer + ' can hear and see this call.')),
    h('div', { class: 'sec-row' }, h('span', { class: 'sec-k' }, 'Connection'), h('span', null, routeWords(c))),
    c.code
      ? h('div', { class: 'sec-code' },
        h('span', { class: 'sec-k' }, 'Extra check, if you like'),
        h('div', { class: 'sec-words mono' }, c.code.join(' · ')),
        h('p', { class: 'muted' }, 'Read these words to ' + c.peer + '. If they see the same ones, nobody is listening in between.'))
      : h('p', { class: 'muted' }, 'A short check appears here once you are connected.'));
  openDialog({ title: 'Call security', content, actions: [{ label: 'Done', kind: 'primary', autofocus: true, onClick: (close) => close() }] });
}

function buildCallUi(c) {
  const remoteEl = h('video', { class: 'remote', autoplay: true, playsinline: true, muted: true, 'aria-hidden': 'true' });
  remoteEl.muted = true; // the voice comes from calls.js
  const localEl = h('video', { autoplay: true, playsinline: true, muted: true, 'aria-label': 'Your camera' });
  localEl.muted = true;
  localEl.srcObject = c.local || null;
  remoteEl.srcObject = c.remote || null;

  const statusEl = h('span', { class: 'call-status' });
  const topStatus = h('span', { class: 'call-sub' });
  const placeholder = h('div', { class: 'stage-ph' }, h('span', { class: 'ph-ring' }, callAvatar(c)),
    h('div', { class: 'stage-name' }, c.peer), statusEl);
  const selfMute = h('span', { class: 'self-mute', hidden: true }, icon('micOff', 16));
  const selfOff = h('span', { class: 'self-off', hidden: true }, icon('videoOff', 26));
  const selfTile = h('div', { class: 'self', hidden: !c.video }, localEl, selfOff, selfMute);
  const miniMute = h('span', { class: 'mini-mute', hidden: true }, icon('micOff', 16));
  const stage = h('section', { class: 'stage', 'aria-label': 'Call with ' + c.peer }, remoteEl, placeholder, selfTile, miniMute);

  const minBtn = iconBtn('minimize', 'Make the call small', { tip: 'Small window', className: 'call-ic', onClick: () => setMinimized(true) });
  const lockBtn = iconBtn('lock', 'Call security', { className: 'call-ic', onClick: openSecurity });
  const top = h('header', { class: 'call-top' }, minBtn,
    h('div', { class: 'call-id' }, h('span', { class: 'call-name' }, c.peer), topStatus), lockBtn);

  const micB = ctl('mic', 'Mute', toggleMute);
  const camB = ctl('video', 'Turn camera off', toggleCamera);
  const flipB = ctl('flip', 'Switch camera', () => flipCamera());
  const chatB = ctl('chat', 'Chat', () => { setMinimized(true); openConv(c.conv); });
  const endB = ctl('endcall', 'End call', hangup, 'danger');
  const controls = h('div', { class: 'call-controls' }, micB, camB, flipB, chatB, endB);

  const el = h('div', { class: 'call' + (c.video ? ' is-video' : ' is-voice') }, stage, top, controls);

  /* ---------- dragging: my camera inside the call, the whole call when it is small ---------- */

  const selfDrag = cornerDrag(selfTile, {
    box: () => ({ w: stage.clientWidth, h: stage.clientHeight }),
    insets: () => {
      // Below the top bar and above the controls while they show; near the edges (safe areas kept) when they fade.
      const m = rem() * (innerWidth < 720 ? .75 : 1.25);
      const topPad = parseFloat(getComputedStyle(top).paddingTop) || m;
      const botPad = parseFloat(getComputedStyle(controls).paddingBottom) || m;
      if (el.classList.contains('idle')) return { left: m, right: m, top: topPad, bottom: botPad };
      return { left: m, right: m, top: top.offsetHeight - rem() * .75, bottom: controls.offsetHeight - rem() };
    },
    enabled: () => !el.classList.contains('mini') && !stage.classList.contains('solo')
  });
  const miniDrag = cornerDrag(el, {
    box: () => ({ w: document.documentElement.clientWidth, h: innerHeight }),
    // Clear of the header at the top and of the message box at the bottom.
    insets: () => { const m = rem() * .75; return { left: m, right: m, top: rem() * 4.75, bottom: rem() * 5.5 }; },
    enabled: () => el.classList.contains('mini'),
    onTap: () => { shownAt = Date.now(); setMinimized(false); },
    corner: 'tr'
  });

  el.addEventListener('keydown', (e) => {
    if (el.classList.contains('mini') && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setMinimized(false); }
  });

  /* ---------- controls fade away during a video call; a tap brings them back ---------- */

  let idleTimer = 0;
  let shownAt = 0; // the tap that opens the call must not also hide its controls
  const canIdle = () => stage.classList.contains('has-video') && !el.classList.contains('mini');
  function setIdle(v) {
    if (el.classList.contains('idle') === v) return;
    el.classList.toggle('idle', v);
    if (v) hideLabel();
    selfDrag.place(true);
  }
  function wake() {
    clearTimeout(idleTimer);
    setIdle(false);
    if (canIdle()) idleTimer = setTimeout(() => { if (!el.contains(document.activeElement) || !document.activeElement.matches(':focus-visible')) setIdle(true); }, IDLE_MS);
  }
  stage.addEventListener('click', (e) => {
    if (el.classList.contains('mini') || selfTile.contains(e.target) || Date.now() - shownAt < 500) return;
    if (el.classList.contains('idle')) wake();
    else if (canIdle()) { clearTimeout(idleTimer); setIdle(true); }
  });
  el.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && !el.classList.contains('mini')) wake(); });
  el.addEventListener('focusin', () => { if (!el.classList.contains('mini')) wake(); });

  /* ---------- fitting the videos ---------- */

  // Fill the screen when the shapes match (phone to phone); show the whole picture when they do not (a phone held
  // upright on a wide computer screen), so nobody's head is cut off.
  function fit() {
    const vw = remoteEl.videoWidth, vh = remoteEl.videoHeight;
    if (!vw || !vh) return;
    el.style.setProperty('--ar', String(vw / vh));
    el.classList.toggle('wide', vw > vh);
    const sw = stage.clientWidth, sh = stage.clientHeight;
    const contain = !el.classList.contains('mini') && sw && sh && (vw > vh) !== (sw > sh);
    remoteEl.classList.toggle('contain', !!contain);
  }
  remoteEl.addEventListener('resize', fit);
  remoteEl.addEventListener('loadedmetadata', fit);
  localEl.addEventListener('resize', () => {
    if (localEl.videoWidth && localEl.videoHeight) { el.style.setProperty('--self-ar', String(localEl.videoWidth / localEl.videoHeight)); selfDrag.place(false); }
  });
  const replace = () => { fit(); selfDrag.place(false); miniDrag.place(false); };
  const ro = new ResizeObserver(replace);
  ro.observe(el);
  addEventListener('resize', replace);

  /* ---------- state ---------- */

  let facing = c.facing;
  let wasMini = null;
  function update() {
    const cur = getCall();
    if (!cur) return;
    const mini = !!cur.minimized;
    const status = statusText(cur);
    statusEl.textContent = status;
    topStatus.textContent = status;
    el.classList.toggle('weak', !!cur.reconnecting);

    const hasVideo = cur.video && cur.phase === 'active' && cur.remote && cur.remote.getVideoTracks().length > 0;
    stage.classList.toggle('has-video', !!hasVideo);
    // Before the other person's camera arrives, my own camera fills the screen behind their name.
    stage.classList.toggle('solo', cur.video && !hasVideo);
    if (remoteEl.srcObject !== cur.remote) remoteEl.srcObject = cur.remote;
    if (cur.facing !== facing || localEl.srcObject !== cur.local) {
      facing = cur.facing;
      localEl.srcObject = null;
      localEl.srcObject = cur.local;
    }
    localEl.classList.toggle('mirror', cur.facing === 'user');
    selfMute.hidden = !cur.muted;
    selfOff.hidden = !cur.camOff;
    selfTile.classList.toggle('off', !!cur.camOff);
    miniMute.hidden = !cur.muted;

    setCtl(micB, { name: cur.muted ? 'micOff' : 'mic', label: cur.muted ? 'Unmute' : 'Mute', pressed: cur.muted });
    setCtl(camB, { name: cur.camOff ? 'videoOff' : 'video', label: cur.camOff ? 'Turn camera on' : 'Turn camera off', pressed: cur.camOff, hidden: !cur.video });
    setCtl(flipB, { hidden: !cur.video || !cur.canFlip || cur.camOff });

    if (mini !== wasMini) {
      wasMini = mini;
      el.classList.toggle('mini', mini);
      el.classList.remove('idle');
      clearTimeout(idleTimer);
      if (mini) {
        el.setAttribute('role', 'button');
        el.setAttribute('tabindex', '0');
        el.setAttribute('aria-label', 'Back to the call with ' + cur.peer);
        el.dataset.tip = 'Back to the call';
        hideLabel();
      } else {
        el.setAttribute('role', 'dialog');
        el.removeAttribute('tabindex');
        el.setAttribute('aria-label', 'Call with ' + cur.peer);
        delete el.dataset.tip;
        el.style.transform = '';
      }
      document.body.classList.toggle('in-call', !mini);
      requestAnimationFrame(() => { fit(); miniDrag.place(false); selfDrag.place(false); });
      if (!mini) wake();
    }
    if (hasVideo && !el.classList.contains('idle') && !idleTimer) wake();
    if (!hasVideo) { clearTimeout(idleTimer); idleTimer = 0; el.classList.remove('idle'); }
    requestAnimationFrame(() => selfDrag.place(false));
  }

  // The browser's own floating video window, where it offers one (computers, some phones), when the page is left.
  try {
    if (navigator.mediaSession && c.video) navigator.mediaSession.setActionHandler('enterpictureinpicture', () => remoteEl.requestPictureInPicture().catch(() => {}));
  } catch (e) { /* not supported */ }

  update();
  const off = on('call:state', update);
  const tick = setInterval(() => {
    const cur = getCall();
    if (cur && cur.startedAt && !cur.reconnecting && cur.phase === 'active') { const t = statusText(cur); statusEl.textContent = t; topStatus.textContent = t; }
  }, 1000);
  return {
    el,
    destroy() {
      off();
      clearInterval(tick);
      clearTimeout(idleTimer);
      ro.disconnect();
      removeEventListener('resize', replace);
      try { if (navigator.mediaSession) navigator.mediaSession.setActionHandler('enterpictureinpicture', null); } catch (e) { /* not supported */ }
      if (document.pictureInPictureElement === remoteEl) document.exitPictureInPicture().catch(() => {});
      remoteEl.srcObject = null;
      localEl.srcObject = null;
      document.body.classList.remove('in-call');
    }
  };
}

function showIncoming(c) {
  const video = c.video;
  const content = h('div', { class: 'stack-lg center' }, h('span', { class: 'ph-ring' }, callAvatar(c)),
    h('p', { class: 'lead' }, c.peer + (video ? ' is calling you with video.' : ' is calling you.')));
  incoming = openDialog({
    title: 'Incoming call', content, dismissable: false,
    actions: [
      { label: 'Decline', kind: 'danger', onClick: (close) => { close(); declineIncoming(); } },
      ...(video ? [{ label: 'Answer with voice only', kind: 'ghost', onClick: (close) => { close(); acceptIncoming(false); } }] : []),
      { label: video ? 'Answer with video' : 'Answer', kind: 'primary', autofocus: true, onClick: (close) => { close(); acceptIncoming(true); } }
    ],
    onClose: () => { incoming = null; }
  });
  incoming.el.setAttribute('role', 'alertdialog');
}

/** Mounts the call UI on document.body. Call once after sign-in. Returns a teardown function. */
export function mountCallUi() {
  const host = h('div', { class: 'call-host' });
  document.body.append(host);

  function sync(c) {
    const ringingIn = c && c.dir === 'in' && c.phase === 'ringing';
    if (ringingIn && !incoming) showIncoming(c);
    if ((!ringingIn || !c) && incoming) { const d = incoming; incoming = null; d.close(); }
    const want = c && !ringingIn;
    if (want && !ui) { ui = buildCallUi(c); host.append(ui.el); }
    if (!want && ui) { ui.destroy(); ui.el.remove(); ui = null; }
  }
  const off = on('call:state', sync);
  sync(getCall());
  return () => { off(); if (ui) { ui.destroy(); ui.el.remove(); ui = null; } if (incoming) incoming.close(); host.remove(); };
}
