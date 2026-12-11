// Keeps open apps up to date (PROTOCOL.md 6.1). The server says which version of the app's files it has (`web` in
// /api/state); the code running here carries its own (version.js, made by the server with the files). When they differ,
// this page runs old code: a deploy happened, or the browser kept a stale copy in its cache.
//
// - Nothing in progress (no call, no half-written message, no open dialog): one quiet full refresh, once per version.
// - Otherwise, or if that refresh did not help: a bar, "A new version of Commu is ready", with Update. Update drops the
//   browser's cached copy (Clear-Site-Data, never the keys or the sign-in), fetches every file again past the cache,
//   and reloads. The bar shows only while this page is out of date.
import { get, post } from './api.js';
import { h, icon } from './dom.js';

let mine = null;  // the version of the code running here ('' when unknown: the server sends files one by one)
let lastCheck = 0;
let bar = null;
const TRIED = 'commu.update.tried';

async function myVersion() {
  if (mine === null) {
    try { mine = (await import('./version.js')).WEB || ''; } catch (e) { mine = ''; }
  }
  return mine;
}

function busyNow() {
  if (document.querySelector('.call-host .call')) return true; // a call, full screen or small
  if (document.querySelector('dialog[open]')) return true;
  return [...document.querySelectorAll('textarea, input[type="text"], input[type="password"]')].some((el) => el.value.trim());
}

/** Fetches the page and every module again past the HTTP cache, then reloads on a fresh address. */
export async function refreshApp() {
  try { await post('/api/refresh'); } catch (e) { /* older server, or offline: the refetch below still helps */ }
  try {
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
  } catch (e) { /* no cache storage */ }
  try {
    const regs = navigator.serviceWorker ? await navigator.serviceWorker.getRegistrations() : [];
    await Promise.all(regs.map((r) => r.update().catch(() => {}))); // kept registered: notifications depend on it
  } catch (e) { /* fine */ }
  const files = new Set(['/', '/index.html', '/app.css', '/sw.js', '/js/version.js']);
  for (const l of document.querySelectorAll('link[rel="modulepreload"], link[rel="stylesheet"], script[src]')) {
    const u = l.getAttribute('href') || l.getAttribute('src');
    if (u && u.startsWith('/')) files.add(u);
  }
  await Promise.all([...files].map((u) => fetch(u, { cache: 'reload', credentials: 'same-origin' }).catch(() => {})));
  const url = new URL(location.href);
  url.searchParams.set('v', String(Date.now()));
  location.replace(url.href);
}

function showBar() {
  if (bar) return;
  const btn = h('button', { type: 'button', class: 'btn btn-primary small' }, 'Update');
  btn.addEventListener('click', () => {
    btn.disabled = true;
    btn.textContent = 'Updating...';
    try { sessionStorage.setItem(TRIED, 'clicked'); } catch (e) { /* fine */ }
    refreshApp();
  });
  bar = h('div', { class: 'update-bar', role: 'status' }, icon('download', 18), h('span', null, 'A new version of Commu is ready.'), btn);
  document.body.append(bar);
}

function hideBar() {
  if (bar) { bar.remove(); bar = null; }
}

export async function checkForUpdate(force = false) {
  const now = Date.now();
  if (!force && now - lastCheck < 30000) return;
  lastCheck = now;
  const here = await myVersion();
  if (!here) return;
  let st;
  try { st = await get('/api/state'); } catch (e) { return; }
  if (!st || !st.web) return;
  if (st.web === here) {
    hideBar();
    try { sessionStorage.removeItem(TRIED); } catch (e) { /* fine */ }
    return;
  }
  let tried = '';
  try { tried = sessionStorage.getItem(TRIED) || ''; } catch (e) { tried = st.web; }
  if (!busyNow() && !tried) {
    try { sessionStorage.setItem(TRIED, st.web); } catch (e) { /* fine */ }
    refreshApp();
    return;
  }
  showBar();
}

// The address a refresh used (?v=...) is tidied away: nothing else reads it.
if (new URL(location.href).searchParams.has('v')) {
  const u = new URL(location.href);
  u.searchParams.delete('v');
  history.replaceState(history.state, '', u.pathname + u.search + u.hash);
}

document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
