// The GIFs and stickers panel, opened from the smiley next to the message box (only when turned on in Settings).
// It takes the keyboard's place on a phone. Tapping a sticker or a GIF sends it at once; the panel stays open so a
// few can follow. GIFs: trending first, a search box, more as you scroll, "Powered by GIPHY".
import { h, icon, clear } from '../dom.js';
import { S, sendDraft } from '../store.js';
import { plainError } from '../api.js';
import { loadPacks, stickerUrl, stickerStillUrl, recentStickers, rememberSticker, listGifs, gifPreviewUrl } from '../fun.js';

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

  /* ---- stickers: one row of collection buttons, then each collection as a section ---- */
  const stickPane = h('div', { class: 'fun-pane stick-pane', id: 'fun-pane-stickers', role: 'tabpanel', 'aria-labelledby': 'fun-tab-stickers' });
  const packBar = h('div', { class: 'pack-bar', role: 'toolbar', 'aria-label': 'Sticker collections' });
  const stickScroll = h('div', { class: 'stick-scroll' });
  stickPane.append(packBar, stickScroll);
  let all = [];
  // The picker shows every sticker standing still: a hundred moving pictures made phones stutter while scrolling.
  // With a mouse, the one under the pointer comes alive.
  const hover = !!(window.matchMedia && matchMedia('(hover: hover) and (pointer: fine)').matches);
  function stickerBtn(st) {
    const img = h('img', { src: stickerStillUrl(st.id), alt: '', loading: 'lazy', decoding: 'async', draggable: 'false', width: '96', height: '96' });
    img.addEventListener('error', () => { if (img.getAttribute('src') !== stickerUrl(st.id)) img.src = stickerUrl(st.id); }, { once: true });
    const b = h('button', { type: 'button', class: 'sticker-pick', 'aria-label': 'Send sticker: ' + st.label, title: st.label }, img);
    if (hover) {
      b.addEventListener('mouseenter', () => { img.src = stickerUrl(st.id); });
      b.addEventListener('mouseleave', () => { img.src = stickerStillUrl(st.id); });
    }
    b.addEventListener('click', () => {
      b.classList.remove('sent'); void b.offsetWidth; b.classList.add('sent');
      rememberSticker(st.id);
      sendDraft(convId, { kind: 'sticker', id: st.id });
      onSent();
      recentStale = true; // "Recently used" is redrawn when the panel next opens, so nothing jumps under the finger
    });
    return b;
  }
  let recentStale = false;
  const recentBox = h('section', { class: 'fun-section', 'data-pack': 'recent', hidden: true });
  const recentBtn = h('button', { type: 'button', class: 'pack-btn pack-recent', 'aria-label': 'Recently used', 'data-tip': 'Recently used', hidden: true }, icon('clock', 22));
  function renderRecent() {
    const ids = recentStickers().map((id) => all.find((x) => x.id === id)).filter(Boolean);
    clear(recentBox);
    recentBox.hidden = recentBtn.hidden = !ids.length;
    if (!ids.length) return;
    recentBox.append(h('h3', { class: 'fun-h' }, 'Recently used'), h('div', { class: 'sticker-grid' }, ids.map(stickerBtn)));
  }
  let pinnedUntil = 0; // after a tap on a collection, its button stays lit while the list glides there
  function jumpTo(sec) {
    pinnedUntil = Date.now() + 900;
    for (const [x, b] of packBtns) b.classList.toggle('on', x === sec);
    stickScroll.scrollTo({ top: sec.offsetTop - stickScroll.offsetTop - 4, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
  recentBtn.addEventListener('click', () => jumpTo(recentBox));
  const packBtns = new Map(); // section -> its button
  packBtns.set(recentBox, recentBtn);
  function markCurrent() { // the button of the section at the top of the list lights up
    if (Date.now() < pinnedUntil) return;
    const top = stickScroll.scrollTop + 8;
    const shown = [...packBtns.keys()].filter((x) => !x.hidden);
    let cur = null;
    for (const sec of shown) if (sec.offsetTop - stickScroll.offsetTop <= top) cur = sec;
    if (!cur) cur = shown[0];
    // at the very end the last collection may never reach the top: it is the one being looked at
    if (stickScroll.scrollTop > 0 && stickScroll.scrollTop + stickScroll.clientHeight >= stickScroll.scrollHeight - 4) cur = shown[shown.length - 1];
    for (const [sec, b] of packBtns) b.classList.toggle('on', sec === cur);
    const on = cur && packBtns.get(cur);
    if (on && on.scrollIntoView && (on.offsetLeft < packBar.scrollLeft || on.offsetLeft + on.offsetWidth > packBar.scrollLeft + packBar.clientWidth)) {
      packBar.scrollTo({ left: on.offsetLeft - 8 });
    }
  }
  let ticking = false;
  stickScroll.addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(() => { ticking = false; markCurrent(); }); } });
  packBar.append(recentBtn);
  stickScroll.append(recentBox);
  loadPacks().then((list) => {
    all = list.flatMap((p) => p.stickers);
    for (const p of list) {
      const sec = h('section', { class: 'fun-section', 'data-pack': p.id, 'aria-label': p.name },
        h('h3', { class: 'fun-h' }, p.name), h('div', { class: 'sticker-grid' }, p.stickers.map(stickerBtn)));
      const b = h('button', { type: 'button', class: 'pack-btn', 'aria-label': p.name, 'data-tip': p.name },
        h('img', { src: stickerStillUrl(p.icon), alt: '', decoding: 'async', draggable: 'false', width: '40', height: '40' }));
      b.addEventListener('click', () => jumpTo(sec));
      packBtns.set(sec, b);
      packBar.append(b);
      stickScroll.append(sec);
    }
    if (!list.length) stickScroll.append(h('p', { class: 'fun-note' }, 'The stickers could not be loaded.'));
    renderRecent();
    markCurrent();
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
    setOpen(on) {
      if (on && recentStale && all.length) { recentStale = false; renderRecent(); markCurrent(); }
      el.hidden = !on;
      if (on) show(tab);
    }
  };
}
