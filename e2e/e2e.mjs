// End-to-end test: the real Go server, two real Chromium browsers, fake camera and microphone.
// Run: node e2e/e2e.mjs   (needs a built binary at $COMMU_BIN, default ./commu, and playwright-core)
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(process.env.PW_MODULES || '/home/louis/dev/loggito/node_modules/');
const { chromium } = require('playwright-core');

const BIN = process.env.COMMU_BIN || './commu';
const JSQR = process.env.JSQR || (() => { try { return require.resolve('jsqr/dist/jsQR.js'); } catch { return ''; } })();
const CHROME = process.env.CHROME || process.env.HOME + '/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome';
const SHOTS = process.env.SHOTS || join(tmpdir(), 'commu-shots');
mkdirSync(SHOTS, { recursive: true });
const REMOTE = process.env.E2E_URL; // run against a deployed site instead of a local server
const PORT = 8091, URL = REMOTE || `http://127.0.0.1:${PORT}/`;
const dataDir = mkdtempSync(join(tmpdir(), 'commu-e2e-'));
const env = {
  ...process.env, COMMU_ADDR: `127.0.0.1:${PORT}`, COMMU_PUBLIC_HOST: `127.0.0.1:${PORT}`, COMMU_DEV_MODE: 'true',
  COMMU_DATA_DIR: dataDir, COMMU_SECRET: 'x'.repeat(40),
};

const server = REMOTE ? { stdout: { on() {} }, stderr: { on() {} }, kill() {} } : spawn(BIN, ['serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));
const stop = () => { try { server.kill('SIGTERM'); } catch {} };
process.on('exit', stop);

for (let i = 0; i < 50; i++) {
  try { const r = await fetch(URL + 'healthz'); if (r.ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}
const invite = () => /Invite code: (\S+)/.exec((REMOTE ? execFileSync('sh', ['-c', process.env.E2E_INVITE_CMD]) : execFileSync(BIN, ['invite'], { env })).toString())[1];

const browser = await chromium.launch({
  executablePath: CHROME, headless: true,
  args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const problems = [];
let failed = 0;
const T = { timeout: 15000 };
async function step(name, fn) {
  try { await fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + String(e.message).split('\n').slice(0, 3).join('\n      ')); }
}
async function person(name) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'camera'] });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`${name} console.error: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name} pageerror: ${e.message}`));
  return { name, ctx, page };
}
const alice = await person('alice'), bobby = await person('bobby'), carol = await person('carol');
const pass = 'correct horse battery';
const shot = (p, name) => p.screenshot({ path: SHOTS + '/' + name });

