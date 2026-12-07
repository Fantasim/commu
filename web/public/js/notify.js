// Notifications on this device (PROTOCOL.md 9): Web Push through the browser's own push service. A notification never
// shows a name or message text, only "You have a new message", "Someone is calling you", etc.
// iPhone and iPad allow it only once Commu is on the Home Screen (iOS 16.4 or newer).
import { get, post } from './api.js';
import { unb64u } from './crypto.js';

const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** 'on' | 'off' | 'denied' | 'ios-install' (iPhone/iPad: add to Home Screen first) | 'unsupported' */
export async function pushState() {
  if (!supported()) return isIOS() && !standalone() ? 'ios-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = reg && await reg.pushManager.getSubscription();
    return sub && Notification.permission === 'granted' ? 'on' : 'off';
  } catch (e) { return 'off'; }
}

const b64 = (s) => String(s || '').replace(/=+$/, '');

async function register(sub) {
  const j = sub.toJSON();
  await post('/api/push/subscribe', { endpoint: j.endpoint, p256dh: b64(j.keys && j.keys.p256dh), auth: b64(j.keys && j.keys.auth) });
}

/** Must be called from a tap (browsers ask for permission only then). Resolves the new state. */
export async function enablePush() {
  const permission = await Notification.requestPermission(); // first: Safari wants it straight from the tap
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off';
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  const { key } = await get('/api/push/key');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64u(key) });
  await register(sub);
  return 'on';
}

export async function disablePush() {
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = reg && await reg.pushManager.getSubscription();
  if (sub) {
    try { await post('/api/push/unsubscribe', { endpoint: sub.endpoint }); } catch (e) { /* the server forgets it anyway */ }
    await sub.unsubscribe();
  }
  return 'off';
}

/** After sign-in: if this browser already has notifications on, tie them to the current session again. */
export async function refreshPush() {
  if (!supported() || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const sub = await reg.pushManager.getSubscription();
    if (sub) await register(sub);
  } catch (e) { /* notifications simply stay off */ }
}

export const sendTestPush = () => post('/api/push/test');

const ASK_KEY = 'commu.pushAsked';
export const askedBefore = () => { try { return !!localStorage.getItem(ASK_KEY); } catch (e) { return true; } };
export const rememberAsked = () => { try { localStorage.setItem(ASK_KEY, String(Date.now())); } catch (e) { /* storage blocked */ } };

export const IOS_STEPS = ['Tap the Share button (the square with an arrow) at the bottom of Safari.', 'Choose "Add to Home Screen", then "Add".', 'Open Commu from the new icon on your Home Screen, and turn notifications on there.'];
