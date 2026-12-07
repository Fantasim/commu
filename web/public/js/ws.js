// Reconnecting WebSocket with a tiny pub/sub. One shared instance.
const listeners = new Map();
let ws = null;
let wanted = false;
let attempt = 0;
let timer = null;
let up = false;

function fire(type, data) {
  for (const fn of listeners.get(type) || []) {
    try { fn(data); } catch (e) { console.error('ws listener', e); }
  }
}

export function on(type, fn) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(fn);
  return () => listeners.get(type).delete(fn);
}

export function isUp() { return up; }

function open() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(proto + '//' + location.host + '/ws');
  ws.onopen = () => { attempt = 0; up = true; reportVisible(); fire('open'); };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch (err) { return; }
    if (msg && typeof msg.t === 'string') {
      if (msg.t === 'bye') wanted = false;
      fire('message', msg);
    }
  };
  ws.onclose = () => {
    const was = up;
    up = false;
    ws = null;
    if (was) fire('close');
    if (!wanted) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5)) + Math.random() * 500;
    attempt++;
    timer = setTimeout(open, delay);
  };
  ws.onerror = () => { /* onclose follows */ };
}

export function connect() {
  wanted = true;
  if (ws || timer) return;
  open();
}

export function disconnect() {
  wanted = false;
  clearTimeout(timer);
  timer = null;
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  up = false;
}

/** Returns false when the socket is not open (callers decide what to tell the person). */
export function send(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(obj));
  return true;
}

// When the tab comes back or the network returns, do not wait for the back-off timer.
addEventListener('online', () => { if (wanted && !ws) { clearTimeout(timer); timer = null; attempt = 0; open(); } });

// Tell the server whether Commu is on screen: a device that shows the app gets no push notification (PROTOCOL.md 9).
function reportVisible() { send({ t: 'visible', v: document.visibilityState === 'visible' }); }
document.addEventListener('visibilitychange', reportVisible);
addEventListener('pagehide', () => send({ t: 'visible', v: false }));
