// The signed-in shell: conversation list on the left (requests first), thread, settings or get-started card on the right.
// On narrow screens only one of the two is visible and the Back button returns to the list.
import { h, icon, clear, avatar, listStamp } from '../dom.js';
import { S, on, convsSorted, acceptRequest, declineRequest, cancelRequest, isTyping, getDraft } from '../store.js';
import { plainError } from '../api.js';
import { menu, toast, busy, iconBtn } from '../ui.js';
import { openConv, openSettings } from '../router.js';
import { getTextSize, setTextSize, SIZES } from '../prefs.js';
import { createThread } from './thread.js';
import { createSettings } from './settings.js';
import { openNewConversation } from './newconv.js';
import { createStartCard, startKind } from './start.js';
import { pushBanner } from './notifyui.js';
import { peerAvatar, myAvatar } from '../profile.js';

export function mountShell(root, { onLock, onSignOut }) {
  const reqBox = h('section', { class: 'requests', 'aria-label': 'Requests', hidden: true });
  const listTitle = h('h2', { class: 'side-title', hidden: true }, 'Conversations');
  const list = h('ul', { class: 'conv-list', 'aria-label': 'Conversations' });
  const sideStart = h('div', { class: 'side-start only-narrow' });
  const sideEmpty = h('p', { class: 'side-empty only-wide' }, 'Your conversations will show up here.');
  const newBtn = iconBtn('userPlus', 'Add someone', { onClick: () => openNewConversation() });
  // Searching the list by name: shown once there are enough conversations for it to help.
  const searchInput = h('input', { type: 'search', class: 'side-search-input', placeholder: 'Search', 'aria-label': 'Search conversations by name', autocomplete: 'off', enterkeyhint: 'search' });
  const searchBox = h('label', { class: 'side-search', hidden: true }, icon('search', 18), searchInput);
  const noMatch = h('p', { class: 'side-empty', hidden: true }, 'Nobody by that name.');
  searchInput.addEventListener('input', () => renderList());
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Escape' && searchInput.value) { e.preventDefault(); searchInput.value = ''; renderList(); } });
  const pane = h('main', { class: 'pane' });

  /* ---------- requests, always at the top ---------- */

  function renderRequests() {
    clear(reqBox);
    const inc = S.requests.incoming;
    const out = S.requests.outgoing;
    reqBox.hidden = !inc.length && !out.length;
    listTitle.hidden = !S.convs.size || reqBox.hidden;
    if (reqBox.hidden) return;
    reqBox.append(h('h2', { class: 'side-title' }, 'Requests'));
    for (const r of inc) {
      const accept = h('button', { type: 'button', class: 'btn btn-primary pill', 'aria-label': 'Accept ' + r.username }, 'Accept');
      const decline = iconBtn('close', 'Decline ' + r.username, { tip: 'Decline', size: 18, className: 'small' });
      accept.addEventListener('click', async () => {
        try {
          const conv = await busy(accept, 'Accepting...', () => acceptRequest(r.id));
          openConv(conv.id);
        } catch (e) { toast(plainError(e), 'error'); }
      });
      decline.addEventListener('click', async () => {
        try { await busy(decline, 'Declining...', () => declineRequest(r.id)); } catch (e) { toast(plainError(e), 'error'); }
      });
      reqBox.append(h('div', { class: 'req' }, avatar(r.username),
        h('span', { class: 'req-text' }, h('strong', null, r.username), h('span', null, 'wants to chat')),
        accept, decline));
    }
    for (const r of out) {
      const cancel = iconBtn('close', 'Cancel request to ' + r.username, { tip: 'Cancel request', size: 18, className: 'small' });
      cancel.addEventListener('click', async () => {
        try { await busy(cancel, 'Cancelling...', () => cancelRequest(r.id)); } catch (e) { toast(plainError(e), 'error'); }
      });
      reqBox.append(h('div', { class: 'req wait' }, h('span', { class: 'req-icon' }, icon('clock', 20)),
        h('span', { class: 'req-text' }, h('strong', null, r.username), h('span', null, 'has not accepted yet')),
        cancel));
    }
  }

  /* ---------- conversation list ---------- */

  // Unsent text shows in the list (not for the conversation open on screen: it is right there).
  function draftLine(c) {
    const d = getDraft(c.id);
    const t = d && d.text.replace(/\s+/g, ' ').trim();
    if (!t || (S.route.name === 'chat' && S.route.conv === c.id)) return null;
    return h('span', { class: 'conv-preview' }, h('span', { class: 'draft-word' }, 'Draft: '), t.slice(0, 80));
  }

  function renderList() {
    clear(list);
    const all = convsSorted();
    searchBox.hidden = all.length < 5 && !searchInput.value;
    const q = searchBox.hidden ? '' : searchInput.value.trim().toLowerCase();
    const convs = q ? all.filter((c) => c.peer.username.toLowerCase().includes(q)) : all;
    listTitle.hidden = !convs.length || reqBox.hidden; // a title only to set the list apart from requests above it
    sideEmpty.hidden = all.length > 0;
    noMatch.hidden = !q || convs.length > 0;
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
        h('span', { class: 'conv-av' }, peerAvatar(c), online ? h('span', { class: 'dot-online', 'aria-hidden': 'true' }) : null),
        h('span', { class: 'conv-main' },
          h('span', { class: 'conv-top' }, h('span', { class: 'conv-name' }, name), h('span', { class: 'conv-time' }, listStamp(c.lastAt))),
          h('span', { class: 'conv-bottom' }, isTyping(c.id)
            ? h('span', { class: 'conv-preview typing-line' }, 'typing', h('span', { class: 'typing-dots', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')))
            : draftLine(c) || h('span', { class: 'conv-preview' }, c.preview || 'No messages yet'),
            unread ? h('span', { class: 'badge', 'aria-hidden': 'true' }, String(unread)) : null)));
      list.append(h('li', null, btn));
    }
  }

  /* phones show only the sidebar on the list screen, so the get-started card also lives here when there is nothing yet */
  let sideKind = null;
  function renderSideStart() {
    const kind = startKind();
    const want = kind === 'pick' ? null : kind;
    if (want === sideKind) return;
    sideKind = want;
    clear(sideStart);
    if (want) sideStart.append(createStartCard(want));
  }

  /* ---------- menu ---------- */

  const sizeItems = () => SIZES.map((s) => ({ label: s.label + ' (' + s.short + ')', checked: getTextSize() === s.value, onSelect: () => setTextSize(s.value) }));
  function buildMenu() {
    return menu({
      iconName: 'more', ariaLabel: 'Menu', className: 'icon-btn', iconSize: 22,
      items: [
        { label: 'Add someone', icon: 'userPlus', onSelect: () => openNewConversation() },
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

  const footer = h('footer', { class: 'side-foot' });
  const settingsBtn = iconBtn('gear', 'Settings', { onClick: openSettings, tipPos: 'top' });
  const renderFooter = () => { footer.replaceChildren(myAvatar('sm'), h('span', { class: 'side-me' }, S.me.username), settingsBtn); };
  renderFooter();
  const sidebar = h('aside', { class: 'sidebar' },
    h('header', { class: 'side-head' },
      h('div', { class: 'brand' }, h('span', { class: 'brand-mark small' }, icon('lock', 18)), h('span', { class: 'brand-name' }, 'Commu')),
      h('div', { class: 'side-actions' }, newBtn, menuHost)),
    searchBox,
    h('nav', { class: 'side-scroll', 'aria-label': 'Requests and conversations' }, pushBanner(), reqBox, listTitle, list, noMatch, sideEmpty, sideStart),
    footer);

  const app = h('div', { class: 'app', 'data-view': 'list' }, sidebar, pane);
  clear(root).append(h('div', { class: 'shell' }, app));

  /* ---------- the right-hand pane ---------- */

  let current = null; // { key, destroy }

  function renderPane() {
    const r = S.route;
    const key = r.name === 'settings' ? 'settings' : r.conv ? 'conv:' + r.conv : 'empty:' + startKind();
    app.dataset.view = key.startsWith('empty') ? 'list' : 'thread';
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
      if (!conv) { current = null; pane.append(createStartCard()); return; }
      const t = createThread(conv.id);
      pane.append(t.el);
      slot.destroy = () => t.destroy();
    } else {
      pane.append(h('div', { class: 'pane-scroll start-wrap' }, createStartCard()));
    }
  }

  function refresh() {
    renderList();
    renderRequests();
    renderSideStart();
    renderPane();
  }

  const offs = [
    on('convs', refresh),
    on('requests', () => { renderRequests(); renderSideStart(); }),
    on('presence', renderList),
    on('typing', renderList),
    on('drafts', renderList),
    on('route', () => { renderList(); renderPane(); }),
    on('me', () => { renderFooter(); renderList(); })
  ];

  renderMenu();
  refresh();

  return {
    destroy() {
      offs.forEach((f) => f());
      window.removeEventListener('commu:textsize', renderMenu);
      if (current) current.destroy();
    }
  };
}
