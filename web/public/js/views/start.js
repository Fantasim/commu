// The get-started card shown where an empty dashboard used to say "nothing". Two clear actions, right there:
// invite a friend (the LINK appears at once) or chat with someone who is already here.
import { h, icon } from '../dom.js';
import { S } from '../store.js';
import { createInvitePanel, usernameRequestForm } from './connect.js';
import { openNewConversation } from './newconv.js';

/** Which card to show: 'welcome' (just joined through a member's link), 'start' (nothing yet), 'pick' (has chats). */
export function startKind() {
  if (S.convs.size > 0) return 'pick';
  return S.welcome && S.welcome.connect ? 'welcome' : 'start';
}

export function createStartCard(kind = startKind()) {
  if (kind === 'pick') {
    return h('div', { class: 'start' },
      h('span', { class: 'brand-mark big' }, icon('lock', 36)),
      h('h1', null, 'Pick a conversation'),
      h('p', { class: 'lead-text' }, 'Choose a friend on the left to read and write messages.'),
      h('div', { class: 'row center-row' },
        h('button', { type: 'button', class: 'btn btn-primary', onclick: () => openNewConversation({ tab: 'invite' }) }, icon('userPlus', 18), 'Invite a friend'),
        h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => openNewConversation({ tab: 'friend' }) }, 'Chat with someone already here')));
  }

  const head = kind === 'welcome'
    ? [
      h('span', { class: 'brand-mark big' }, icon('check', 36)),
      h('h1', null, 'You\'re in.'),
      h('div', { class: 'callout' }, icon('clock', 22),
        h('p', null, 'We asked ' + S.welcome.connect + ' to connect. You can chat as soon as they accept.'))
    ]
    : [
      h('span', { class: 'brand-mark big' }, icon('lock', 36)),
      h('h1', null, 'Welcome to Commu'),
      h('p', { class: 'lead-text' }, 'A private chat for friends. Bring a friend in, or find someone who is already here.')
    ];

  const invite = createInvitePanel({ createLabel: 'Invite a friend' });
  const friend = usernameRequestForm();
  return h('div', { class: 'start' }, ...head,
    kind === 'welcome' ? h('h2', { class: 'while' }, 'While you wait') : null,
    h('section', { class: 'start-action' },
      h('h2', null, 'Invite a friend'),
      h('p', { class: 'muted' }, 'Make a link and send it to your friend. They open it to join Commu.'),
      invite.el),
    h('section', { class: 'start-action' },
      h('h2', null, 'Chat with someone already here'),
      h('p', { class: 'muted' }, 'If they already use Commu, type their exact username.'),
      friend.el));
}