async function signInAs(page, name) {
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Password', { exact: true }).fill(pass);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}
async function fillCreate(page, name) {
  await page.getByLabel('Your name', { exact: true }).fill(name);
  await page.getByLabel('Password', { exact: true }).fill(pass);
  await page.getByLabel('Repeat the password', { exact: true }).fill(pass);
}
/** Right after "Create my account": no extra screen (no recovery key), straight into the app. */
async function finishSignUp(p, shotName) {
  const { page } = p;
  await page.locator('.auth').waitFor({ state: 'detached', timeout: 15000 });
  if (await page.getByRole('dialog').count()) throw new Error('no dialog may stand between sign-up and the app');
  if (shotName) await shot(page, shotName);
}
/** Operator-made code typed by hand: "I have an invite code" on the sign-in screen. */
async function signUpManual(p) {
  const { page } = p;
  await page.goto(URL);
  if (await page.getByLabel('Access password').count()) throw new Error('there is no site password any more');
  await page.getByRole('button', { name: 'I have an invite code' }).click();
  await page.getByLabel('Invite code', { exact: true }).fill(invite());
  await fillCreate(page, p.name);
  await page.getByRole('button', { name: 'Create my account' }).click();
  await finishSignUp(p);
}
/** A member's invite LINK: no site password, lands on account creation, greets the inviter. */
async function signUpViaLink(p, link, inviter, shots = '') {
  const { page } = p;
  await page.goto(link);
  await page.getByRole('heading', { name: inviter + ' invited you to Commu' }).waitFor(T);
  if (await page.getByLabel('Access password').count()) throw new Error('an invite link must not ask for the site password');
  if (await page.getByLabel('Invite code').count()) throw new Error('the invite is already accepted: no code field');
  if (/#join=/.test(page.url())) throw new Error('the invite code must be removed from the address bar: ' + page.url());
  if (/step\s+\d/i.test(await page.locator('body').innerText())) throw new Error('no step counters');
  if (shots) await shot(page, shots + '-invite-opened.png');
  await fillCreate(page, p.name);
  await page.getByRole('button', { name: 'Create my account' }).click();
  await finishSignUp(p, shots ? shots + '-signed-up.png' : '');
}
/** Reads the link out of the invite box the app shows. */
async function readInviteLink(page, scope = page) {
  const box = scope.locator('.invite-link').first();
  await box.waitFor(T);
  return box.inputValue();
}

await step('alice (first member) signs up with a typed operator code; empty dashboard is a get-started card', async () => {
  await signUpManual(alice);
  const a = alice.page;
  await a.getByRole('heading', { name: 'Welcome to Commu' }).waitFor(T);
  await a.locator('.start').getByRole('heading', { name: 'Invite someone' }).waitFor(T);
  await a.locator('.pane .start').getByText('Already on Commu? Add them by username').waitFor(T);
  await shot(a, '01-empty-dashboard.png');
});

let linkBobby = '';
await step('alice makes an invitation link: it appears at once, with Copy link', async () => {
  const a = alice.page;
  await a.locator('.start').getByRole('button', { name: 'Make an invitation link' }).click();
  linkBobby = await readInviteLink(a, a.locator('.start'));
  if (!/\/#join=[^\s]+$/.test(linkBobby) || !linkBobby.startsWith(new globalThis.URL(a.url()).origin)) throw new Error('link format: ' + linkBobby);
  await a.locator('.start').getByRole('button', { name: /Copy link/ }).waitFor(T);
  await a.getByText('Works once, for 48 hours. Send it only to the person you want to chat with.').first().waitFor(T);
  await a.locator('.start').getByRole('button', { name: /Copy link/ }).click();
  await a.locator('.copy-status').first().waitFor(T);
  await shot(a, '02-invite-link-created.png');
});

await step('bobby opens the invite LINK: no password, signs up, lands straight in the chat with alice', async () => {
  await signUpViaLink(bobby, linkBobby, 'alice', '03');
  const b = bobby.page;
  await b.getByRole('heading', { name: 'alice' }).waitFor(T);
  await b.getByLabel('Write a message to alice', { exact: true }).waitFor(T);
  await b.getByText('You\'re in. Say hello to alice.').waitFor(T);
  if (await b.locator('.requests .req').count()) throw new Error('nothing may be left waiting: the invite is the agreement');
  await shot(b, '04-bobby-in-chat.png');
});

await step('alice gets the chat with bobby live, nothing to accept', async () => {
  const a = alice.page;
  await a.locator('.conv', { hasText: 'bobby' }).waitFor(T);
  await a.getByText('bobby opened your invitation. You can chat now.').waitFor(T);
  if (await a.locator('.requests .req').count()) throw new Error('no request should exist for an invited friend');
  await shot(a, '05-alice-has-chat.png');
});

await step('carol signs up with a typed code; alice asks her by exact name; carol accepts from the sidebar', async () => {
  const a = alice.page, c = carol.page;
  await signUpManual(carol);
  await a.locator('.new-btn').click();
  const dlg = a.getByRole('dialog', { name: 'Add someone' });
  await dlg.locator('.invite-link').first().waitFor(T); // the link is there at once, nothing to press
  await shot(a, '05b-add-someone.png');
  await dlg.getByText('Already on Commu? Add them by username').click();
  await a.getByLabel('Their exact username', { exact: true }).fill('carol');
  await a.getByRole('button', { name: 'Send request' }).click();
  await a.getByText(/Request sent to carol/).waitFor(T);
  await a.keyboard.press('Escape');
  await a.locator('.requests .req.wait', { hasText: 'Waiting for carol' }).waitFor(T);
  await c.locator('.requests .req', { hasText: 'alice wants to chat' }).getByRole('button', { name: 'Accept alice' }).click();
  await c.locator('.conv', { hasText: 'alice' }).waitFor(T);
  await a.locator('.conv', { hasText: 'carol' }).waitFor(T);
});

/** Opens "Add someone" and returns the invitation link shown there (made at once when none is open). */
async function linkFrom(page) {
  await page.locator('.new-btn').click();
  const dlg = page.getByRole('dialog', { name: 'Add someone' });
  const link = await readInviteLink(page, dlg);
  await page.keyboard.press('Escape');
  return link;
}

await step('a member opens an invitation link: the chat starts at once, the link is used up', async () => {
  const b = bobby.page, c = carol.page;
  const link = await linkFrom(c);
  await b.goto(link);
  await b.getByText('You can chat with carol now.').waitFor(T);
  await b.getByRole('heading', { name: 'carol' }).waitFor(T);
  if (/#join=/.test(b.url())) throw new Error('the code must leave the address bar');
  await c.getByText('bobby opened your invitation. You can chat now.').waitFor(T);
  await c.locator('.conv', { hasText: 'bobby' }).waitFor(T);
  await b.goto(link); // the same link again: it is used up
  await b.getByRole('dialog', { name: 'This invitation does not work any more' }).waitFor(T);
  await b.getByRole('button', { name: 'OK' }).click();
  const own = await linkFrom(c); // one's own link
  await c.goto(own);
  await c.getByRole('dialog', { name: 'This is your own link' }).waitFor(T);
  await c.getByRole('button', { name: 'OK' }).click();
});

await step('already chatting: the link opens the same chat; opened while signed out, it survives the sign-in', async () => {
  const link = await linkFrom(alice.page);
  const fresh = await person('bobby2');
  const p = fresh.page;
  await p.goto(link);
  await p.getByRole('heading', { name: 'alice invited you to Commu' }).waitFor(T);
  await p.getByRole('button', { name: 'I already have an account' }).click();
  await p.getByText('After you sign in, your chat with alice starts.').waitFor(T);
  await signInAs(p, 'bobby');
  await p.getByText('You already chat with alice. Here is your conversation.').waitFor(T);
  await p.getByRole('heading', { name: 'alice' }).waitFor(T);
  await p.waitForTimeout(500);
  if (await p.locator('.conv', { hasText: 'alice' }).count() !== 1) throw new Error('still one chat with alice');
});

await step('messages are end-to-end: sent, delivered live, decrypted', async () => {
  const a = alice.page, b = bobby.page;
  await a.locator('.conv', { hasText: 'bobby' }).click();
  await b.locator('.conv', { hasText: 'alice' }).click();
  await a.getByLabel('Write a message to bobby', { exact: true }).fill('Secret lunch plan: tacos at noon');
  await a.getByLabel('Write a message to bobby', { exact: true }).press('Enter');
  await b.locator('.msg.in', { hasText: 'Secret lunch plan: tacos at noon' }).waitFor(T);
  await b.getByLabel('Write a message to alice', { exact: true }).fill('Sounds great, I will bring salsa');
  await b.getByLabel('Write a message to alice', { exact: true }).press('Enter');
  await a.locator('.msg.in', { hasText: 'bring salsa' }).waitFor(T);
  // Ticks: both have the thread open, so each side's last message shows "Read", live.
  await a.locator('.msg.out', { hasText: 'tacos at noon' }).locator('.ticks-read', { hasText: 'Read' }).waitFor(T);
  await b.locator('.msg.out', { hasText: 'bring salsa' }).locator('.ticks-read', { hasText: 'Read' }).waitFor(T);
  await a.screenshot({ path: SHOTS + '/e2e-02-chat.png' });
});

await step('"is typing": shown live under the name and in the list, gone when the message arrives or the box is cleared', async () => {
  const a = alice.page, b = bobby.page;
  const box = a.getByLabel('Write a message to bobby', { exact: true });
  await box.pressSequentially('Are you coming', { delay: 30 });
  await b.locator('.thread-head .typing-line:not([hidden])').waitFor(T);
  await b.locator('.conv', { hasText: 'alice' }).locator('.typing-line').waitFor(T);
  await shot(b, 'e2e-02b-typing.png');
  await box.press('Enter');
  await b.locator('.msg.in', { hasText: 'Are you coming' }).waitFor(T);
  await b.locator('.thread-head .typing-line').waitFor({ state: 'hidden', timeout: 3000 });
  await box.pressSequentially('hmm', { delay: 30 });
  await b.locator('.thread-head .typing-line:not([hidden])').waitFor(T);
  await box.fill('');
  await box.dispatchEvent('input');
  await b.locator('.thread-head .typing-line').waitFor({ state: 'hidden', timeout: 3000 });
});

await step('the database holds only ciphertext, no plaintext anywhere', async () => {
  if (REMOTE) return;
  const out = execFileSync('python3', ['-c', `
import sqlite3,sys
c=sqlite3.connect('${dataDir}/commu.db')
rows=c.execute("select iv,ct from messages where kind='msg'").fetchall()
blob=' '.join(a+b for a,b in rows)+' '.join(str(x) for x in c.execute('select * from users').fetchall())
assert len(rows)>=2, rows
for needle in ['tacos','salsa','lunch','${pass}']:
    assert needle not in blob, needle
print('ok', len(rows))
`]).toString();
  if (!out.startsWith('ok')) throw new Error(out);
});

await step('reload keeps you signed in with your key', async () => {
  await bobby.page.reload();
  await bobby.page.locator('.conv', { hasText: 'alice' }).click();
  await bobby.page.locator('.msg.in', { hasText: 'tacos at noon' }).waitFor(T);
});

await step('safety numbers are identical on both sides', async () => {
  const read = async (p) => {
    await p.page.getByRole('button', { name: 'More options for this conversation' }).click();
    await p.page.getByRole('menuitem', { name: 'Safety number' }).click();
    await p.page.locator('.safety-grid span').first().waitFor(T);
    const t = (await p.page.locator('.safety-grid').textContent()).replace(/\s+/g, ' ').trim();
    return t;
  };
  const x = await read(alice), y = await read(bobby);
  if (x !== y || !/^(\d{5} ?){12}$/.test(x)) throw new Error(`mismatch: ${x} vs ${y}`);
});

await step('video call: ring, answer, media flows both ways, call code matches', async () => {
  const a = alice.page, b = bobby.page;
  await a.getByRole('button', { name: /Video call/ }).first().click();
  const dlg = b.getByRole('alertdialog', { name: 'Incoming call' });
  await dlg.waitFor(T);
  await b.screenshot({ path: SHOTS + '/e2e-03-ringing.png' });
  await dlg.getByRole('button', { name: 'Answer with video' }).click();
  for (const p of [a, b]) {
    await p.locator('.call').waitFor(T);
    await p.waitForFunction(() => Array.from(document.querySelectorAll('.call video')).some((v) => v.videoWidth > 0 && !v.paused), null, { timeout: 25000 });
  }
  const codeOf = async (p) => (await p.locator('.call').innerText()).match(/([a-z]+) · ([a-z]+) · ([a-z]+) · ([a-z]+)/)?.[0];
  await a.waitForFunction(() => /[a-z]+ · [a-z]+ · [a-z]+ · [a-z]+/.test(document.querySelector('.call').innerText), null, T);
  await b.waitForFunction(() => /[a-z]+ · [a-z]+ · [a-z]+ · [a-z]+/.test(document.querySelector('.call').innerText), null, T);
  const ca = await codeOf(a), cb = await codeOf(b);
  if (!ca || ca !== cb) throw new Error(`call codes differ: ${ca} vs ${cb}`);
  await a.screenshot({ path: SHOTS + '/e2e-04-call.png' });
});

await step('chat inside the call works both ways', async () => {
  const a = alice.page, b = bobby.page;
  await a.locator('.call-controls').getByRole('button', { name: 'Chat', exact: true }).click();
  await b.locator('.call-controls').getByRole('button', { name: 'Chat', exact: true }).click();
  await a.locator('.call-chat').getByLabel('Write a message to bobby', { exact: true }).fill('Can you see me?');
  await a.locator('.call-chat').getByLabel('Write a message to bobby', { exact: true }).press('Enter');
  await b.locator('.call-chat .msg.in', { hasText: 'Can you see me?' }).waitFor(T);
  await a.screenshot({ path: SHOTS + '/e2e-05-call-chat.png' });
});

if (REMOTE) await step('TURN relay: the server hands out credentials and allocates a relay candidate', async () => {
  const cands = await alice.page.evaluate(async () => {
    const r = await fetch('/api/ice'); const { iceServers } = await r.json();
    if (!iceServers.length) return ['no-ice-servers'];
    const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: 'relay' });
    const found = [];
    pc.onicecandidate = (e) => { if (e.candidate) found.push(e.candidate.candidate); };
    pc.createDataChannel('x');
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((res) => { setTimeout(res, 8000); pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && res(); });
    pc.close();
    return found;
  });
  if (!cands.some((c) => / typ relay /.test(c))) throw new Error('no relay candidate: ' + JSON.stringify(cands));
});

await step('ending the call ends it for both', async () => {
  await alice.page.locator('.call-controls').getByRole('button', { name: 'End call' }).click();
  await alice.page.locator('.call').waitFor({ state: 'detached', timeout: 15000 });
  await bobby.page.locator('.call').waitFor({ state: 'detached', timeout: 15000 });
});

await step('photo + video: made smaller in the browser, encrypted, shown in a grid, viewer and gallery', async () => {
  const a = alice.page, b = bobby.page;
  await a.locator('.conv', { hasText: 'bobby' }).click();
  await b.locator('.conv', { hasText: 'alice' }).click();
  // A big photo (3000x2000) and a 1080p video, made in the page like a phone camera would.
  const files = await a.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 3000; c.height = 2000;
    const g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 3000, 2000);
    grad.addColorStop(0, '#2a7'); grad.addColorStop(1, '#a27');
    g.fillStyle = grad; g.fillRect(0, 0, 3000, 2000);
    g.fillStyle = '#fff'; g.font = '200px sans-serif'; g.fillText('Commu photo', 400, 1000);
    const png = await new Promise((r) => c.toBlob(r, 'image/png'));
    const v = document.createElement('canvas');
    v.width = 1920; v.height = 1080;
    const vg = v.getContext('2d');
    const rec = new MediaRecorder(v.captureStream(30), { mimeType: 'video/webm', videoBitsPerSecond: 8_000_000 });
    const chunks = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise((r) => { rec.onstop = r; });
    rec.start(200);
    const t0 = performance.now();
    await new Promise((resolve) => {
      const frame = () => {
        const t = performance.now() - t0;
        vg.fillStyle = 'hsl(' + (t / 10 % 360) + ',70%,40%)'; vg.fillRect(0, 0, 1920, 1080);
        for (let i = 0; i < 300; i++) { vg.fillStyle = 'hsl(' + (i * 37 % 360) + ',80%,60%)'; vg.fillRect((i * 97 + t) % 1920, (i * 53) % 1080, 40, 40); }
        if (t < 2500) requestAnimationFrame(frame); else resolve();
      };
      frame();
    });
    rec.stop();
    await done;
    const webm = new Blob(chunks, { type: 'video/webm' });
    const b64 = async (blob) => { const u8 = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
    return { png: await b64(png), pngSize: png.size, webm: await b64(webm), webmSize: webm.size };
  });
  await a.getByRole('button', { name: 'Add a photo, video or code' }).click();
  const chooser = a.waitForEvent('filechooser');
  await a.getByRole('menuitem', { name: 'Photo or video' }).click();
  await (await chooser).setFiles([
    { name: 'big.png', mimeType: 'image/png', buffer: Buffer.from(files.png, 'base64') },
    { name: 'clip.webm', mimeType: 'video/webm', buffer: Buffer.from(files.webm, 'base64') }
  ]);
  await a.locator('.tray-item').nth(1).waitFor(T);
  await a.getByLabel('Write a message to bobby', { exact: true }).fill('Holiday pictures');
  await shot(a, '16-tray.png');
  await a.getByRole('button', { name: 'Send', exact: true }).click();
  await a.locator('.msg.pending .send-progress').first().waitFor(T);
  await shot(a, '17-sending.png');
  const tiles = b.locator('.msg.in .media-grid .media-tile');
  await tiles.nth(1).waitFor({ timeout: 60000 });
  await b.locator('.msg.in', { hasText: 'Holiday pictures' }).waitFor(T);
  await b.waitForFunction(() => [...document.querySelectorAll('.msg.in .media-tile img')].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15000 });
  await shot(b, '18-media-received.png');
  // Viewer: the photo is at most 2048 px wide now; Next shows the video.
  await tiles.first().click();
  const viewer = b.getByRole('dialog', { name: 'Photos and videos' });
  await viewer.locator('img.vw-media').waitFor(T);
  const w = await viewer.locator('img.vw-media').evaluate((i) => new Promise((r) => (i.complete ? r(i.naturalWidth) : (i.onload = () => r(i.naturalWidth)))));
  if (!(w > 0 && w <= 2048)) throw new Error('photo must be resized to 2048 px at most, got ' + w);
  await viewer.getByText('1 / 2').waitFor(T);
  if (await viewer.locator('.vw-strip .vw-thumb').count() !== 2) throw new Error('the strip shows every photo and video');
  await shot(b, '19-viewer.png');
  await viewer.getByRole('button', { name: 'Next' }).click();
  await viewer.locator('video.vw-media').waitFor(T);
  const vw = await viewer.locator('video.vw-media').evaluate((v) => new Promise((r) => (v.videoWidth ? r(v.videoWidth) : (v.onloadedmetadata = () => r(v.videoWidth)))));
  if (!(vw > 0 && vw <= 1280)) throw new Error('video must be made smaller (<= 1280 px), got ' + vw);
  await b.keyboard.press('Escape');
  // Gallery from the conversation menu.
  await b.getByRole('button', { name: 'More options for this conversation' }).click();
  await b.getByRole('menuitem', { name: 'Photos, videos and links' }).click();
  const gal = b.getByRole('dialog', { name: 'Media with alice' });
  await gal.locator('.mp-grid .mp-tile').nth(1).waitFor(T);
  await shot(b, '20-gallery.png');
  await gal.getByRole('tab', { name: /Videos/ }).click();
  if (await gal.locator('.mp-grid .mp-tile').count() !== 1) throw new Error('the Videos tab shows only the video');
  await gal.getByRole('tab', { name: /Photos/ }).click();
  if (await gal.locator('.mp-grid .mp-tile').count() !== 1) throw new Error('the Photos tab shows only the photo');
  await b.keyboard.press('Escape');
  if (REMOTE) return;
  // On the server: four files (two pictures, two thumbnails), all ciphertext, linked to the message.
  const out = execFileSync('python3', ['-c', `
import sqlite3, os
c=sqlite3.connect('${dataDir}/commu.db')
rows=c.execute("select id, size, message_id from attachments").fetchall()
assert len(rows)==4 and all(r[2] for r in rows), rows
for r in rows:
    b=open('${dataDir}/attachments/'+r[0],'rb').read()
    assert len(b)==r[1]
    assert b'RIFF' not in b[:64] and b'PNG' not in b[:64] and b'webm' not in b[:64].lower() and b'ftyp' not in b[:64] and b'WEBP' not in b[:64], 'plaintext file on disk'
print('ok', sum(r[1] for r in rows))`]).toString();
  if (!out.startsWith('ok')) throw new Error(out);
  console.log('      sent sizes: photo png ' + files.pngSize + ' B, video ' + files.webmSize + ' B -> stored (encrypted, all four files) ' + out.trim().split(' ')[1] + ' B');
});

