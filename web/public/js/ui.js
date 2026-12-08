// Reusable UI parts: tooltip, menu with submenus, dialog, confirm, toast, form field, busy button.
import { h, icon, clear, append } from './dom.js';
import { play } from './sounds.js';

/* ---------- tooltip / help popover ---------- */

let tipSeq = 0;
let openTip = null;

function closeTip() {
  if (!openTip) return;
  openTip.tip.hidden = true;
  openTip.btn.setAttribute('aria-expanded', 'false');
  openTip = null;
}

function placeTip(btn, tip) {
  tip.style.left = '0px';
  tip.style.top = '0px';
  const b = btn.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  const margin = 8;
  let left = b.left + b.width / 2 - t.width / 2;
  left = Math.max(margin, Math.min(left, innerWidth - t.width - margin));
  let top = b.bottom + 8;
  if (top + t.height > innerHeight - margin && b.top - t.height - 8 > margin) top = b.top - t.height - 8;
  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
}

function showTip(btn, tip) {
  if (openTip && openTip.tip !== tip) closeTip();
  tip.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  placeTip(btn, tip);
  openTip = { btn, tip };
}

document.addEventListener('pointerdown', (e) => {
  if (openTip && !openTip.btn.parentElement.contains(e.target)) closeTip();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openTip) { const b = openTip.btn; closeTip(); b.focus(); } });
addEventListener('resize', closeTip);
// Focusing a "?" button can scroll its container; keep the tip attached to the button instead of closing it.
addEventListener('scroll', () => { if (openTip) placeTip(openTip.btn, openTip.tip); }, true);

/**
 * A small (i) button; the long explanation opens in a popover on hover, focus or tap and never sits in the main view.
 * The label ("About invite links") is the button's name and the popover's title.
 */
export function help(text, label = 'What is this?') {
  const id = 'tip' + (++tipSeq);
  const btn = h('button', { type: 'button', class: 'help-btn', 'aria-label': label, 'aria-describedby': id, 'aria-expanded': 'false' }, icon('info', 18));
  const tip = h('span', { class: 'tip', role: 'tooltip', id, hidden: true },
    label !== 'What is this?' ? h('strong', { class: 'tip-title' }, label) : null, h('span', { class: 'tip-text' }, text));
  const wrap = h('span', { class: 'help' }, btn, tip);
  let hoverTimer = null;
  wrap.addEventListener('mouseenter', () => { clearTimeout(hoverTimer); showTip(btn, tip); });
  wrap.addEventListener('mouseleave', () => { hoverTimer = setTimeout(() => { if (openTip && openTip.tip === tip && document.activeElement !== btn) closeTip(); }, 120); });
  // Only keyboard focus opens it by itself; a dialog moving focus here when it opens must not cover its own content.
  btn.addEventListener('focus', () => { if (btn.matches(':focus-visible')) showTip(btn, tip); });
  btn.addEventListener('blur', () => { if (openTip && openTip.tip === tip) closeTip(); });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showTip(btn, tip); // never toggles: on touch, focus already opened it; tap elsewhere or Escape closes
  });
  return wrap;
}

/* ---------- label tooltips: any element with data-tip="Voice call" ---------- */
// One shared bubble that names an icon button. Mouse: after a short pause, then at once while moving along a row
// of icons. Keyboard: at once on focus. Touch: press and hold; the button then does not fire when the finger lifts.
// The bubble is only for sight: the button carries its own aria-label, so screen readers do not hear it twice.
// data-tip-pos="top" puts it above (for buttons at the bottom of the screen); it flips by itself when there is no room.

const tipEl = document.createElement('div');
tipEl.className = 'ltip';
tipEl.setAttribute('aria-hidden', 'true');
if ('popover' in tipEl) tipEl.setAttribute('popover', 'manual');
let tipFor = null;
let tipTimer = 0;
let warmUntil = 0;
let press = null; // { el, timer, shown }
let swallowClick = null;

