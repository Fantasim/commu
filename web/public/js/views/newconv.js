// "New conversation": ask by exact username, answer requests, make or use a contact link.
import { h, icon, clear, copyText, avatar } from '../dom.js';
import { post, del, plainError } from '../api.js';
import { S, on, refreshRequests, acceptRequest } from '../store.js';
import { openDialog, field, errorBox, busy, help, toast, labelWithHelp } from '../ui.js';
import { openConv } from '../router.js';

/** Accepts a full link, a "#add=..." fragment or a bare token. */
export function tokenFromText(text) {
  const t = String(text).trim();
  const m = t.match(/[#&?]add=([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{8,}$/.test(t) ? t : null;
}

export async function redeemLink(token) {
  await post('/api/links/redeem', { token });
  await refreshRequests();
}

export function openNewConversation() {
  const root = h('div', { class: 'stack-lg' });
  let linkUrl = '';
  const dlg = openDialog({ title: 'New conversation', content: root, wide: true });

  const nameField = field({
    label: 'Exact username', placeholder: 'For example: noor', autocomplete: 'off',
    helpText: 'Nobody can browse a list of members. Type the exact name your friend uses. They have to accept before anything is shared with them.',
    helpLabel: 'About usernames'
  });
  const nameErr = errorBox();
  const sendBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Send request');
  const askForm = h('form', { class: 'stack' }, nameField.root, nameErr.el, h('div', null, sendBtn));
  askForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = nameField.input.value.trim().toLowerCase();
    if (!username) { nameErr.set('Please type a name.'); return; }
    nameErr.set('');
    try {
      await busy(sendBtn, 'Sending...', () => post('/api/requests', { username }));
      nameField.input.value = '';
      toast('Request sent to ' + username + '. The chat opens when they accept.');
      await refreshRequests();
    } catch (err) { nameErr.set(plainError(err)); }
  });

  const incoming = h('div', { class: 'stack' });
  const outgoing = h('div', { class: 'stack' });

  function renderRequests() {
    clear(incoming);
    clear(outgoing);
    incoming.append(h('h3', { class: 'sub' }, 'Waiting for you'));
    if (!S.requests.incoming.length) incoming.append(h('p', { class: 'muted' }, 'No one is waiting for an answer.'));
    for (const r of S.requests.incoming) {
      const accept = h('button', { type: 'button', class: 'btn btn-primary small' }, 'Accept');
      const decline = h('button', { type: 'button', class: 'btn btn-ghost small' }, 'Decline');
      accept.addEventListener('click', async () => {
        try {
          const conv = await busy(accept, 'Accepting...', () => acceptRequest(r.id));
          dlg.close();
          openConv(conv.id);
        } catch (err) { toast(plainError(err), 'error'); }
      });
      decline.addEventListener('click', async () => {
        try { await post('/api/requests/' + r.id + '/decline'); await refreshRequests(); } catch (err) { toast(plainError(err), 'error'); }
      });
      incoming.append(h('div', { class: 'row-item' }, avatar(r.username), h('span', { class: 'grow' }, r.username + ' would like to chat'), accept, decline));
    }
    if (S.requests.outgoing.length) {
      outgoing.append(h('h3', { class: 'sub' }, 'Waiting for them'));
      for (const r of S.requests.outgoing) {
        const cancel = h('button', { type: 'button', class: 'btn btn-ghost small' }, 'Cancel');
        cancel.addEventListener('click', async () => {
          try { await del('/api/requests/' + r.id); await refreshRequests(); } catch (err) { toast(plainError(err), 'error'); }
        });
        outgoing.append(h('div', { class: 'row-item' }, avatar(r.username), h('span', { class: 'grow' }, 'Request to ' + r.username), cancel));
      }
    }
  }

  const linkBox = h('div', { class: 'stack' });
  const makeLink = h('button', { type: 'button', class: 'btn btn-ghost' }, icon('link', 18), 'Create a contact link');
  makeLink.addEventListener('click', async () => {
    try {
      const res = await busy(makeLink, 'Creating...', () => post('/api/links'));
      linkUrl = location.origin + '/#add=' + res.token;
      clear(linkBox);
      const input = h('input', { class: 'input mono', readonly: true, value: linkUrl, 'aria-label': 'Your contact link' });
      const copy = h('button', { type: 'button', class: 'btn btn-primary small' }, icon('copy', 16), 'Copy');
      copy.addEventListener('click', async () => toast((await copyText(linkUrl)) ? 'Link copied.' : 'Select the link and copy it by hand.'));
      linkBox.append(h('div', { class: 'row-item' }, input, copy), h('p', { class: 'muted' }, 'Works once, for 24 hours.'));
      input.addEventListener('focus', () => input.select());
    } catch (err) { toast(plainError(err), 'error'); }
  });

  const pasteField = field({ label: 'Have a link from a friend?', placeholder: 'Paste it here', autocomplete: 'off' });
  const pasteErr = errorBox();
  const useBtn = h('button', { type: 'submit', class: 'btn btn-ghost' }, 'Use link');
  const pasteForm = h('form', { class: 'stack' }, pasteField.root, pasteErr.el, h('div', null, useBtn));
  pasteForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = tokenFromText(pasteField.input.value);
    if (!token) { pasteErr.set('That does not look like a contact link.'); return; }
    pasteErr.set('');
    try {
      await busy(useBtn, 'Checking...', () => redeemLink(token));
      pasteField.input.value = '';
      toast('Request sent. The chat opens when they accept.');
    } catch (err) { pasteErr.set(plainError(err)); }
  });

  root.append(
    h('section', { class: 'stack' }, h('h3', { class: 'sub' }, 'Add someone'), askForm),
    h('section', { class: 'stack' }, incoming, outgoing),
    h('section', { class: 'stack' },
      h('h3', { class: 'sub' }, labelWithHelp('Contact link',
        'A link you can send to a friend instead of your name. It works once and expires after 24 hours. Opening it still needs the site password and an account, and you still get to accept.', 'About contact links')),
      makeLink, linkBox, pasteForm)
  );
  renderRequests();
  const off = on('requests', renderRequests);
  const origClose = dlg.close;
  dlg.el.addEventListener('close', off);
  dlg.close = (v) => { off(); origClose(v); };
  setTimeout(() => nameField.input.focus(), 50);
  return dlg;
}