await step('profile picture: chosen in Settings, seen live by a contact, encrypted on the server', async () => {
  const a = alice.page, b = bobby.page;
  const png = await a.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 900; c.height = 600;
    const g = c.getContext('2d'); g.fillStyle = '#c0392b'; g.fillRect(0, 0, 900, 600); g.fillStyle = '#fff'; g.beginPath(); g.arc(450, 300, 200, 0, 7); g.fill();
    const bl = await new Promise((r) => c.toBlob(r, 'image/png')); const u = new Uint8Array(await bl.arrayBuffer());
    let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s);
  });
  await a.getByRole('button', { name: 'Menu' }).first().click();
  await a.getByRole('menuitem', { name: 'Settings' }).click();
  const chooser = a.waitForEvent('filechooser');
  await a.getByRole('button', { name: 'Choose a picture' }).click();
  await (await chooser).setFiles({ name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await a.getByText('Your picture is saved.').waitFor(T);
  await a.locator('.pic-row .av.has-pic img').waitFor(T);
  await shot(a, '23-my-picture.png');
  // bobby sees it live, in his list and in the conversation header
  await b.locator('.conv', { hasText: 'alice' }).locator('.av.has-pic img').waitFor(T);
  await b.locator('.thread-head .av.has-pic img').waitFor(T);
  await shot(b, '24-bobby-sees-picture.png');
  // a member who does not chat with alice cannot fetch it
  const id = await a.evaluate(async () => (await (await fetch('/api/me')).json()).avatar.id);
  const erin = await person('erin');
  await signUpManual(erin);
  const st = await erin.page.evaluate(async (i) => (await fetch('/api/avatars/' + i)).status, id);
  if (st !== 404) throw new Error('a stranger must not get the picture: ' + st);
  await erin.ctx.close();
  await a.locator('.conv', { hasText: 'bobby' }).click();
  if (REMOTE) return;
  const out = execFileSync('python3', ['-c', `
import os
d='${dataDir}/avatars'
fs=[f for f in os.listdir(d) if not f.startswith('.')]
assert len(fs)==1, fs
b=open(os.path.join(d,fs[0]),'rb').read()
assert b'RIFF' not in b[:64] and b'WEBP' not in b[:64] and b'JFIF' not in b[:64] and b'PNG' not in b[:64], 'plaintext picture on disk'
print('ok', len(b))`]).toString();
  if (!out.startsWith('ok')) throw new Error(out);
});

