// The get-started card shown where an empty dashboard used to say "nothing": the same two tabs as "Add someone",
// invite a friend with a link or add someone who is already here by username.
import { h, icon } from '../dom.js';
import { S } from '../store.js';
import { openNewConversation, addSomeonePanel } from './newconv.js';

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

  return h('div', { class: 'start' },
    h('span', { class: 'brand-mark big' }, icon('lock', 36)),
    h('h1', null, 'Welcome to Commu'),
    h('p', { class: 'lead-text' }, 'A private chat for friends. Invite someone to start chatting.'),
    h('section', { class: 'start-action' }, addSomeonePanel({ autoCreate: false }).el));
}
