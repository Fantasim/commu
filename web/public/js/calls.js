// Voice and video calls. WebRTC between the two browsers; the server only relays signalling, and every
// signalling payload (SDP, ICE) is encrypted with the conversation key (PROTOCOL.md section 5).
import * as C from './crypto.js';
import { get } from './api.js';
import * as socket from './ws.js';
import { S, emit, on, getConvKey } from './store.js';
import { toast } from './ui.js';

let call = null;          // the one active call, or null
let iceCache = null;      // { servers, until }
let statsTimer = null;
let ringTimer = null;
const ringer = makeRinger();

export const getCall = () => call;

function notify() { emit('call:state', call); }

function randomId() { return C.b64u(C.randomBytes(16)); }

/* ---------- ring tone (WebAudio, no files) ---------- */

function makeRinger() {
  let ctx = null;
  let timer = null;
  function beep() {
    try {
      ctx = ctx || new (globalThis.AudioContext || globalThis.webkitAudioContext)();
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = 440;
      g.gain.setValueAtTime(0.0001, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.05);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.6);
      o.connect(g).connect(ctx.destination);
      o.start();
      o.stop(ctx.currentTime + 0.65);
    } catch (e) { /* audio blocked until the person interacts; the dialog is still shown */ }
  }
  return {
    start() { this.stop(); beep(); timer = setInterval(beep, 2200); },
    stop() { clearInterval(timer); timer = null; }
  };
}

/* ---------- helpers ---------- */

async function iceServers() {
  if (iceCache && iceCache.until > Date.now()) return iceCache.servers;
  const res = await get('/api/ice');
  iceCache = { servers: res.iceServers || [], until: Date.now() + Math.max(60, (res.ttl || 600) - 60) * 1000 };
  return iceCache.servers;
}

async function sendSignal(obj) {
  const conv = S.convs.get(call.conv);
  const key = await getConvKey(conv);
  const env = await C.encryptEnv(key, call.conv, S.me.username, call.cid, obj);
  socket.send({ t: 'call.signal', conv: call.conv, cid: call.cid, env });
}

async function getMedia(video) {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
      video: video ? { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } } : false
    });
  } catch (e) {
    const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
    toast(denied
      ? 'Commu cannot use your ' + (video ? 'camera and microphone' : 'microphone') + '. Allow it in your browser settings, then try again.'
      : 'No ' + (video ? 'camera or ' : '') + 'microphone was found.', 'error');
    return null;
  }
}

function finish(reason, tone = 'info') {
  if (!call) return;
  const c = call;
  call = null;
  clearTimeout(ringTimer);
  clearInterval(statsTimer);
  ringer.stop();
  if (c.pc) { c.pc.onicecandidate = c.pc.ontrack = c.pc.onconnectionstatechange = null; try { c.pc.close(); } catch (e) { /* closed */ } }
  if (c.local) c.local.getTracks().forEach((t) => t.stop());
  if (reason) toast(reason, tone);
  emit('call:state', null);
}

function newCall(init) {
  return Object.assign({
    cid: '', conv: '', peer: '', video: false, dir: 'out', phase: 'ringing', pc: null, local: null, remote: null,
    muted: false, camOff: false, startedAt: 0, code: null, route: null, rtt: null, reconnecting: false,
    minimized: false, chatOpen: false, pendingIce: []
  }, init);
}

async function buildPeer() {
  const pc = new RTCPeerConnection({ iceServers: await iceServers() });
  call.pc = pc;
  call.remote = new MediaStream();
  for (const t of call.local.getTracks()) pc.addTrack(t, call.local);
  pc.ontrack = (e) => {
    for (const t of e.streams[0] ? e.streams[0].getTracks() : [e.track]) {
      if (!call.remote.getTracks().includes(t)) call.remote.addTrack(t);
    }
    notify();
  };
  pc.onicecandidate = (e) => {
    if (e.candidate && call && call.pc === pc) sendSignal({ type: 'ice', candidate: e.candidate.toJSON() }).catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    if (!call || call.pc !== pc) return;
    const s = pc.connectionState;
    if (s === 'connected') {
      clearTimeout(ringTimer);
      call.phase = 'active';
      call.reconnecting = false;
      if (!call.startedAt) call.startedAt = Date.now();
      startStats();
    } else if (s === 'disconnected') {
      call.reconnecting = true;
    } else if (s === 'failed') {
      finish('The call could not connect. Please try again.', 'error');
      return;
    }
    notify();
  };
  return pc;
}