await step('code: coloured, Copy button, never run; links are safe and open in a new tab', async () => {
  const a = alice.page, b = bobby.page;
  await a.getByRole('button', { name: 'Add a photo, video or code' }).click();
  await a.getByRole('menuitem', { name: 'Code' }).click();
  const dlg = a.getByRole('dialog', { name: 'Send code' });
  await dlg.getByLabel('Your code').fill('#include <stdio.h>\n\nint main(void) {\n  // say hi\n  printf("hi <script>alert(1)</script>\\n");\n  return 0;\n}');
  if (await dlg.getByLabel('Language').inputValue() !== 'c') throw new Error('C should be detected');
  await shot(a, '21-code-dialog.png');
  await dlg.getByRole('button', { name: 'Send code' }).click();
  const block = b.locator('.msg.in .code-block').last();
  await block.waitFor(T);
  await block.locator('.tok-pre', { hasText: '#include' }).waitFor(T);
  await block.locator('.tok-com', { hasText: 'say hi' }).waitFor(T);
  if (await b.locator('.msg.in .code-block script').count()) throw new Error('code must never become HTML');
  await block.getByRole('button', { name: 'Copy this code' }).click();
  await block.getByText('Copied').waitFor(T);
  await a.getByLabel('Write a message to bobby', { exact: true }).fill('Look at https://example.com/some/page?x=1, and javascript:alert(1) too');
  await a.getByLabel('Write a message to bobby', { exact: true }).press('Enter');
  const msg = b.locator('.msg.in', { hasText: 'Look at' }).last();
  await msg.waitFor(T);
  const links = await msg.locator('a.msg-link').evaluateAll((as) => as.map((x) => [x.getAttribute('href'), x.target, x.rel]));
  if (links.length !== 1 || links[0][0] !== 'https://example.com/some/page?x=1' || links[0][1] !== '_blank' || !/noopener/.test(links[0][2]) || !/noreferrer/.test(links[0][2])) {
    throw new Error('links: ' + JSON.stringify(links));
  }
  await shot(b, '22-code-and-link.png');
});