function tipTarget(node) {
  const el = node && node.closest ? node.closest('[data-tip]') : null;
  return el && el.dataset.tip ? el : null;
}

function showLabel(el) {
  clearTimeout(tipTimer);
  if (!el.isConnected || el.getAttribute('aria-expanded') === 'true') return;
  if (!tipEl.isConnected) document.body.append(tipEl);
  tipEl.textContent = el.dataset.tip;
  try { if (tipEl.showPopover) { if (tipEl.matches(':popover-open')) tipEl.hidePopover(); tipEl.showPopover(); } } catch (e) { /* plain fixed element */ }
  tipEl.classList.remove('in', 'up');
  tipEl.style.left = '0px';
  tipEl.style.top = '0px';
  const b = el.getBoundingClientRect();
  const t = tipEl.getBoundingClientRect();
  const gap = 8, margin = 8;
  let up = el.dataset.tipPos === 'top';
  if (!up && b.bottom + gap + t.height > innerHeight - margin) up = true;
  if (up && b.top - gap - t.height < margin) up = false;
  let left = b.left + b.width / 2 - t.width / 2;
  left = Math.max(margin, Math.min(left, innerWidth - t.width - margin));
  tipEl.style.left = left + 'px';
  tipEl.style.top = (up ? b.top - gap - t.height : b.bottom + gap) + 'px';
  tipEl.style.setProperty('--ax', Math.max(10, Math.min(t.width - 10, b.left + b.width / 2 - left)) + 'px');
  tipEl.classList.toggle('up', up);
  void tipEl.offsetWidth;
  tipEl.classList.add('in');
  tipFor = el;
}

export function hideLabel() {
  clearTimeout(tipTimer);
  if (!tipFor) return;
  tipFor = null;
  warmUntil = Date.now() + 450;
  tipEl.classList.remove('in');
  tipTimer = setTimeout(() => { try { if (!tipFor && tipEl.matches(':popover-open')) tipEl.hidePopover(); } catch (e) { /* closed */ } }, 160);
}

