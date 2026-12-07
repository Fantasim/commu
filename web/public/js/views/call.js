// Call overlay (video/voice, controls, call code, in-call chat), incoming-call dialog, return-to-call banner.
import { h, icon, clear, avatar, fmtDuration } from '../dom.js';
import { S, on, rec, loadMessages, markRead } from '../store.js';
import { getCall, acceptIncoming, declineIncoming, hangup, toggleMute, toggleCamera, setMinimized, setChatOpen } from '../calls.js';
import { openDialog, help } from '../ui.js';
import { createMessageList, createComposer } from './thread.js';
import { peerAvatar } from '../profile.js';

const callAvatar = (c) => { const conv = S.convs.get(c.conv); return conv ? peerAvatar(conv, 'xl') : avatar(c.peer, 'xl'); };

let overlay = null;      // { el, destroy }
let incoming = null;     // dialog handle
let timer = null;

function ctl(kind, label, iconName, { pressed, danger, disabled, onClick, title }) {
  const b = h('button', {
    type: 'button', class: 'ctl' + (pressed ? ' on' : '') + (danger ? ' danger' : ''), 'aria-label': label,
    'aria-pressed': pressed === undefined || danger ? undefined : String(!!pressed), disabled, title: title || undefined, onclick: onClick
  }, icon(iconName, 26));
  return h('div', { class: 'ctl-wrap' }, b, h('span', { class: 'ctl-label' }, label));
}

function statusText(c) {
  if (c.phase === 'ringing') return c.dir === 'out' ? 'Calling ' + c.peer + '...' : 'Incoming call';
  if (c.phase === 'connecting') return 'Connecting...';
  if (c.reconnecting) return 'Connection is weak. Trying to reconnect...';
  return c.video ? 'Video' : 'Voice only';
}