async function updateCode() {
  if (!call || !call.pc || !call.pc.localDescription || !call.pc.remoteDescription) return;
  const fps = C.extractFingerprints(call.pc.localDescription.sdp).concat(C.extractFingerprints(call.pc.remoteDescription.sdp));
  call.code = await C.callCode(fps);
  notify();
}

async function flushIce() {
  const list = call.pendingIce.splice(0);
  for (const cand of list) { try { await call.pc.addIceCandidate(cand); } catch (e) { /* stale candidate */ } }
}

function startStats() {
  clearInterval(statsTimer);
  const poll = async () => {
    if (!call || !call.pc) return;
    try {
      const stats = await call.pc.getStats();
      let pair = null;
      const byId = new Map();
      stats.forEach((r) => byId.set(r.id, r));
      stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = byId.get(r.selectedCandidatePairId); });
      if (!pair) stats.forEach((r) => { if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r; });
      if (pair) {
        const l = byId.get(pair.localCandidateId);
        const r = byId.get(pair.remoteCandidateId);
        call.route = (l && l.candidateType === 'relay') || (r && r.candidateType === 'relay') ? 'relay' : 'direct';
        call.rtt = typeof pair.currentRoundTripTime === 'number' ? Math.round(pair.currentRoundTripTime * 1000) : null;
        notify();
      }
    } catch (e) { /* stats unavailable */ }
  };
  poll();
  statsTimer = setInterval(poll, 3000);
}

/* ---------- public actions ---------- */

export async function startCall(convId, video) {
  if (call) { toast('You are already in a call.'); return; }
  const conv = S.convs.get(convId);
  if (!conv) return;
  if (!socket.isUp()) { toast('You are offline. Try again when the connection is back.', 'error'); return; }
  const local = await getMedia(video);
  if (!local) return;
  call = newCall({ cid: randomId(), conv: convId, peer: conv.peer.username, video, dir: 'out', local });
  socket.send({ t: 'call.invite', conv: convId, cid: call.cid, video });
  ringTimer = setTimeout(() => {
    if (call && call.phase === 'ringing') {
      socket.send({ t: 'call.end', conv: call.conv, cid: call.cid });
      finish(conv.peer.username + ' did not answer.');
    }
  }, 45000);
  notify();
}

export async function acceptIncoming(withVideo) {
  if (!call || call.dir !== 'in' || call.phase !== 'ringing') return;
  const want = call.video && withVideo;
  ringer.stop();
  const local = await getMedia(want);
  if (!local) { declineIncoming(); return; }
  clearTimeout(ringTimer);
  call.local = local;
  call.video = want;
  call.phase = 'connecting';
  try {
    await buildPeer();
  } catch (e) { finish('The call could not start.', 'error'); return; }
  socket.send({ t: 'call.accept', conv: call.conv, cid: call.cid });
  ringTimer = setTimeout(() => { if (call && call.phase !== 'active') finish('The call could not connect.', 'error'); }, 30000);
  notify();
}

export function declineIncoming() {
  if (!call || call.dir !== 'in') return;
  socket.send({ t: 'call.decline', conv: call.conv, cid: call.cid });
  finish(null);
}

export function hangup() {
  if (!call) return;
  socket.send({ t: 'call.end', conv: call.conv, cid: call.cid });
  finish(null);
}

export function toggleMute() {
  if (!call || !call.local) return;
  call.muted = !call.muted;
  call.local.getAudioTracks().forEach((t) => { t.enabled = !call.muted; });
  notify();
}