document.addEventListener('pointerover', (e) => {
  if (e.pointerType !== 'mouse') return;
  const el = tipTarget(e.target);
  if (!el || el === tipFor) return;
  if (tipFor) hideLabel();
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => showLabel(el), Date.now() < warmUntil ? 0 : 380);
});
document.addEventListener('pointerout', (e) => {
  if (e.pointerType !== 'mouse') return;
  const el = tipTarget(e.target);
  if (!el || (e.relatedTarget && el.contains(e.relatedTarget))) return;
  if (el === tipFor) hideLabel(); else clearTimeout(tipTimer);
});
document.addEventListener('focusin', (e) => {
  const el = tipTarget(e.target);
  if (el && el === e.target && el.matches(':focus-visible')) showLabel(el);
});
document.addEventListener('focusout', (e) => { if (tipFor && tipFor === e.target) hideLabel(); });
document.addEventListener('pointerdown', (e) => {
  hideLabel();
  swallowClick = null;
  if (e.pointerType === 'mouse') return;
  const el = tipTarget(e.target);
  if (!el) return;
  const p = { el, x: e.clientX, y: e.clientY, shown: false, timer: 0 };
  p.timer = setTimeout(() => { p.shown = true; showLabel(el); swallowClick = el; }, 480);
  press = p;
}, true);
document.addEventListener('pointermove', (e) => {
  if (press && !press.shown && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) { clearTimeout(press.timer); press = null; }
}, true);
function endPress() {
  if (!press) return;
  clearTimeout(press.timer);
  if (press.shown) { const el = press.el; setTimeout(() => { if (tipFor === el) hideLabel(); }, 1400); }
  press = null;
}
document.addEventListener('pointerup', endPress, true);
document.addEventListener('pointercancel', endPress, true);
// After a press and hold the finger lifting is not a tap: the button only showed its name.
document.addEventListener('click', (e) => {
  if (swallowClick && swallowClick.contains(e.target)) { e.preventDefault(); e.stopPropagation(); }
  swallowClick = null;
}, true);
document.addEventListener('contextmenu', (e) => { if (press && tipTarget(e.target)) e.preventDefault(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideLabel(); });
addEventListener('scroll', hideLabel, true);
addEventListener('resize', hideLabel);

/**
 * A round icon-only button. label is its name for screen readers; tip (default: label) is the word shown in the
 * tooltip, so "Voice call with Marie" can show just "Voice call".
 */
export function iconBtn(name, label, { onClick, className = '', size = 22, tip = label, tipPos, ...attrs } = {}) {
  return h('button', {
    type: 'button', class: ('icon-btn ' + className).trim(), 'aria-label': label, 'data-tip': tip, 'data-tip-pos': tipPos, onclick: onClick, ...attrs
  }, icon(name, size));
}

/** An on/off switch. onChange(next) may return a promise; the switch waits for it. */
export function toggleSwitch({ checked = false, label, onChange, disabled = false }) {
  const b = h('button', { type: 'button', role: 'switch', class: 'switch', 'aria-checked': String(!!checked), 'aria-label': label, disabled },
    h('span', { class: 'switch-knob', 'aria-hidden': 'true' }));
  b.addEventListener('click', async () => {
    const next = b.getAttribute('aria-checked') !== 'true';
    b.setAttribute('aria-checked', String(next));
    if (onChange) {
      b.disabled = true;
      try { const res = await onChange(next); if (res === false) b.setAttribute('aria-checked', String(!next)); }
      finally { b.disabled = false; }
    }
  });
  b.set = (v) => b.setAttribute('aria-checked', String(!!v));
  return b;
}

/**
 * Tabs that look like a segmented control. tabs: [{ id, label, icon, panel }]. Arrow keys move between them.
 * Returns { el (the tab row), select(id) }; the panels are shown and hidden in place.
 */
export function segmentedTabs(tabs, { label, onChange } = {}) {
  const row = h('div', { class: 'seg seg-tabs', role: 'tablist', 'aria-label': label });
  const btns = tabs.map((t) => {
    const id = 'tab' + (++tipSeq);
    const b = h('button', { type: 'button', role: 'tab', id, class: 'seg-btn', 'aria-selected': 'false', tabindex: '-1' }, t.icon ? icon(t.icon, 18) : null, t.label);
    t.panel.setAttribute('role', 'tabpanel');
    t.panel.setAttribute('aria-labelledby', id);
    b.addEventListener('click', () => select(t.id, true));
    row.append(b);
    return b;
  });
  row.addEventListener('keydown', (e) => {
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    let j = -1;
    if (e.key === 'ArrowRight') j = (i + 1) % btns.length;
    else if (e.key === 'ArrowLeft') j = (i - 1 + btns.length) % btns.length;
    if (j >= 0) { e.preventDefault(); select(tabs[j].id, true); btns[j].focus(); }
  });
  function select(id, byUser) {
    tabs.forEach((t, i) => {
      const on = t.id === id;
      btns[i].classList.toggle('on', on);
      btns[i].setAttribute('aria-selected', String(on));
      btns[i].tabIndex = on ? 0 : -1;
      t.panel.hidden = !on;
    });
    if (onChange) onChange(id, byUser);
  }
  select(tabs[0].id, false);
  return { el: row, select };
}

/* ---------- menu with submenus ---------- */

let activeMenu = null;

function closeMenu(returnFocus = false) {
  if (!activeMenu) return;
  const { btn, pop } = activeMenu;
  pop.hidden = true;
  btn.setAttribute('aria-expanded', 'false');
  pop.querySelectorAll('.submenu').forEach((s) => { s.hidden = true; });
  pop.querySelectorAll('[aria-haspopup="true"]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  activeMenu = null;
  if (returnFocus) btn.focus();
}

document.addEventListener('pointerdown', (e) => {
  if (activeMenu && !activeMenu.root.contains(e.target)) closeMenu();
});
addEventListener('resize', () => closeMenu());
// Escape closes an open menu wherever the focus is (a menu opened by a click keeps the focus on its button).
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && activeMenu) { e.preventDefault(); closeMenu(true); } });

