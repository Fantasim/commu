// The signed-in shell: conversation list on the left, thread or settings on the right.
// On narrow screens only one of the two is visible and the Back button returns to the list.
import { h, icon, clear, avatar, listStamp } from '../dom.js';
import { S, on, convsSorted } from '../store.js';
import { menu } from '../ui.js';
import { openConv, openSettings } from '../router.js';
import { getTextSize, setTextSize, SIZES } from '../prefs.js';
import { createThread } from './thread.js';
import { createSettings } from './settings.js';
import { createCallBanner } from './call.js';
import { openNewConversation } from './newconv.js';

export function mountShell(root, { onLock, onSignOut }) {
  const list = h('ul', { class: 'conv-list', 'aria-label': 'Conversations' });
  const newBtn = h('button', { type: 'button', class: 'btn btn-primary new-btn', onclick: () => openNewConversation() });
  const pane = h('main', { class: 'pane' });
  const banner = createCallBanner();

  function renderNewBtn() {
    clear(newBtn);
    newBtn.append(icon('plus', 18), h('span', null, 'New'));
    const n = S.requests.incoming.length;
    if (n) newBtn.append(h('span', { class: 'badge', 'aria-label': n + (n === 1 ? ' request waiting' : ' requests waiting') }, String(n)));
  }

  function renderList() {
    clear(list);
    const convs = convsSorted();
    if (!convs.length) {
      list.append(h('li', { class: 'list-empty' },
        h('p', null, 'No conversations yet.'),
        h('p', { class: 'muted' }, 'Press New to ask a friend to chat.')));
    }
    for (const c of convs) {
      const current = S.route.name === 'chat' && S.route.conv === c.id;
      const name = c.peer.username;
      const unread = c.unread || 0;
      const online = S.online.has(name);
      const btn = h('button', {
        type: 'button', class: 'conv' + (current ? ' current' : '') + (unread ? ' unread' : ''), 'aria-current': current ? 'true' : undefined,
        'aria-label': name + (unread ? ', ' + unread + ' unread' : '') + (online ? ', online' : '') + (c.preview ? '. ' + c.preview : ''),
        onclick: () => openConv(c.id)
      },
        h('span', { class: 'conv-av' }, avatar(name), online ? h('span', { class: 'dot-online', 'aria-hidden': 'true' }) : null),
        h('span', { class: 'conv-main' },
          h('span', { class: 'conv-top' }, h('span', { class: 'conv-name' }, name), h('span', { class: 'conv-time' }, listStamp(c.lastAt))),
          h('span', { class: 'conv-bottom' }, h('span', { class: 'conv-preview' }, c.preview || 'No messages yet'),
            unread ? h('span', { class: 'badge', 'aria-hidden': 'true' }, String(unread)) : null)));
      list.append(h('li', null, btn));
    }
  }

  const sizeItems = () => SIZES.map((s) => ({ label: s.label + ' (' + s.short + ')', checked: getTextSize() === s.value, onSelect: () => setTextSize(s.value) }));

  function buildMenu() {
    return menu({
      iconName: 'more', ariaLabel: 'Menu', className: 'icon-btn',
      items: [
        { label: 'Settings', icon: 'gear', onSelect: openSettings },
        { label: 'Text size', icon: 'text', submenu: sizeItems() },
        { label: 'How is this private?', icon: 'shield', onSelect: () => window.open('/security.html', '_blank', 'noopener') },
        { label: 'Lock now', icon: 'lock', onSelect: onLock },
        { label: 'Sign out', icon: 'close', danger: true, onSelect: onSignOut }
      ]
    });
  }

  const menuHost = h('div', { class: 'menu-host' });
  function renderMenu() { clear(menuHost); menuHost.append(buildMenu()); }
  window.addEventListener('commu:textsize', renderMenu);

  const sidebar = h('aside', { class: 'sidebar' },
    h('header', { class: 'side-head' },
      h('div', { class: 'brand' }, h('span', { class: 'brand-mark small' }, icon('lock', 18)), h('span', { class: 'brand-name' }, 'Commu')),
      h('div', { class: 'side-actions' }, newBtn, menuHost)),
    h('nav', { class: 'side-scroll', 'aria-label': 'Conversations' }, list),
    h('footer', { class: 'side-foot' }, icon('lock', 16), h('span', null, 'Signed in as ' + S.me.username)));

  const app = h('div', { class: 'app', 'data-view': 'list' }, sidebar, pane);
  clear(root).append(h('div', { class: 'shell' }, banner.el, app));

  let current = null; // { key, destroy }

  function renderPane() {
    const r = S.route;
    const key = r.name === 'settings' ? 'settings' : r.conv ? 'conv:' + r.conv : 'empty';
    app.dataset.view = key === 'empty' ? 'list' : 'thread';
    if (current && current.key === key) return;
    if (current) { current.destroy(); current = null; }
    clear(pane);
    // Claim the slot first: building a view can emit events (e.g. markRead -> 'convs') that call renderPane again.
    const slot = { key, destroy() {} };
    current = slot;
    if (key === 'settings') {
      const s = createSettings({ onLock, onSignOut });
      pane.append(s.el);
      slot.destroy = () => s.destroy();
    } else if (key.startsWith('conv:')) {
      const conv = S.convs.get(r.conv);
      if (!conv) { current = null; pane.append(emptyPane()); return; }
      const t = createThread(conv.id);
      pane.append(t.el);
      slot.destroy = () => t.destroy();
    } else {
      pane.append(emptyPane());
    }
  }

  function emptyPane() {
    const hasAny = S.convs.size > 0;
    return h('div', { class: 'empty-pane' },
      h('span', { class: 'brand-mark big' }, icon('lock', 36)),
      h('h1', null, hasAny ? 'Pick a conversation' : 'Welcome to Commu'),
      h('p', { class: 'muted' }, hasAny ? 'Choose a friend on the left to read and write messages.' : 'Ask a friend to chat with the New button. Only the two of you will be able to read what you write.'),
      h('button', { type: 'button', class: 'btn btn-primary', onclick: () => openNewConversation() }, icon('plus', 18), 'New conversation'));
  }

  const offs = [
    on('convs', () => {
      renderList();
      renderNewBtn();
      if (!current || current.key === 'empty') { current = null; renderPane(); }
    }),
    on('requests', renderNewBtn),
    on('presence', renderList),
    on('route', () => { renderList(); renderPane(); })
  ];

  renderMenu();
  renderNewBtn();
  renderList();
  renderPane();

  return {
    destroy() {
      offs.forEach((f) => f());
      window.removeEventListener('commu:textsize', renderMenu);
      if (current) current.destroy();
      banner.destroy();
    }
  };
}
