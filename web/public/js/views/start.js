// The get-started card shown where an empty dashboard used to say "nothing". Two clear actions, right there:
// invite a friend (the LINK appears at once) or chat with someone who is already here.
import { h, icon } from '../dom.js';
import { S } from '../store.js';
import { createInvitePanel, usernameRequestForm } from './connect.js';
import { openNewConversation } from './newconv.js';

/** Which card to show: 'start' (nothing yet) or 'pick' (has chats). */
export function startKind() {
  return S.convs.size > 0 ? 'pick' : 'start';
}

export function createStartCard(kind = startKind()) {
  if (kind === 'pick') {
    return h('div', { class: 'start' },
      h('span', { class: 'brand-mark big' }, icon('lock', 36)),
      h('h1', null, 'Pick a conversation'),
      h('p', { class: 'lead-text' }, 'Choose a friend on the left to read and write messages.'),
      h('div', { class: 'row center-row' },
        h('button', { type: 'button', class: 'btn btn-primary', onclick: () => openNewConversation() }, icon('userPlus', 18), 'Add someone')));
  }

  const head = [
    h('span', { class: 'brand-mark big' }, icon('lock', 36)),
    h('h1', null, 'Welcome to Commu'),
    h('p', { class: 'lead-text' }, 'A private chat for friends. Send someone your invitation link to start chatting.')
  ];

  const invite = createInvitePanel({ createLabel: 'Make an invitation link' });
  const friend = usernameRequestForm();
  return h('div', { class: 'start' }, ...head,
    h('section', { class: 'start-action' },
      h('h2', null, 'Invite someone'),
      h('p', { class: 'muted' }, 'Make a link and send it to the person. When they open it, your chat starts, even if they do not have an account yet.'),
      invite.el),
    h('details', { class: 'more start-more' },
      h('summary', null, 'Already on Commu? Add them by username'),
      h('div', { class: 'stack more-body' }, friend.el)));
}