function visibleItems(pop) {
  return [...pop.querySelectorAll('[role="menuitem"]:not([disabled])')].filter((el) => el.offsetParent !== null);
}

/**
 * items: [{ label, icon, onSelect, danger, disabled, checked, submenu: [items] }]
 * Opens with click, Enter, Space or Arrow Down; Escape closes; Arrow Right/Left open/close a submenu.
 */
export function menu({ label, iconName, ariaLabel, items, className = '', tip, tipPos, iconSize = 20 }) {
  const popId = 'menu' + (++tipSeq);
  const btn = h('button', {
    type: 'button', class: (label ? 'btn btn-ghost ' : '') + 'menu-btn ' + className, 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    'aria-controls': popId, 'aria-label': ariaLabel || undefined, 'data-tip': label ? undefined : (tip || ariaLabel), 'data-tip-pos': tipPos
  }, iconName ? icon(iconName, iconSize) : null, label ? h('span', null, label) : null, label ? icon('chevronDown', 16) : null);
  const pop = h('ul', { class: 'menu', role: 'menu', id: popId, hidden: true });
  const root = h('div', { class: 'menu-root' }, btn, pop);

  function buildItems(list, parent) {
    for (const it of list) {
      const li = h('li', { role: 'none' });
      if (it.submenu) {
        const sub = h('ul', { class: 'submenu', role: 'menu', hidden: true, 'aria-label': it.label });
        const b = h('button', { type: 'button', role: 'menuitem', class: 'menu-item', 'aria-haspopup': 'true', 'aria-expanded': 'false' },
          it.icon ? icon(it.icon, 18) : null, h('span', { class: 'grow' }, it.label), icon('chevronDown', 16));
        b.addEventListener('click', () => toggleSub(b, sub));
        li.append(b, sub);
        buildItems(it.submenu, sub);
      } else {
        const b = h('button', {
          type: 'button', role: it.checked !== undefined ? 'menuitemradio' : 'menuitem', class: 'menu-item' + (it.danger ? ' danger' : ''),
          disabled: it.disabled, 'aria-checked': it.checked === undefined ? undefined : String(!!it.checked)
        }, it.icon ? icon(it.icon, 18) : null, h('span', { class: 'grow' }, it.label), it.checked ? icon('check', 18) : null);
        b.addEventListener('click', () => { closeMenu(true); if (it.onSelect) it.onSelect(); });
        li.append(b);
      }
      parent.append(li);
    }
  }

  function toggleSub(b, sub) {
    const open = sub.hidden;
    sub.hidden = !open;
    b.setAttribute('aria-expanded', String(open));
  }

  buildItems(items, pop);

  function place() {
    pop.style.left = '0px';
    pop.style.top = '0px';
    const b = btn.getBoundingClientRect();
    const p = pop.getBoundingClientRect();
    const margin = 8;
    let left = b.right - p.width;
    left = Math.max(margin, Math.min(left, innerWidth - p.width - margin));
    let top = b.bottom + 6;
    const below = innerHeight - top - margin;
    const above = b.top - 6 - margin;
    if (p.height > below && above > below) top = Math.max(margin, b.top - 6 - Math.min(p.height, above)); // open upward
    pop.style.maxHeight = Math.max(160, top > b.top ? below : above) + 'px';
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }

  function openMenu(focusFirst) {
    if (activeMenu) closeMenu();
    pop.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    place();
    activeMenu = { btn, pop, root };
    if (focusFirst) { const first = visibleItems(pop)[0]; if (first) first.focus(); }
  }

  btn.addEventListener('click', () => { if (pop.hidden) openMenu(false); else closeMenu(); });
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (pop.hidden) openMenu(true); }
  });

  pop.addEventListener('keydown', (e) => {
    const items2 = visibleItems(pop);
    const i = items2.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items2[(i + 1) % items2.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items2[(i - 1 + items2.length) % items2.length].focus(); }
    else if (e.key === 'Home') { e.preventDefault(); items2[0].focus(); }
    else if (e.key === 'End') { e.preventDefault(); items2[items2.length - 1].focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
    else if (e.key === 'Tab') { closeMenu(); }
    else if (e.key === 'ArrowRight' && document.activeElement.getAttribute('aria-haspopup') === 'true') {
      e.preventDefault();
      const b = document.activeElement;
      const sub = b.nextElementSibling;
      if (sub && sub.hidden) toggleSub(b, sub);
      const first = sub && visibleItems(sub)[0];
      if (first) first.focus();
    } else if (e.key === 'ArrowLeft') {
      const sub = document.activeElement.closest('.submenu');
      if (sub) { e.preventDefault(); const parentBtn = sub.previousElementSibling; toggleSub(parentBtn, sub); parentBtn.focus(); }
    }
  });
  return root;
}

