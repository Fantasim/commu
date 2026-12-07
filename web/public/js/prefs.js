// Text-size preference: 0 normal, 1 large, 2 extra large. Applied as a class on <html>; everything is in rem.
export const SIZES = [
  { value: 0, short: 'A', label: 'Normal' },
  { value: 1, short: 'A+', label: 'Large' },
  { value: 2, short: 'A++', label: 'Extra large' }
];

export function getTextSize() {
  try {
    const v = parseInt(localStorage.getItem('commu.textsize') || '0', 10);
    return v === 1 || v === 2 ? v : 0;
  } catch (e) { return 0; }
}

export function setTextSize(v) {
  const cl = document.documentElement.classList;
  cl.remove('ts1', 'ts2');
  if (v === 1 || v === 2) cl.add('ts' + v);
  try { localStorage.setItem('commu.textsize', String(v)); } catch (e) { /* storage blocked */ }
  window.dispatchEvent(new CustomEvent('commu:textsize', { detail: v }));
}

// Sounds (message sent, received, delivered, read, new conversation). On by default.
export function getSounds() {
  try { return localStorage.getItem('commu.sounds') !== 'off'; } catch (e) { return true; }
}

export function setSounds(on) {
  try { localStorage.setItem('commu.sounds', on ? 'on' : 'off'); } catch (e) { /* storage blocked */ }
}

// GIFs and stickers: a quiet extra, off until turned on in Settings (saved on this device).
export function getGifs() {
  try { return localStorage.getItem('commu.gifs') === 'on'; } catch (e) { return false; }
}

export function setGifs(on) {
  try { localStorage.setItem('commu.gifs', on ? 'on' : 'off'); } catch (e) { /* storage blocked */ }
  window.dispatchEvent(new CustomEvent('commu:gifs', { detail: on }));
}