export function toggleCamera() {
  if (!call || !call.local || !call.video) return;
  call.camOff = !call.camOff;
  call.local.getVideoTracks().forEach((t) => { t.enabled = !call.camOff; });
  notify();
}

export function setMinimized(v) { if (call) { call.minimized = v; notify(); } }
export function setChatOpen(v) { if (call) { call.chatOpen = v; notify(); } }

/* ---------- incoming socket events ---------- */

async function onSignal(ev) {
  if (!call || call.cid !== ev.cid || call.conv !== ev.conv || !call.pc) return;
  const conv = S.convs.get(ev.conv);
  let obj;
  try {
    obj = await C.decryptEnv(await getConvKey(conv), ev.conv, ev.from, ev.cid, ev.env);
  } catch (e) {
    finish('The call was stopped because its security check failed.', 'error');
    return;
  }
  const pc = call.pc;
  try {
    if (obj.type === 'offer') {
      await pc.setRemoteDescription({ type: 'offer', sdp: obj.sdp });
      await flushIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await sendSignal({ type: 'answer', sdp: answer.sdp });
      await updateCode();
    } else if (obj.type === 'answer') {
      await pc.setRemoteDescription({ type: 'answer', sdp: obj.sdp });
      await flushIce();
      await updateCode();
    } else if (obj.type === 'ice' && obj.candidate) {
      if (pc.remoteDescription) { try { await pc.addIceCandidate(obj.candidate); } catch (e) { /* stale */ } }
      else call.pendingIce.push(obj.candidate);
    }
  } catch (e) {
    finish('The call could not connect.', 'error');
  }
}

async function onCallEvent(ev) {
  // accept / decline / end are echoed to our other devices: answering on one device stops the ringing on the rest.
  if ((ev.t === 'call.accept' || ev.t === 'call.decline' || ev.t === 'call.end') && ev.from === S.me.username) {
    if (call && call.cid === ev.cid && call.dir === 'in' && call.phase === 'ringing') { ringer.stop(); finish(null); }
    return;
  }
  switch (ev.t) {
    case 'call.invite': {
      if (call) { socket.send({ t: 'call.decline', conv: ev.conv, cid: ev.cid }); return; }
      if (!S.convs.has(ev.conv)) return;
      call = newCall({ cid: ev.cid, conv: ev.conv, peer: ev.from, video: !!ev.video, dir: 'in', phase: 'ringing' });
      ringer.start();
      ringTimer = setTimeout(() => { if (call && call.phase === 'ringing' && call.dir === 'in') { ringer.stop(); finish(null); } }, 45000);
      notify();
      break;
    }
    case 'call.accept': {
      if (!call || call.cid !== ev.cid || call.dir !== 'out') return;
      clearTimeout(ringTimer);
      call.phase = 'connecting';
      notify();
      try {
        const pc = await buildPeer();
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await sendSignal({ type: 'offer', sdp: offer.sdp });
        ringTimer = setTimeout(() => { if (call && call.phase !== 'active') finish('The call could not connect.', 'error'); }, 30000);
      } catch (e) { finish('The call could not start.', 'error'); }
      break;
    }
    case 'call.decline':
      if (call && call.cid === ev.cid) finish((call.peer) + ' is not available right now.');
      break;
    case 'call.end':
      if (call && call.cid === ev.cid) {
        if (ev.reason === 'offline') finish(call.peer + (ev.notified ? ' is not in Commu right now. Their phone was told that you called.' : ' is offline.'));
        else finish(call.phase === 'active' ? 'The call ended.' : null);
      }
      break;
    case 'call.signal':
      await onSignal(ev);
      break;
    default:
  }
}

on('call', (ev) => { onCallEvent(ev).catch((e) => console.error('call event', e)); });

// If the connection to the server drops while ringing, give up cleanly.
on('socket', (up) => { if (!up && call && call.phase === 'ringing') finish('The connection was lost.', 'error'); });

addEventListener('beforeunload', () => { if (call) socket.send({ t: 'call.end', conv: call.conv, cid: call.cid }); });
