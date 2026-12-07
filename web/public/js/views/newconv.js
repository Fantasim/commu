// "Add someone": two plain choices, as tabs. 1) invite a friend with a link  2) chat with someone already here.
// Also home of the contact-link helpers (#add=TOKEN).
import { h, icon, clear, copyText } from '../dom.js';
import { post, plainError } from '../api.js';
import { S, refreshRequests } from '../store.js';
import { openDialog, field, errorBox, busy, infoDialog, labelWithHelp, toast } from '../ui.js';
import { createInvitePanel, usernameRequestForm, tokenFromText, contactLink } from './connect.js';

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

export function openNewConversation({ tab = 'invite' } = {}) {
  const root = h('div', { class: 'stack-lg' });
  const tabs = h('div', { class: 'seg tabs', role: 'group', 'aria-label': 'How do you want to add someone?' });
  const dlg = openDialog({ title: 'Add someone', content: root, wide: true });

  /* tab 1: invite with a link */
  const invitePart = h('div', { class: 'stack-lg' },
    h('p', { class: 'lead-text' }, 'Send this link to a friend. When they open it they can join Commu, and you two can chat.'),
    createInvitePanel({ createLabel: 'Create an invite link' }).el);

  /* tab 2: someone already here (+ contact links, tucked away) */
  const form = usernameRequestForm();
  const linkOut = h('div', { class: 'stack' });
  const makeLink = h('button', { type: 'button', class: 'btn btn-ghost' }, icon('link', 18), 'Create a contact link');
  makeLink.addEventListener('click', async () => {
    try {
      const res = await busy(makeLink, 'Creating...', () => post('/api/links'));
      const url = contactLink(res.token);
      clear(linkOut);
      const input = h('input', { class: 'input mono', readonly: true, value: url, 'aria-label': 'Your contact link' });
      input.addEventListener('focus', () => input.select());
      const copy = h('button', { type: 'button', class: 'btn btn-primary small' }, icon('copy', 16), 'Copy');
      copy.addEventListener('click', async () => toast((await copyText(url)) ? 'Link copied.' : 'Select the link and copy it by hand.'));
      linkOut.append(h('div', { class: 'row-item' }, input, copy), h('p', { class: 'muted' }, 'Works once, for 24 hours.'));
    } catch (e) { toast(plainError(e), 'error'); }
  });
  const pasteF = field({ label: 'Have a contact link from a friend?', placeholder: 'Paste it here', autocomplete: 'off' });
  const pasteErr = errorBox();
  const pasteOk = h('p', { class: 'ok-line', role: 'status', hidden: true });
  const useBtn = h('button', { type: 'submit', class: 'btn btn-ghost' }, 'Use link');
  const pasteForm = h('form', { class: 'stack' }, pasteF.root, pasteErr.el, pasteOk, h('div', null, useBtn));
  pasteForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = tokenFromText(pasteF.input.value);
    pasteOk.hidden = true;
    if (!token) { pasteErr.set('That does not look like a contact link.'); return; }
    pasteErr.set('');
    try {
      await busy(useBtn, 'Checking...', () => post('/api/links/redeem', { token }));
      await refreshRequests();
      pasteF.input.value = '';
      pasteOk.textContent = 'Request sent. You can chat as soon as they accept.';
      pasteOk.hidden = false;
    } catch (ex) { pasteErr.set(plainError(ex)); }
  });
  const more = h('details', { class: 'more' },
    h('summary', null, 'More ways to connect'),
    h('div', { class: 'stack-lg more-body' },
      h('div', { class: 'stack' }, h('h3', { class: 'sub' }, labelWithHelp('Contact link',
        'A link you can send to someone who already has an account, instead of typing their name. It works once and expires after 24 hours, and you still get to accept their request.', 'About contact links')), makeLink, linkOut),
      pasteForm));
  const friendPart = h('div', { class: 'stack-lg' },
    h('p', { class: 'lead-text' }, 'If your friend already uses Commu, type their exact username. They will see your request and can accept it.'),
    form.el, more);

  const parts = { invite: invitePart, friend: friendPart };
  const buttons = {};
  for (const [k, label] of [['invite', 'Invite a friend'], ['friend', 'Someone already here']]) {
    buttons[k] = h('button', { type: 'button', class: 'seg-btn', 'aria-pressed': 'false' }, h('span', null, label));
    buttons[k].addEventListener('click', () => show(k, true));
    tabs.append(buttons[k]);
  }
  function show(which, focus) {
    tab = which;
    for (const k of Object.keys(parts)) {
      parts[k].hidden = k !== which;
      buttons[k].className = 'seg-btn' + (k === which ? ' on' : '');
      buttons[k].setAttribute('aria-pressed', String(k === which));
    }
    if (focus && which === 'friend') form.input.focus();
  }
  root.append(tabs, invitePart, friendPart);
  show(tab, tab === 'friend');
  return dlg;
}