function buildOverlay(c) {
  const remoteEl = c.video ? h('video', { class: 'remote', autoplay: true, playsinline: true }) : h('audio', { autoplay: true });
  remoteEl.srcObject = c.remote || null;
  const localEl = h('video', { class: 'local', autoplay: true, playsinline: true, muted: true, 'aria-label': 'Your camera' });
  localEl.muted = true;
  localEl.srcObject = c.local || null;

  const timeEl = h('span', { class: 'call-time' });
  const statusEl = h('span', { class: 'call-status' });
  const chipEl = h('span', { class: 'chip chip-plain', hidden: true });
  const codeEl = h('div', { class: 'call-code' });
  const stage = h('section', { class: 'stage', 'aria-label': 'Call' });
  const nameEl = h('div', { class: 'stage-name' }, c.peer);
  const placeholder = h('div', { class: 'stage-ph' }, callAvatar(c), nameEl, statusEl);
  const selfTile = h('div', { class: 'self' }, c.video ? localEl : h('span', { class: 'self-note' }, 'You'));
  const selfNote = h('span', { class: 'self-badge' });
  selfTile.append(selfNote);
  stage.append(c.video ? remoteEl : placeholder, c.video ? placeholder : remoteEl, selfTile);
  if (c.video) placeholder.classList.add('over');

  const controls = h('div', { class: 'call-controls' });
  const chatPane = h('aside', { class: 'call-chat', 'aria-label': 'Chat during the call', hidden: true });
  let list = null;

  function openChat(open) {
    chatPane.hidden = !open;
    clear(chatPane);
    if (list) { list.destroy(); list = null; }
    if (open) {
      list = createMessageList(c.conv, { compact: true });
      chatPane.append(
        h('div', { class: 'call-chat-head' }, h('h2', null, 'Chat with ' + c.peer),
          h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Hide chat', onclick: () => setChatOpen(false) }, icon('close', 20))),
        list.el, createComposer(c.conv, { compact: true }));
      S.viewing = c.conv;
      // The thread may never have been opened in this session, so load its messages here.
      if (!rec(c.conv).loaded) loadMessages(c.conv).then(() => markRead(c.conv)).catch(() => {});
      else markRead(c.conv);
    } else if (S.viewing === c.conv) S.viewing = null;
  }

  function update() {
    const cur = getCall();
    if (!cur) return;
    // top line
    statusEl.textContent = statusText(cur);
    timeEl.textContent = cur.startedAt ? fmtDuration((Date.now() - cur.startedAt) / 1000) : '';
    selfNote.textContent = cur.video ? (cur.camOff ? 'Camera off' : '') + (cur.muted ? (cur.camOff ? ', muted' : 'Muted') : '') : (cur.muted ? 'Muted' : '');
    selfNote.hidden = !selfNote.textContent;
    // route and delay
    if (cur.route) {
      chipEl.hidden = false;
      chipEl.textContent = (cur.route === 'direct' ? 'Direct connection' : 'Relayed by your server, still locked') + (cur.rtt !== null ? ' · ' + cur.rtt + ' ms' : '');
    } else chipEl.hidden = true;
    // video / placeholder
    const hasVideo = cur.video && cur.remote && cur.remote.getVideoTracks().length > 0 && cur.phase === 'active';
    stage.classList.toggle('has-video', !!hasVideo);
    if (remoteEl.srcObject !== cur.remote) remoteEl.srcObject = cur.remote;
    // call code
    clear(codeEl);
    if (cur.code) {
      codeEl.append(h('span', { class: 'call-code-label' }, 'Call code'),
        h('span', { class: 'mono call-code-words' }, cur.code.join(' · ')),
        help('Say these four words out loud to ' + cur.peer + '. If they hear the same four words, nobody is listening in between. Takes five seconds.', 'About the call code'));
    } else codeEl.append(h('span', { class: 'muted' }, cur.phase === 'active' ? 'Checking security...' : 'The call code appears once you are connected.'));
    // controls
    clear(controls);
    controls.append(
      ctl('mic', cur.muted ? 'Unmute' : 'Mute', cur.muted ? 'micOff' : 'mic', { pressed: cur.muted, onClick: toggleMute }),
      ctl('cam', cur.camOff ? 'Start video' : 'Stop video', cur.camOff ? 'videoOff' : 'video', {
        pressed: cur.camOff, disabled: !cur.video, onClick: toggleCamera, title: cur.video ? undefined : 'This is a voice call'
      }),
      ctl('chat', cur.chatOpen ? 'Hide chat' : 'Chat', 'chat', { pressed: cur.chatOpen, onClick: () => setChatOpen(!cur.chatOpen) }),
      ctl('end', 'End call', 'endcall', { danger: true, onClick: hangup }));
    const wantChat = !!cur.chatOpen;
    if (wantChat === chatPane.hidden) openChat(wantChat);
    el.classList.toggle('chat-open', wantChat);
  }

  const head = h('header', { class: 'call-top' },
    h('span', { class: 'chip chip-ok' }, icon('lock', 16), h('span', null, 'Call and chat are end-to-end encrypted')),
    h('h1', { class: 'call-title' }, c.peer, timeEl),
    chipEl,
    h('button', { type: 'button', class: 'btn btn-ghost small', onclick: () => setMinimized(true) }, icon('minimize', 16), 'Back to chats'));

  const el = h('div', { class: 'call', role: 'dialog', 'aria-label': 'Call with ' + c.peer },
    head, h('div', { class: 'call-body' }, h('div', { class: 'call-main' }, stage, codeEl), chatPane), controls);
  update();
  const off = on('call:state', update);
  const tick = setInterval(() => { const cur = getCall(); if (cur && cur.startedAt) timeEl.textContent = fmtDuration((Date.now() - cur.startedAt) / 1000); }, 1000);
  return {
    el,
    destroy() {
      off();
      clearInterval(tick);
      if (list) list.destroy();
      if (S.viewing === c.conv) S.viewing = null;
      remoteEl.srcObject = null;
      localEl.srcObject = null;
    }
  };
}

function showIncoming(c) {
  const video = c.video;
  const content = h('div', { class: 'stack-lg center' }, callAvatar(c),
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
    const wantOverlay = c && !ringingIn && !c.minimized;
    if (wantOverlay && !overlay) { overlay = buildOverlay(c); host.append(overlay.el); }
    if (!wantOverlay && overlay) { overlay.destroy(); overlay.el.remove(); overlay = null; }
    document.body.classList.toggle('in-call', !!wantOverlay);
  }
  const off = on('call:state', sync);
  sync(getCall());
  return () => { off(); if (overlay) { overlay.destroy(); overlay.el.remove(); overlay = null; } if (incoming) incoming.close(); host.remove(); };
}

/** The "return to call" bar shown in the chat screen while a call is minimized. */
export function createCallBanner() {
  const el = h('div', { class: 'call-banner-host' });
  function render() {
    const c = getCall();
    clear(el);
    if (!c || c.phase === 'ringing' && c.dir === 'in' || !c.minimized) return;
    const label = h('span', { class: 'cb-text' });
    const b = h('button', { type: 'button', class: 'call-banner', onclick: () => setMinimized(false) },
      h('span', { class: 'dot' }), label, h('span', { class: 'cb-return' }, 'Return to call'));
    const set = () => { const cur = getCall(); if (cur) label.textContent = 'In a call with ' + cur.peer + (cur.startedAt ? ' · ' + fmtDuration((Date.now() - cur.startedAt) / 1000) : ' · connecting'); };
    set();
    el.append(b);
    clearInterval(timer);
    timer = setInterval(set, 1000);
  }
  const off = on('call:state', render);
  render();
  return { el, destroy() { off(); clearInterval(timer); } };
}
