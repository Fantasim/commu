// "Add someone": one invitation link (and, tucked away, adding by username).
// Also redeems old contact links (#add=TOKEN) that were sent before invitation links did everything.
import { h } from '../dom.js';
import { post, plainError } from '../api.js';
import { S, refreshRequests } from '../store.js';
import { openDialog, infoDialog, help, segmentedTabs } from '../ui.js';
import { createInvitePanel, usernameRequestForm, tokenFromText } from './connect.js';

export { tokenFromText };

/** Redeems a contact link and tells the person the result in plain words (a message box, not a passing toast). */
export async function redeemAndTell(token) {
  try {
    const res = await post('/api/links/redeem', { token });
    await refreshRequests();
    const who = (S.requests.outgoing.find((r) => r.id === res.id) || {}).username;
    await infoDialog({
      title: who ? 'Request sent to ' + who : 'Request sent',
      message: (who ? who + ' will see your request. ' : '') + 'You can chat as soon as they accept.'
    });
  } catch (e) {
    await infoDialog({ title: 'That link did not work', message: plainError(e) });
  }
}

const INVITE_HELP = 'The first person to open the link starts a chat with you. If they have no account yet, they make one. A link works once and stops after 48 hours. Only send it to someone you trust.';

/**
 * The "Add someone" content: two tabs, "Invite link" (the open links, the first made at once) and "Username"
 * (for someone already on Commu). Used by the dialog and by the welcome card.
 */
export function addSomeonePanel({ tab = 'invite', autoCreate = true } = {}) {
  const form = usernameRequestForm();
  const invitePanel = h('div', { class: 'stack' },
    h('p', { class: 'lead-text with-help' }, 'Send a link to one person. Your chat starts when they open it.', help(INVITE_HELP, 'About invite links')),
    createInvitePanel({ autoCreate }).el);
  const namePanel = h('div', { class: 'stack' },
    h('p', { class: 'lead-text' }, 'Already on Commu? Type their exact username. They accept, then you can chat.'),
    form.el);
  const tabs = segmentedTabs([
    { id: 'invite', label: 'Invite link', icon: 'link', panel: invitePanel },
    { id: 'friend', label: 'Username', icon: 'user', panel: namePanel }
  ], { label: 'How to add someone', onChange: (id, byUser) => { if (id === 'friend' && byUser) setTimeout(() => form.input.focus(), 0); } });
  if (tab === 'friend') tabs.select('friend');
  return { el: h('div', { class: 'add-someone' }, tabs.el, invitePanel, namePanel), focusName: () => form.input.focus() };
}

/**
 * "Add someone": the invitation links (an open one is reused, else one is made) and, on its own tab, adding by
 * username. Whoever opens a link starts a chat with you: they make an account if they have none, else the chat
 * opens for both (PROTOCOL.md 6).
 */
export function openNewConversation({ tab = 'invite' } = {}) {
  const panel = addSomeonePanel({ tab });
  const dlg = openDialog({ title: 'Add someone', content: panel.el, className: 'dlg-add' });
  if (tab === 'friend') panel.focusName();
  return dlg;
}