await step('either person can clear: gone for both, live', async () => {
  const a = alice.page, b = bobby.page;
  await b.getByRole('button', { name: 'More options for this conversation' }).click();
  await b.getByRole('menuitem', { name: 'Clear history' }).click();
  await b.getByRole('button', { name: 'Erase for both of us' }).click();
  await a.getByText(/bobby cleared this conversation/i).waitFor(T);
  if (await a.getByText('tacos at noon').count()) throw new Error('alice still sees old message');
  if (REMOTE) return;
  const out = execFileSync('python3', ['-c', `
import sqlite3
c=sqlite3.connect('${dataDir}/commu.db')
rows=c.execute("select kind from messages").fetchall()
assert [r[0] for r in rows]==['clear'], rows
assert c.execute("select count(*) from attachments").fetchone()[0]==0
import os
assert [f for f in os.listdir('${dataDir}/attachments') if not f.startswith('.')]==[], 'files must be deleted with the conversation'
print('ok')`]).toString();
  if (!out.startsWith('ok')) throw new Error(out);
  await a.screenshot({ path: SHOTS + '/e2e-06-cleared.png' });
});

await step('a weak password is refused when making an account, with plain words', async () => {
  const ctx = await browser.newContext({ viewport: { width: 400, height: 800 } });
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  await p.goto(URL);
  await p.getByRole('button', { name: 'I have an invite code' }).click();
  await p.getByLabel('Invite code', { exact: true }).fill('ABCD-EFGH');
  await p.getByLabel('Your name', { exact: true }).fill('weakling');
  await p.getByLabel('Password', { exact: true }).fill('password123');
  await p.locator('.meter-text strong', { hasText: /^Too weak\.$/ }).waitFor(T);
  await p.getByLabel('Repeat the password', { exact: true }).fill('password123');
  await p.getByRole('button', { name: 'Create my account' }).click();
  await p.locator('.msg-error', { hasText: 'Too weak' }).waitFor(T);
  await p.getByLabel('Password', { exact: true }).fill('grandma likes blue tea');
  await p.locator('.meter-text strong', { hasText: /^Strong\.$/ }).waitFor(T);
  if (await p.locator('.msg-error').isVisible()) throw new Error('the old error must clear while typing');
  await shot(p, '11-strength.png');
  await ctx.close();
});

