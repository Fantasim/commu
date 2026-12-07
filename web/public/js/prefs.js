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