/* ---------- dialogs ---------- */

/**
 * openDialog({ title, content, actions, dismissable, wide, onClose, description })
 * actions: [{ label, kind: 'primary'|'ghost'|'danger', onClick(close, button), keepOpen }]
 */
export function openDialog({ title, content, actions = [], dismissable = true, wide = false, onClose, description, className = '' }) {
  const titleId = 'dlg' + (++tipSeq);
  const dlg = h('dialog', { class: 'dlg' + (wide ? ' dlg-wide' : '') + (className ? ' ' + className : ''), 'aria-labelledby': titleId });
  const body = h('div', { class: 'dlg-body' });
  append(body, [content]);
  const head = h('div', { class: 'dlg-head' }, h('h2', { id: titleId }, title));
  if (dismissable) {
    head.append(iconBtn('close', 'Close', { className: 'dlg-x', size: 20, onClick: () => close() }));
  }
  const foot = h('div', { class: 'dlg-foot' });
  dlg.append(head);
  if (description) dlg.append(h('p', { class: 'dlg-desc muted' }, description));
  dlg.append(body);
  let closed = false;
  function close(value) {
    if (closed) return;
    closed = true;
    closeTip();
    hideLabel();
    if (dlg.open) dlg.close();
    dlg.remove();
    if (onClose) onClose(value);
  }
  for (const a of actions) {
    const b = h('button', { type: 'button', class: 'btn btn-' + (a.kind || 'ghost'), autofocus: a.autofocus }, a.label);
    b.addEventListener('click', async () => {
      if (a.onClick) await a.onClick(close, b);
      if (!a.keepOpen && a.onClick === undefined) close();
    });
    foot.append(b);
  }
  if (actions.length) dlg.append(foot);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); if (dismissable) close(); });
  dlg.addEventListener('mousedown', (e) => { if (dismissable && e.target === dlg) close(); });
  document.body.append(dlg);
  // Initial focus: an explicit autofocus action, else the first real control (or the chosen tab), never an (i) or Close.
  if (!dlg.querySelector('[autofocus]')) {
    const first = dlg.querySelector('input:not([type=hidden]):not([readonly]), textarea:not([readonly]), select, a[href], button:not(.help-btn):not(.dlg-x):not([role=tab]), [role=tab][aria-selected=true]');
    if (first) first.setAttribute('autofocus', '');
  }
  dlg.showModal();
  return { el: dlg, body, foot, close };
}

/** Resolves true when the person confirms. */
export function confirmDialog({ title, message, confirmLabel = 'Yes', cancelLabel = 'Cancel', danger = false, extra }) {
  return new Promise((resolve) => {
    let answer = false;
    openDialog({
      title,
      content: h('div', { class: 'stack' }, h('p', null, message), extra || null),
      actions: [
        { label: cancelLabel, kind: 'ghost' },
        { label: confirmLabel, kind: danger ? 'danger' : 'primary', onClick: (close) => { answer = true; close(); } }
      ],
      onClose: () => resolve(answer)
    });
  });
}

/* ---------- toasts, fields, busy ---------- */