await step('add a phone with the QR code: password once, scan, the phone has the account and the history', async () => {
  const a = alice.page;
  if (!JSQR) throw new Error('needs the jsqr package (set JSQR to jsqr/dist/jsQR.js) to read the code like a camera');
  await a.getByRole('button', { name: 'Menu' }).first().click();
  await a.getByRole('menuitem', { name: 'Settings' }).click();
  await a.getByRole('button', { name: 'Add a phone or tablet' }).click();
  const dlg = a.getByRole('dialog', { name: 'Add a phone or tablet' });
  await dlg.getByLabel('Your password', { exact: true }).fill('not my password at all');
  await dlg.getByRole('button', { name: 'Show the code' }).click();
  await dlg.locator('.msg-error', { hasText: 'Check the password' }).waitFor(T);
  await dlg.getByLabel('Your password', { exact: true }).fill(pass);
  await dlg.getByRole('button', { name: 'Show the code' }).click();
  await dlg.locator('svg.qr').waitFor(T);
  await shot(a, '12-qr.png');
  // Read the QR code the way a phone camera would: from its pixels.
  // Read the QR code the way a phone camera would: from its pixels (decoded here: the page's CSP blocks injected scripts).
  const d = await dlg.locator('svg.qr path').getAttribute('d');
  const n = Number((await dlg.locator('svg.qr').getAttribute('viewBox')).split(' ')[2]);
  const scale = 6, w = n * scale, px = new Uint8ClampedArray(w * w * 4).fill(255);
  for (const [, x, y] of d.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const i = ((y * scale + dy) * w + x * scale + dx) * 4;
      px[i] = px[i + 1] = px[i + 2] = 0;
    }
  }
  const jsQR = createRequire(JSQR)(JSQR);
  const decoded = (jsQR.default || jsQR)(px, w, w);
  const link = decoded && decoded.data;
  if (!link || !/#device=[A-Za-z0-9_-]{43}$/.test(link)) throw new Error('QR did not decode to a device link: ' + link);
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const ph = await ctx.newPage();
  ph.setDefaultTimeout(15000);
  ph.on('pageerror', (e) => problems.push('phone pageerror: ' + e.message));
  await ph.goto(link); // a fresh phone: no site password, no session, no typing
  await ph.locator('.conv', { hasText: 'bobby' }).waitFor(T);
  if (/#device=/.test(ph.url())) throw new Error('the secret must leave the address bar: ' + ph.url());
  await dlg.getByText(/is connected/).waitFor(T);
  await shot(a, '13-qr-connected.png');
  await shot(ph, '14-phone-linked.png');
  await dlg.getByRole('button', { name: 'Done' }).click();
  await ctx.close();
  // A second device scanning the same code gets a plain "did not work": it works once.
  const ctx2 = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const again = await ctx2.newPage();
  await again.goto(link);
  await again.getByText('This code did not work').waitFor(T);
  await shot(again, '15-qr-used.png');
  await ctx2.close();
});

await step('sign out, sign back in on a fresh browser with the password only', async () => {
  const fresh = await person('alice2');
  const p = fresh.page;
  await p.goto(URL);
  await signInAs(p, 'alice');
  await p.locator('.conv', { hasText: 'bobby' }).waitFor(T);
  await p.locator('.conv', { hasText: 'bobby' }).click();
  await p.getByText(/cleared this conversation/i).first().waitFor(T);
});

await step('phone layout (360px): list, thread, back', async () => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  await p.goto(URL);
  await signInAs(p, 'bobby');
  await p.locator('.conv', { hasText: 'alice' }).click();
  await p.getByRole('button', { name: 'Back to all conversations' }).click();
  await p.screenshot({ path: SHOTS + '/e2e-07-phone.png' });
  const tooSmall = await p.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.childNodes.length && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 13 && e.offsetParent).map((e) => e.tagName + ':' + e.textContent.trim().slice(0, 20)));
  if (tooSmall.length) throw new Error('text under 13px: ' + tooSmall.join(', '));
});

