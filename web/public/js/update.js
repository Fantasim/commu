// Keeps open apps up to date. After a new version is deployed the server restarts: when the app reconnects or comes
// back on screen it compares versions, and reloads quietly if nothing is in progress (no call, no half-written
// message, no open dialog); otherwise a small bar offers to reload. A Home Screen app would otherwise keep running the
// old version for days.
import { get } from './api.js';
import { h } from './dom.js';

let loaded = '';
let lastCheck = 0;
let bar = null;

export function setLoadedVersion(v) { if (!loaded) loaded = v || ''; }

function busyNow() {
  if (document.querySelector('.call-host .call')) return true; // a call, full screen or small
  if (document.querySelector('dialog[open]')) return true;
  return [...document.querySelectorAll('textarea, input[type="text"], input[type="password"]')].some((el) => el.value.trim());
}

function offerReload() {
  if (bar) return;
  const btn = h('button', { type: 'button', class: 'btn btn-primary small', onclick: () => location.reload() }, 'Reload');
  bar = h('div', { class: 'update-bar', role: 'status' }, h('span', null, 'Commu was updated.'), btn);
  document.body.append(bar);
}

export async function checkForUpdate(force = false) {
  if (!loaded || loaded === 'dev') return;
  const now = Date.now();
  if (!force && now - lastCheck < 30000) return;
  lastCheck = now;
  let st;
  try { st = await get('/api/state'); } catch (e) { return; }
  if (!st || !st.version || st.version === loaded) return;
  if (busyNow()) offerReload();
  else location.reload();
}

document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