// A little message that glides in, stays a few seconds and glides out. A tap sends it away at once; so does a swipe
// to the side (or up, on a phone where they show at the top). While a finger or the mouse rests on it, it waits.
// The same words twice do not stack: the one showing gives a small nod and stays longer. At most 3 at a time.
// Animations run with the Web Animations API: they survive the host being shown again above a new dialog (CSS
// animations would replay), and the others slide smoothly into the place one leaves.
const TOAST_MAX = 3;
const reduceMotion = () => !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
const atTop = () => !!(window.matchMedia && matchMedia('(max-width: 47.5rem)').matches); // phones: under the header
const SPRING = 'cubic-bezier(.22, 1.2, .36, 1)';
const EASE_OUT = 'cubic-bezier(.2, .8, .2, 1)';

function showHost(host) {
  // The host is a popover so it sits in the top layer; showing it again puts it above a dialog opened since.
  try {
    if (!host.showPopover) return;
    const open = host.matches(':popover-open');
    const above = document.querySelector('dialog[open]');
    if (open && !above) return;
    if (open) host.hidePopover();
    host.showPopover();
  } catch (e) { /* older browsers: it simply shows in normal flow */ }
}

/** Slides the other toasts from where they were to where they are now (after one came or went). */
function slideOthers(host, before) {
  if (reduceMotion()) return;
  for (const [el, top] of before) {
    if (!el.isConnected) continue;
    const dy = top - el.getBoundingClientRect().top;
    if (Math.abs(dy) > 0.5) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 280, easing: EASE_OUT, composite: 'add' });
  }
}
const positions = (host) => new Map([...host.children].map((el) => [el, el.getBoundingClientRect().top]));

