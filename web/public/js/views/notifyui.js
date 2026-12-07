// The "Notifications" section of Settings and the one-time banner in the chat list.
import { h, icon, clear } from '../dom.js';
import { plainError } from '../api.js';
import { busy, help, toast, infoDialog, openDialog } from '../ui.js';
import { pushState, enablePush, disablePush, sendTestPush, askedBefore, rememberAsked, IOS_STEPS } from '../notify.js';

const PRIVACY = 'A notification never shows who wrote or what they wrote: only "You have a new message", "Someone is calling you" or "Someone started a chat with you". Tap it to open Commu. A phone that has Commu open on screen gets no notification.';

function iosGuide() {
  openDialog({
    title: 'Notifications on iPhone and iPad',
    content: h('div', { class: 'stack-lg' },
      h('p', { class: 'lead-text' }, 'Apple allows notifications once Commu is on your Home Screen, like an app:'),
      h('ol', { class: 'plain-steps' }, IOS_STEPS.map((s) => h('li', null, s))),
      h('p', { class: 'muted' }, 'This needs iOS 16.4 or newer.')),
    actions: [{ label: 'OK', kind: 'primary', onClick: (close) => close() }]
  });
}

async function turnOn(btn) {
  try {
    const st = await busy(btn, 'Turning on...', enablePush);
    if (st === 'on') toast('Notifications are on for this device.');
    else if (st === 'denied') await infoDialog({ title: 'Notifications are blocked', message: 'This browser blocks notifications for Commu. Allow them in its settings (or in the phone\'s settings), then try again.' });
    return st;
  } catch (e) {
    toast(plainError(e) === 'Something went wrong. Please try again.' ? 'Notifications could not be turned on in this browser.' : plainError(e), 'error');
    return 'off';
  }
}

/** Settings > Notifications. */
export function notificationSection() {
  const body = h('div', { class: 'stack' });
  async function render() {
    const st = await pushState();
    clear(body);
    const line = (text) => h('p', { class: 'muted' }, text);
    if (st === 'on') {
      const off = h('button', { type: 'button', class: 'btn btn-ghost' }, 'Turn off');
      off.addEventListener('click', async () => { await busy(off, 'Turning off...', disablePush); toast('Notifications are off for this device.'); render(); });
      const test = h('button', { type: 'button', class: 'btn btn-ghost' }, icon('sound', 18), 'Send a test');
      test.addEventListener('click', async () => {
        try { await busy(test, 'Sending...', sendTestPush); toast('Sent. It can take a few seconds to arrive.'); } catch (e) { toast(plainError(e), 'error'); }
      });
      body.append(h('p', { class: 'ok-line' }, icon('check', 18), h('span', null, 'Notifications are on for this device.')), h('div', { class: 'row' }, test, off));
    } else if (st === 'off') {
      const on = h('button', { type: 'button', class: 'btn btn-primary' }, icon('sound', 18), 'Turn on notifications');
      on.addEventListener('click', async () => { await turnOn(on); render(); });
      body.append(line('Get a notification on this device when someone writes, calls, or starts a chat with you.'), h('div', null, on));
    } else if (st === 'denied') {
      body.append(line('This browser blocks notifications for Commu. Allow them in its settings (or in the phone\'s settings), then come back here.'));
    } else if (st === 'ios-install') {
      const how = h('button', { type: 'button', class: 'btn btn-primary' }, 'Show me how');
      how.addEventListener('click', iosGuide);
      body.append(line('On iPhone and iPad, notifications work once Commu is on your Home Screen.'), h('div', null, how));
    } else {
      body.append(line('This browser cannot show notifications. Chrome, Firefox, Edge and Safari (on the Home Screen) can.'));
    }
  }
  render();
  return h('div', { class: 'stack' }, h('div', { class: 'card-sub' }, h('span', { class: 'label-help' }, 'On this device', help(PRIVACY, 'About notifications'))), body);
}

/** Asked once, at the top of the chat list: turn notifications on (or, on iPhone, how to). */
export function pushBanner() {
  const el = h('div', { class: 'push-banner', hidden: true });
  if (askedBefore()) return el;
  pushState().then((st) => {
    if (st !== 'off' && st !== 'ios-install') return;
    const later = h('button', { type: 'button', class: 'btn btn-ghost small' }, 'Not now');
    later.addEventListener('click', () => { rememberAsked(); el.remove(); });
    const yes = h('button', { type: 'button', class: 'btn btn-primary small' }, st === 'off' ? 'Turn on' : 'Show me how');
    yes.addEventListener('click', async () => {
      if (st === 'ios-install') { iosGuide(); return; }
      rememberAsked();
      const res = await turnOn(yes);
      if (res === 'on' || res === 'denied') el.remove();
    });
    el.append(h('p', null, icon('sound', 18), h('span', null, 'Get a notification when someone writes or calls you.')), h('div', { class: 'row' }, yes, later));
    el.hidden = false;
  });
  return el;
}