await step('phone (360px): a friend joins by link, lands in the chat with alice, alice has it on her phone', async () => {
  const a = alice.page;
  const link = await linkFrom(a);

  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const dora = { name: 'dora', page: await ctx.newPage() };
  dora.page.setDefaultTimeout(15000);
  dora.page.on('pageerror', (e) => problems.push('dora pageerror: ' + e.message));
  await signUpViaLink(dora, link, 'alice', '07-phone');
  const d = dora.page;
  await d.getByRole('heading', { name: 'alice' }).waitFor(T);
  await d.getByLabel('Write a message to alice', { exact: true }).fill('Hi alice, I made it!');
  await d.getByLabel('Write a message to alice', { exact: true }).press('Enter');
  await d.locator('.msg.out', { hasText: 'I made it' }).locator('.ticks').waitFor(T);
  await shot(d, '08-phone-dora-in-chat.png');
  await d.getByRole('button', { name: 'Back to all conversations' }).click();
  await d.locator('.conv', { hasText: 'alice' }).waitFor(T);
  await shot(d, '09-phone-dora-list.png');
  const over = await d.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  if (over > 0) throw new Error('phone welcome overflows sideways by ' + over);
  const tooSmall = await d.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 13 && e.offsetParent).map((e) => e.tagName + ':' + e.textContent.trim().slice(0, 20)));
  if (tooSmall.length) throw new Error('text under 13px: ' + tooSmall.join(', '));

  const ctx2 = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const ap = await ctx2.newPage();
  ap.setDefaultTimeout(15000);
  await ap.goto(URL);
  await signInAs(ap, 'alice');
  await ap.locator('.conv', { hasText: 'dora' }).click();
  await ap.locator('.msg.in', { hasText: 'I made it' }).waitFor(T);
  await shot(ap, '10-phone-alice-reads-dora.png');
  await d.locator('.conv', { hasText: 'alice' }).click();
  await d.locator('.msg.out', { hasText: 'I made it' }).locator('.ticks-read').waitFor(T);
});

await browser.close();
stop();
const relevant = problems.filter((p) => !/Failed to load resource.*(400|401|404|409)/.test(p)); // refusals the steps provoke on purpose
if (relevant.length) { console.log('\nBROWSER ERRORS:\n  ' + relevant.join('\n  ')); }
if (failed) console.log('\nSERVER LOG TAIL:\n' + serverLog.split('\n').slice(-15).join('\n'));
console.log(failed ? `\n${failed} step(s) failed` : '\nALL STEPS PASSED');
process.exit(failed || relevant.length ? 1 : 0);