export function toast(text, kind = 'info') {
  const host = document.getElementById('toasts');
  if (!host) return;
  const life = (kind === 'error' ? 7000 : 4000) + Math.min(4000, String(text).length * 40);

  const same = [...host.children].find((x) => x._toast && !x._toast.leaving && x._toast.text === text);
  if (same) { same._toast.again(); return; }
  if (kind === 'error') play('error');

  const t = h('div', { class: 'toast toast-' + kind },
    h('span', { class: 'toast-icon', 'aria-hidden': 'true' }, icon(kind === 'error' ? 'alert' : 'check', 18)),
    h('span', { class: 'toast-text' }, text),
    h('span', { class: 'toast-x', 'aria-hidden': 'true' }, icon('close', 16)));
  const from = atTop() ? -1 : 1;
  const st = { text, leaving: false, timer: 0, left: life, started: 0, held: false };
  t._toast = st;

  const before = positions(host);
  host.append(t);
  showHost(host);
  slideOthers(host, before);
  if (!reduceMotion()) {
    t.animate([
      { opacity: 0, transform: `translateY(${from * 14}px) scale(.94)` },
      { opacity: 1, transform: 'none' }
    ], { duration: 380, easing: SPRING });
  }

  function arm() { clearTimeout(st.timer); st.started = Date.now(); st.timer = setTimeout(() => leave(0, 0), st.left); }
  function hold() { if (st.held || st.leaving) return; st.held = true; clearTimeout(st.timer); st.left = Math.max(1500, st.left - (Date.now() - st.started)); }
  function release() { if (!st.held || st.leaving) return; st.held = false; arm(); }

  /** Leaves: dx/dy say which way it was flung (0, 0 = it simply fades). */
  function leave(dx, dy) {
    if (st.leaving) return;
    st.leaving = true;
    clearTimeout(st.timer);
    t.style.pointerEvents = 'none';
    const done = () => {
      const pos = positions(host);
      pos.delete(t);
      t.remove();
      slideOthers(host, pos);
      try { if (!host.children.length && host.matches(':popover-open')) host.hidePopover(); } catch (e) { /* closed */ }
    };
    if (reduceMotion()) { done(); return; }
    const now = getComputedStyle(t).transform;
    const start = { opacity: getComputedStyle(t).opacity, transform: now === 'none' ? 'none' : now };
    const end = dx || dy
      ? { opacity: 0, transform: `translate(${dx}px, ${dy}px)` }
      : { opacity: 0, transform: `translateY(${from * 10}px) scale(.94)` };
    const a = t.animate([start, end], { duration: dx || dy ? 220 : 260, easing: 'cubic-bezier(.4, 0, 1, 1)', fill: 'forwards' });
    a.onfinish = done;
    a.oncancel = done;
  }

  st.again = () => {
    st.left = life;
    if (!st.held) arm();
    if (!reduceMotion()) t.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.04)' }, { transform: 'scale(1)' }], { duration: 300, easing: EASE_OUT });
  };

  /* tap to close, swipe to fling away */
  let down = null;
  t.addEventListener('pointerdown', (e) => {
    if (st.leaving) return;
    down = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId, moved: false };
    try { t.setPointerCapture(e.pointerId); } catch (er) { /* fine */ }
    hold();
  });
  t.addEventListener('pointermove', (e) => {
    if (!down || e.pointerId !== down.id) return;
    const dx = e.clientX - down.x;
    // up only toward the edge it came from; sideways both ways
    const dy = from < 0 ? Math.min(0, e.clientY - down.y) : Math.max(0, e.clientY - down.y);
    if (!down.moved && Math.hypot(dx, dy) < 6) return;
    down.moved = true;
    const far = Math.min(1, Math.max(Math.abs(dx) / 160, Math.abs(dy) / 70));
    t.style.transform = Math.abs(dx) >= Math.abs(dy) ? `translateX(${dx}px)` : `translateY(${dy}px)`;
    t.style.opacity = String(1 - far * 0.7);
  });
  const up = (e) => {
    if (!down || e.pointerId !== down.id) return;
    const d = down;
    down = null;
    const dx = e.clientX - d.x;
    const dy = from < 0 ? Math.min(0, e.clientY - d.y) : Math.max(0, e.clientY - d.y);
    const ms = Math.max(1, Date.now() - d.t);
    if (e.type === 'pointerup' && !d.moved) { leave(0, 0); return; } // a tap
    const sideways = Math.abs(dx) >= Math.abs(dy);
    const flung = sideways ? Math.abs(dx) > 70 || Math.abs(dx) / ms > 0.5 : Math.abs(dy) > 28 || Math.abs(dy) / ms > 0.4;
    if (flung && e.type === 'pointerup') {
      const w = t.offsetWidth;
      leave(sideways ? Math.sign(dx) * (w + 40) : 0, sideways ? 0 : from * (t.offsetHeight + 40));
      return;
    }
    // not far enough: it springs back into place
    const was = { transform: t.style.transform || 'none', opacity: t.style.opacity || '1' };
    t.style.transform = '';
    t.style.opacity = '';
    if (!reduceMotion()) t.animate([was, { transform: 'none', opacity: 1 }], { duration: 300, easing: SPRING });
    release();
  };
  t.addEventListener('pointerup', up);
  t.addEventListener('pointercancel', up);
  t.addEventListener('mouseenter', hold);
  t.addEventListener('mouseleave', () => { if (!down) release(); });

  st.close = () => leave(0, 0);
  arm();
  // too many: the oldest goes first
  const live = [...host.children].filter((x) => x._toast && !x._toast.leaving);
  if (live.length > TOAST_MAX) live[0]._toast.close();
}

let fieldSeq = 0;

/** Label + input (+ optional help). Returns { root, input }. */
export function field({ label, type = 'text', value = '', autocomplete = 'off', placeholder = '', helpText, helpLabel, inputmode, maxlength, mono = false, readonly = false, required = false }) {
  const id = 'f' + (++fieldSeq);
  const input = h('input', {
    id, type, value, autocomplete, placeholder, inputmode, maxlength, readonly, required: required || undefined,
    class: 'input' + (mono ? ' mono' : ''), spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off'
  });
  const lab = h('label', { for: id, class: 'label' }, label);
  const top = h('div', { class: 'label-row' }, lab, helpText ? help(helpText, helpLabel || 'About ' + label.toLowerCase()) : null);
  const wrap = h('div', { class: 'input-wrap' }, input);
  return { root: h('div', { class: 'field' }, top, wrap), input, wrap };
}

