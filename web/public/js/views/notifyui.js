// The "Notifications" row of Settings and the one-time banner in the chat list.
import { h, icon } from '../dom.js';
import { plainError } from '../api.js';
import { busy, help, toast, infoDialog, openDialog, iconBtn, toggleSwitch, settingRow } from '../ui.js';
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
    const st = btn ? await busy(btn, 'Turning on...', enablePush) : await enablePush();
    if (st === 'on') toast('Notifications are on for this device.');
    else if (st === 'denied') await infoDialog({ title: 'Notifications are blocked', message: 'This browser blocks notifications for Commu. Allow them in its settings (or in the phone\'s settings), then try again.' });
    return st;
  } catch (e) {
    toast(plainError(e) === 'Something went wrong. Please try again.' ? 'Notifications could not be turned on in this browser.' : plainError(e), 'error');
    return 'off';
  }
}

/** Settings > Notifications as one row: a switch when this browser can do it, else a plain word on why not. */
export function notificationRow() {
  const sw = toggleSwitch({
    label: 'Notifications on this device',
    onChange: async (want) => {
      if (want) {
        const st = await turnOn(null);
        render();
        return st === 'on';
      }
      try { await disablePush(); toast('Notifications are off for this device.'); } catch (e) { toast(plainError(e), 'error'); }
      render();
      return true;
    }
  });
  const test = iconBtn('send', 'Send a test notification', { tip: 'Send a test', size: 19, className: 'small' });
  test.addEventListener('click', async () => {
    try { await sendTestPush(); toast('Sent. It can take a few seconds to arrive.'); } catch (e) { toast(plainError(e), 'error'); }
  });
  const how = h('button', { type: 'button', class: 'btn btn-ghost small' }, 'Show me how');
  how.addEventListener('click', iosGuide);
  const row = settingRow({ iconName: 'bell', tint: 'blue', label: 'Notifications', sub: 'Checking...', end: [test, how, sw], helpText: PRIVACY, helpLabel: 'About notifications' });
  async function render() {
    const st = await pushState();
    test.hidden = st !== 'on';
    how.hidden = st !== 'ios-install';
    sw.hidden = st !== 'on' && st !== 'off';
    sw.set(st === 'on');
    row.setSub({
      on: 'On for this device',
      off: 'When someone writes, calls or starts a chat',
      denied: 'Blocked by this browser. Allow them in its settings.',
      'ios-install': 'Works once Commu is on your Home Screen'
    }[st] || 'This browser cannot show notifications');
  }
  render();
  return row;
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
    el.append(h('p', null, icon('bell', 18), h('span', null, 'Get a notification when someone writes or calls you.')), h('div', { class: 'row' }, yes, later));
    el.hidden = false;
  });
  return el;
}
