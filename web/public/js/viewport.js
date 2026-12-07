// Keeps the app inside the part of the screen the keyboard leaves free, so the header never slides away while
// typing. Android/Chrome do it themselves (interactive-widget=resizes-content in index.html); iPhone Safari pans the
// page instead, so there we size the app to the visual viewport and follow its offset. Not while pinch-zoomed.
const vv = window.visualViewport;
if (vv) {
  const root = document.documentElement.style;
  let frame = 0;
  const fit = () => {
    frame = 0;
    if (Math.abs(vv.scale - 1) > 0.01) { root.removeProperty('--app-h'); root.removeProperty('--vv-top'); return; }
    root.setProperty('--app-h', Math.round(vv.height) + 'px');
    root.setProperty('--vv-top', Math.round(vv.offsetTop) + 'px');
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(fit); };
  vv.addEventListener('resize', schedule);
  vv.addEventListener('scroll', schedule);
  fit();
}
