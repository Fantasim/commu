// Settings: text size, invites, devices, stored history, recovery information, lock and sign out.
import { h, icon, clear, copyText, fmtBytes, fmtExpiry, fmtTime } from '../dom.js';
import { get, post, del, plainError } from '../api.js';
import { S, clearAll } from '../store.js';
import { help, labelWithHelp, confirmDialog, toast, busy, section } from '../ui.js';
import { goList } from '../router.js';
import { createInvitePanel } from './connect.js';
import { SIZES, getTextSize, setTextSize } from '../prefs.js';

const sessionDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

export function createSettings({ onLock, onSignOut }) {
  const el = h('div', { class: 'settings' });

  /* text size */
  const sizeGroup = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': 'Text size' });
  function renderSizes() {
    clear(sizeGroup);
    for (const s of SIZES) {
      const on = getTextSize() === s.value;
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(on), class: 'seg-btn' + (on ? ' on' : '') },
        h('span', { class: 'seg-big size-' + s.value }, s.short), h('span', null, s.label));
      b.addEventListener('click', () => { setTextSize(s.value); renderSizes(); });
      sizeGroup.append(b);
    }
  }
  renderSizes();

  /* invites: the LINKS, with Copy link and Cancel */
  const invites = createInvitePanel({ createLabel: 'Make an invite link' });

  /* devices */
  const sessionList = h('div', { class: 'stack' });
  async function loadSessions() {
    let list = [];
    try { list = await get('/api/sessions'); } catch (e) { toast(plainError(e), 'error'); }
    clear(sessionList);
    for (const s of list) {
      const row = h('div', { class: 'row-item' },
        h('div', { class: 'grow' }, h('div', null, s.label || 'A device'),
          h('div', { class: 'muted' }, s.current ? 'This device, in use now' : 'Last used ' + sessionDate.format(new Date(s.last_seen)))));
      if (!s.current) {
        const b = h('button', { type: 'button', class: 'btn btn-ghost small danger-text', 'aria-label': 'Sign out ' + (s.label || 'that device') }, 'Sign out');
        b.addEventListener('click', async () => {
          try { await del('/api/sessions/' + s.id); await loadSessions(); } catch (e) { toast(plainError(e), 'error'); }
        });
        row.append(b);
      } else row.append(h('span', { class: 'chip chip-ok' }, 'This device'));
      sessionList.append(row);
    }
  }

  /* history */
  const stats = h('p', { class: 'muted' }, 'Counting...');
  async function loadStats() {
    try {
      const s = await get('/api/stats');
      stats.textContent = s.conversations + (s.conversations === 1 ? ' conversation' : ' conversations') + ', ' + s.messages + (s.messages === 1 ? ' message' : ' messages') + ', ' + fmtBytes(s.bytes) + ' of locked data on the server.';
    } catch (e) { stats.textContent = ''; }
  }
  const clearBtn = h('button', { type: 'button', class: 'btn btn-danger-outline' }, icon('trash', 18), 'Clear all conversations');
  clearBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Erase all conversations?',
      message: 'Every conversation is erased for you and for the people you talked to, on the server and on their devices. This cannot be undone.',
      confirmLabel: 'Yes, erase everything', cancelLabel: 'Keep everything', danger: true
    });
    if (!ok) return;
    try { await clearAll(); toast('Everything was erased.'); loadStats(); } catch (e) { toast(plainError(e), 'error'); }
  });

  const back = h('button', { type: 'button', class: 'icon-btn back-btn', 'aria-label': 'Back to all conversations', onclick: goList }, icon('back', 22));

  el.append(
    h('header', { class: 'pane-head' }, back, h('h1', null, 'Settings')),
    h('div', { class: 'pane-scroll' },
      section('Text size', h('p', { class: 'muted' }, 'Makes every word in Commu bigger. Saved on this device.'), sizeGroup),
      section('Invite a friend',
        h('div', { class: 'card-sub' }, labelWithHelp('Invite links',
          'Send the link to a friend. It works once and expires after 48 hours. Any member can invite. Your friend does not need the site password: the link lets them in, and you both have to accept each other before a chat opens. You can have up to 3 open links at a time. Only invite people you trust.', 'About invite links')),
        invites.el),
      section('Your devices', sessionList),
      section('Your history',
        h('div', { class: 'card-sub' }, labelWithHelp('Stored on the server',
          'The server holds your messages only as locked data. It cannot read them. Clearing a conversation erases it for both people.', 'About stored history')),
        stats, h('div', null, clearBtn)),
      section('Keys and recovery',
        h('div', { class: 'card-sub' }, labelWithHelp('Recovery key',
          'You saw your recovery key once, when you made your account. It is not stored anywhere we can read. If you forget your passphrase, sign in with "I forgot my passphrase" and the recovery key. If you lose both, your history stays locked for good.', 'About the recovery key')),
        h('p', { class: 'muted' }, 'Your recovery key was shown once, when you created your account. Keep it somewhere safe and offline.'),
        h('p', null, h('a', { href: '/security.html', target: '_blank', rel: 'noopener' }, 'How Commu keeps your chats private'))),
      section('This device',
        h('p', { class: 'muted' }, 'Signed in as ' + S.me.username + '.'),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn btn-ghost', onclick: onLock }, icon('lock', 18), 'Lock now'),
          h('button', { type: 'button', class: 'btn btn-ghost', onclick: onSignOut }, 'Sign out')))
    )
  );
  loadSessions();
  loadStats();
  return { el, destroy() {} };
}