/** A passphrase field with an eye button INSIDE the input (44px target). noun: 'passphrase' or 'password'. */
export function passwordField({ noun = 'passphrase', ...opts }) {
  const f = field({ ...opts, type: 'password' });
  f.input.classList.add('has-eye');
  const toggle = h('button', { type: 'button', class: 'eye-btn', 'aria-label': 'Show ' + noun, 'aria-pressed': 'false' }, icon('eye', 22));
  toggle.addEventListener('click', () => {
    const show = f.input.type === 'password';
    f.input.type = show ? 'text' : 'password';
    toggle.setAttribute('aria-label', (show ? 'Hide ' : 'Show ') + noun);
    toggle.setAttribute('aria-pressed', String(show));
    clear(toggle);
    toggle.append(icon(show ? 'eyeOff' : 'eye', 22));
  });
  f.wrap.append(toggle);
  return f;
}

/** A plain message box with one OK button; resolves when it closes. */
export function infoDialog({ title, message, button = 'OK' }) {
  return new Promise((resolve) => {
    openDialog({
      title, content: h('p', { class: 'lead-text' }, message),
      actions: [{ label: button, kind: 'primary', onClick: (close) => close() }],
      onClose: resolve
    });
  });
}

export function errorBox() {
  const el = h('p', { class: 'msg-error', role: 'alert', hidden: true });
  return {
    el,
    set(text) { if (text) { el.textContent = text; el.hidden = false; } else { el.hidden = true; el.textContent = ''; } }
  };
}

/** Runs fn while the button shows a working label. Returns fn's result; errors are rethrown. */
export async function busy(button, workingLabel, fn) {
  const old = Array.from(button.childNodes);
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  clear(button);
  button.append(h('span', { class: 'spinner', 'aria-hidden': 'true' }), workingLabel);
  try {
    return await fn();
  } finally {
    clear(button);
    for (const n of old) button.append(n);
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

/* ---------- settings-style grouped rows ---------- */

/**
 * One row: a coloured icon tile, a label with an optional quiet line under it, then whatever goes at the end
 * (a switch, a value, small buttons). With onClick the whole row is a button and ends with an arrow.
 * The returned element has setSub(text) to change the quiet line.
 */
export function settingRow({ iconName, tint = 'grey', label, sub = '', end = [], onClick, danger = false, external = false, helpText, helpLabel }) {
  const subEl = h('span', { class: 'set-sub', hidden: !sub }, sub);
  const labelEl = h('span', { class: 'set-label' }, label, !onClick && helpText ? help(helpText, helpLabel || 'About ' + label.toLowerCase()) : null);
  const kids = [
    h('span', { class: 'tile tile-' + (danger ? 'red' : tint), 'aria-hidden': 'true' }, icon(iconName, 19)),
    h('span', { class: 'set-text' }, labelEl, subEl),
    ...end
  ];
  if (onClick) kids.push(h('span', { class: 'set-chev', 'aria-hidden': 'true' }, icon(external ? 'external' : 'chevron', 18)));
  const el = onClick
    ? h('button', { type: 'button', class: 'set-row' + (danger ? ' danger' : ''), onclick: onClick }, kids)
    : h('div', { class: 'set-row' + (danger ? ' danger' : '') }, kids);
  el.setSub = (text) => { subEl.textContent = text || ''; subEl.hidden = !text; };
  return el;
}

/** A titled group of rows, in one rounded box. */
export function settingGroup(title, rows, { helpText, helpLabel } = {}) {
  return h('section', { class: 'set-group' },
    h('h2', { class: 'grp-label' }, title, helpText ? help(helpText, helpLabel || 'About ' + title.toLowerCase()) : null),
    h('div', { class: 'grp' }, rows));
}
