// Tiny history-based router: route = { name: 'chat' | 'settings', conv: id | null }.
// On phones the list and the thread are separate screens, so the browser Back button must go thread -> list.
import { S, emit } from './store.js';

export function navigate(route, replace = false) {
  S.route = { name: route.name, conv: route.conv || null };
  const state = { name: S.route.name, conv: S.route.conv };
  if (replace) history.replaceState(state, '');
  else history.pushState(state, '');
  emit('route');
}

export function openConv(id) {
  // Switching conversation (or leaving settings) replaces the entry, so Back still returns to the list.
  navigate({ name: 'chat', conv: id }, !!S.route.conv || S.route.name === 'settings');
}

export function openSettings() {
  navigate({ name: 'settings', conv: null }, !!S.route.conv);
}

export function goList() {
  const st = history.state;
  if (st && (st.conv || st.name !== 'chat')) history.back();
  else navigate({ name: 'chat', conv: null }, true);
}

addEventListener('popstate', (e) => {
  const st = e.state;
  S.route = st ? { name: st.name, conv: st.conv || null } : { name: 'chat', conv: null };
  emit('route');
});
