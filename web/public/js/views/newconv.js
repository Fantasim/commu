// "Add someone": one invitation link (and, tucked away, adding by username).
// Also redeems old contact links (#add=TOKEN) that were sent before invitation links did everything.
import { h } from '../dom.js';
import { post, plainError } from '../api.js';
import { S, refreshRequests } from '../store.js';
import { openDialog, infoDialog } from '../ui.js';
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

/**
 * "Add someone": one invitation link, shown at once (an open one is reused, else one is made). Whoever opens it
 * starts a chat with you: they make an account if they have none, else the chat opens for both (PROTOCOL.md 6).
 * Adding someone by username is still possible, tucked away below.
 */
export function openNewConversation({ tab = 'invite' } = {}) {
  const form = usernameRequestForm();
  const byName = h('details', { class: 'more' },
    h('summary', null, 'Already on Commu? Add them by username'),
    h('div', { class: 'stack more-body' },
      h('p', { class: 'muted' }, 'Type their exact username. They will see your request and can accept it. The link above is quicker: it needs no accepting.'),
      form.el));
  const root = h('div', { class: 'stack-lg' },
    h('p', { class: 'lead-text' }, 'Send this link to the person you want to chat with. When they open it, your chat starts, even if they do not have an account yet.'),
    createInvitePanel({ createLabel: 'Make a link', autoCreate: true }).el,
    byName);
  const dlg = openDialog({ title: 'Add someone', content: root, wide: true });
  if (tab === 'friend') { byName.open = true; form.input.focus(); }
  return dlg;
}
