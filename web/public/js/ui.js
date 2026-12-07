// Reusable UI parts: tooltip, menu with submenus, dialog, confirm, toast, form field, busy button.
import { h, icon, clear, append } from './dom.js';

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

/** A small "?" button; the long explanation shows on hover, focus or tap and never sits in the main view. */
export function help(text, label = 'What is this?') {
  const id = 'tip' + (++tipSeq);
  const btn = h('button', { type: 'button', class: 'help-btn', 'aria-label': label, 'aria-describedby': id, 'aria-expanded': 'false' }, '?');
  const tip = h('span', { class: 'tip', role: 'tooltip', id, hidden: true }, text);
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

/** Label text followed by a help button. */
export function labelWithHelp(text, helpText, helpLabel) {
  return h('span', { class: 'label-help' }, text, help(helpText, helpLabel));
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
export function menu({ label, iconName, ariaLabel, items, className = '' }) {
  const popId = 'menu' + (++tipSeq);
  const btn = h('button', {
    type: 'button', class: 'btn btn-ghost menu-btn ' + className, 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    'aria-controls': popId, 'aria-label': ariaLabel || undefined
  }, iconName ? icon(iconName, 20) : null, label ? h('span', null, label) : null, label ? icon('chevronDown', 16) : null);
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
export function openDialog({ title, content, actions = [], dismissable = true, wide = false, onClose, description }) {
  const titleId = 'dlg' + (++tipSeq);
  const dlg = h('dialog', { class: 'dlg' + (wide ? ' dlg-wide' : ''), 'aria-labelledby': titleId });
  const body = h('div', { class: 'dlg-body' });
  append(body, [content]);
  const head = h('div', { class: 'dlg-head' }, h('h2', { id: titleId }, title));
  if (dismissable) {
    head.append(h('button', { type: 'button', class: 'icon-btn dlg-x', 'aria-label': 'Close', onclick: () => close() }, icon('close', 20)));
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
  // Initial focus: an explicit autofocus action, else the first real control, never a "?" or the Close button.
  if (!dlg.querySelector('[autofocus]')) {
    const first = dlg.querySelector('input:not([type=hidden]), textarea, select, a[href], button:not(.help-btn):not(.dlg-x)');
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

export function toast(text, kind = 'info') {
  const host = document.getElementById('toasts');
  if (!host) return;
  const t = h('div', { class: 'toast toast-' + kind }, text);
  host.append(t);
  // The host is a popover so it sits in the top layer; re-showing it puts it above any dialog opened since.
  try {
    if (host.showPopover) { if (host.matches(':popover-open')) host.hidePopover(); host.showPopover(); }
  } catch (e) { /* older browsers: it simply shows in normal flow */ }
  setTimeout(() => {
    t.remove();
    try { if (!host.children.length && host.matches(':popover-open')) host.hidePopover(); } catch (e) { /* closed */ }
  }, kind === 'error' ? 8000 : 5000);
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

export function section(title, ...kids) {
  return h('section', { class: 'card' }, h('h2', { class: 'card-title' }, title), ...kids);
}
