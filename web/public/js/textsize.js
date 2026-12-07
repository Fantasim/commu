// Classic script, loaded in <head> of every page so the saved text size applies before first paint.
(function () {
  try {
    var v = parseInt(localStorage.getItem('commu.textsize') || '0', 10);
    if (v === 1 || v === 2) document.documentElement.classList.add('ts' + v);
  } catch (e) { /* storage blocked: default size */ }
})();
