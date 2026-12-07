// The GIFs and stickers panel, opened from the smiley next to the message box (only when turned on in Settings).
// It takes the keyboard's place on a phone. Tapping a sticker or a GIF sends it at once; the panel stays open so a
// few can follow. GIFs: trending first, a search box, more as you scroll, "Powered by GIPHY".
import { h, icon, clear } from '../dom.js';
import { S, sendDraft } from '../store.js';
import { plainError } from '../api.js';
import { loadStickers, stickerUrl, recentStickers, rememberSticker, listGifs, gifPreviewUrl } from '../fun.js';

export function createFunPanel(convId, { onSent = () => {} } = {}) {
  const gifsOn = !!S.gifsServer;
  let tab = 'stickers';
  const tabBtn = (id, label, iconName) => {
    const b = h('button', { type: 'button', role: 'tab', class: 'fun-tab', id: 'fun-tab-' + id, 'aria-controls': 'fun-pane-' + id }, icon(iconName, 18), h('span', null, label));
    b.addEventListener('click', () => show(id));
    return b;
  };
  const tStick = tabBtn('stickers', 'Stickers', 'sticker');
  const tGif = gifsOn ? tabBtn('gifs', 'GIFs', 'gif') : null;
  const closeBtn = h('button', { type: 'button', class: 'icon-btn fun-close', 'aria-label': 'Close GIFs and stickers' }, icon('close', 20));
  const tabs = h('div', { class: 'fun-tabs', role: 'tablist', 'aria-label': 'GIFs and stickers' }, tStick, tGif, h('span', { class: 'grow' }), closeBtn);

  /* ---- stickers ---- */
  const stickPane = h('div', { class: 'fun-pane', id: 'fun-pane-stickers', role: 'tabpanel', 'aria-labelledby': 'fun-tab-stickers' });
  function stickerBtn(s) {
    const b = h('button', { type: 'button', class: 'sticker-pick', 'aria-label': 'Send sticker: ' + s.label, title: s.label },
      h('img', { src: stickerUrl(s.id), alt: '', loading: 'lazy', draggable: 'false', width: '96', height: '96' }));
    b.addEventListener('click', () => {
      b.classList.remove('sent'); void b.offsetWidth; b.classList.add('sent');
      rememberSticker(s.id);
      sendDraft(convId, { kind: 'sticker', id: s.id });
      onSent();
      renderRecent();
    });
    return b;
  }
  const recentBox = h('div', { class: 'fun-section', hidden: true });
  const allGrid = h('div', { class: 'sticker-grid' });
  let all = [];
  function renderRecent() {
    const ids = recentStickers().filter((id) => all.some((s) => s.id === id));
    clear(recentBox);
    recentBox.hidden = !ids.length;
    if (!ids.length) return;
    recentBox.append(h('h3', { class: 'fun-h' }, 'Recently used'),
      h('div', { class: 'sticker-grid' }, ids.map((id) => stickerBtn(all.find((s) => s.id === id)))));
  }
  stickPane.append(recentBox, h('div', { class: 'fun-section' }, h('h3', { class: 'fun-h' }, 'All stickers'), allGrid));
  loadStickers().then((list) => {
    all = list;
    clear(allGrid).append(...list.map(stickerBtn));
    if (!list.length) allGrid.append(h('p', { class: 'fun-note' }, 'The stickers could not be loaded.'));
    renderRecent();
  });

  /* ---- GIFs ---- */
  const gifPane = h('div', { class: 'fun-pane', id: 'fun-pane-gifs', role: 'tabpanel', 'aria-labelledby': 'fun-tab-gifs', hidden: true });
  const search = h('input', { type: 'search', class: 'input fun-search', placeholder: 'Search GIPHY', 'aria-label': 'Search GIFs', enterkeyhint: 'search', autocomplete: 'off', maxlength: '50' });
  // GIFs fall into the shortest column, so tiles never jump when more load (CSS columns would reshuffle them).
  const cols = h('div', { class: 'gif-cols' });
  let colEls = [];
  let colH = [];
  let placed = []; // [{ el, ratio }] in order
  function columnsFor() { return Math.max(2, Math.min(5, Math.floor((cols.clientWidth || 340) / 150))); }
  function place(el, ratio) {
    let k = 0;
    for (let i = 1; i < colH.length; i++) if (colH[i] < colH[k] - 0.01) k = i;
    colEls[k].append(el);
    colH[k] += 1 / ratio;
  }
  function relayout(force) {
    const n = columnsFor();
    if (!force && n === colEls.length) return;
    colEls = Array.from({ length: n }, () => h('div', { class: 'gif-col' }));
    colH = new Array(n).fill(0);
    clear(cols).append(...colEls);
    for (const p of placed) place(p.el, p.ratio);
  }
  function add(el, ratio) { placed.push({ el, ratio }); place(el, ratio); }
  function reset() { placed = []; relayout(true); }
  if ('ResizeObserver' in window) new ResizeObserver(() => relayout(false)).observe(cols);
  const status = h('div', { class: 'fun-status' });
  const sentinel = h('div', { class: 'gif-more', 'aria-hidden': 'true' });
  const credit = h('p', { class: 'giphy-credit' }, 'Powered by GIPHY');
  const gifScroll = h('div', { class: 'gif-scroll' }, cols, status, sentinel, credit);
  gifPane.append(h('div', { class: 'fun-search-row' }, icon('search', 18), search), gifScroll);
  let query = '';
  let next = 0;
  let loading = false;
  let token = 0;
  let loadedOnce = false;

  function skeleton(n = 6) {
    for (let i = 0; i < n; i++) {
      const s = h('span', { class: 'gif-tile skel', 'aria-hidden': 'true' });
      const r = [1.3, 0.9, 1.6, 1.1, 0.8, 1.4][i % 6];
      s.style.aspectRatio = String(r);
      add(s, r);
    }
  }
  function tile(g) {
    const img = h('img', { src: gifPreviewUrl(g.id), alt: '', loading: 'lazy', decoding: 'async' });
    const b = h('button', { type: 'button', class: 'gif-tile', 'aria-label': 'Send GIF' + (g.title ? ': ' + g.title : ''), title: g.title || 'GIF' }, img);
    b.dataset.ratio = String(Math.min(2.4, Math.max(0.5, g.w / g.h)));
    b.style.aspectRatio = b.dataset.ratio;
    img.addEventListener('load', () => b.classList.add('in'), { once: true });
    img.addEventListener('error', () => b.classList.add('broken'), { once: true });
    b.addEventListener('click', () => {
      b.classList.remove('sent'); void b.offsetWidth; b.classList.add('sent');
      sendDraft(convId, { kind: 'gif', gifId: g.id, w: g.w, h: g.h, title: g.title || '', previewUrl: gifPreviewUrl(g.id) });
      onSent();
    });
    return b;
  }
  function resetCols() { reset(); }
  function dropSkeletons() {
    if (!placed.some((p) => p.el.classList.contains('skel'))) return;
    placed = placed.filter((p) => !p.el.classList.contains('skel'));
    relayout(true);
  }
  async function load(reset) {
    if (loading && !reset) return;
    const my = ++token;
    loading = true;
    if (reset) { next = 0; gifScroll.scrollTop = 0; resetCols(); skeleton(); }
    clear(status);
    try {
      const res = await listGifs(query, reset ? 0 : next);
      if (my !== token) return;
      dropSkeletons();
      for (const g of res.gifs || []) { const t = tile(g); add(t, Number(t.dataset.ratio)); }
      next = res.next || 0;
      if (!placed.length) status.append(h('p', { class: 'fun-note' }, query ? 'No GIFs found for "' + query + '".' : 'No GIFs right now.'));
    } catch (e) {
      if (my !== token) return;
      dropSkeletons();
      next = 0;
      const busy = e && e.code === 'gifs_busy';
      status.append(h('p', { class: 'fun-note' }, busy ? 'GIFs are resting. Try again in a few minutes. Stickers still work.' : plainError(e)),
        busy ? null : h('button', { type: 'button', class: 'btn btn-ghost small', onclick: () => load(true) }, 'Try again'));
    } finally {
      if (my === token) loading = false;
    }
  }
  let timer = 0;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const q = search.value.trim();
      if (q === query || (q.length === 1)) return; // one letter finds nothing useful: wait for more
      query = q;
      load(true);
    }, 550);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { // never submits the message box this panel sits in
      e.preventDefault();
      clearTimeout(timer);
      const q = search.value.trim();
      if (q !== query) { query = q; load(true); }
      search.blur();
    }
  });
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && next && !loading && !gifPane.hidden) load(false);
    }, { root: gifScroll, rootMargin: '200px' }).observe(sentinel);
  }

  /* ---- panel ---- */
  const body = h('div', { class: 'fun-body' }, stickPane, gifPane);
  const el = h('section', { class: 'fun-panel', 'aria-label': 'GIFs and stickers', hidden: true }, tabs, body);
  function show(id) {
    tab = id;
    for (const [t, pane, name] of [[tStick, stickPane, 'stickers'], [tGif, gifPane, 'gifs']]) {
      if (!t) continue;
      const on = name === id;
      t.setAttribute('aria-selected', String(on));
      t.classList.toggle('on', on);
      pane.hidden = !on;
    }
    if (id === 'gifs' && !loadedOnce) { loadedOnce = true; load(true); }
  }
  show('stickers');
  return {
    el,
    closeBtn,
    get open() { return !el.hidden; },
    setOpen(on) { el.hidden = !on; if (on) show(tab); }
  };
}
