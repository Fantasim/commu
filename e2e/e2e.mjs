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
const CHROME = process.env.CHROME || process.env.HOME + '/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome';
const SHOTS = process.env.SHOTS || join(tmpdir(), 'commu-shots');
mkdirSync(SHOTS, { recursive: true });
const REMOTE = process.env.E2E_URL; // run against a deployed site instead of a local server
const GATE = process.env.E2E_GATE || 'door-pass';
const PORT = 8091, URL = REMOTE || `http://127.0.0.1:${PORT}/`;
const dataDir = mkdtempSync(join(tmpdir(), 'commu-e2e-'));
const env = {
  ...process.env, COMMU_ADDR: `127.0.0.1:${PORT}`, COMMU_PUBLIC_HOST: `127.0.0.1:${PORT}`, COMMU_DEV_MODE: 'true',
  COMMU_DATA_DIR: dataDir, COMMU_GATE_PASSWORD: 'door-pass', COMMU_SECRET: 'x'.repeat(40),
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
  args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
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

async function door(page) {
  await page.getByLabel('Access password', { exact: true }).fill(GATE);
  await page.getByRole('button', { name: 'Continue' }).click();
}
async function signInAs(page, name) {
  await door(page);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Passphrase', { exact: true }).fill(pass);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}
async function fillCreate(page, name) {
  await page.getByLabel('Your name', { exact: true }).fill(name);
  await page.getByLabel('Passphrase', { exact: true }).fill(pass);
  await page.getByLabel('Repeat the passphrase', { exact: true }).fill(pass);
}
async function finishRecovery(p, shotName) {
  const { page } = p;
  await page.getByRole('dialog', { name: 'Your recovery key' }).waitFor(T);
  p.recovery = (await page.locator('.recovery').textContent()).trim();
  if (shotName) await shot(page, shotName);
  await page.getByLabel('I have saved my recovery key somewhere safe.', { exact: true }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
}
/** Operator-made code typed by hand: door, then "I have an invite code". */
async function signUpManual(p) {
  const { page } = p;
  await page.goto(URL);
  await door(page);
  await page.getByRole('button', { name: 'I have an invite code' }).click();
  await page.getByLabel('Invite code', { exact: true }).fill(invite());
  await fillCreate(page, p.name);
  await page.getByRole('button', { name: 'Create my account' }).click();
  await finishRecovery(p);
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
  await finishRecovery(p, shots ? shots + '-recovery.png' : '');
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
  await a.locator('.start').getByRole('heading', { name: 'Invite a friend' }).waitFor(T);
  await a.locator('.start').getByRole('heading', { name: 'Chat with someone already here' }).waitFor(T);
  await shot(a, '01-empty-dashboard.png');
});

let linkBobby = '';
await step('alice presses Invite a friend: the LINK appears at once, with Copy link', async () => {
  const a = alice.page;
  await a.locator('.start').getByRole('button', { name: 'Invite a friend' }).click();
  linkBobby = await readInviteLink(a, a.locator('.start'));
  if (!/\/#join=[^\s]+$/.test(linkBobby) || !linkBobby.startsWith(new globalThis.URL(a.url()).origin)) throw new Error('link format: ' + linkBobby);
  await a.locator('.start').getByRole('button', { name: /Copy link/ }).waitFor(T);
  await a.getByText('Works once, for 48 hours. Send it only to your friend.').first().waitFor(T);
  await a.locator('.start').getByRole('button', { name: /Copy link/ }).click();
  await a.locator('.copy-status').first().waitFor(T);
  await shot(a, '02-invite-link-created.png');
});

await step('bobby opens the invite LINK: no password, lands on account creation, signs up, sees "You\'re in"', async () => {
  await signUpViaLink(bobby, linkBobby, 'alice', '03');
  const b = bobby.page;
  await b.getByRole('heading', { name: 'You\'re in.' }).waitFor(T);
  await b.locator('.pane').getByText('We asked alice to connect. You can chat as soon as they accept.').waitFor(T);
  await b.locator('.requests').getByText('Waiting for').waitFor(T);
  await shot(b, '04-bobby-welcome.png');
});

await step('alice sees bobby\'s request live at the top of the sidebar and accepts it there', async () => {
  const a = alice.page, b = bobby.page;
  const req = a.locator('.requests .req', { hasText: 'bobby wants to chat' });
  await req.waitFor(T);
  await shot(a, '05-alice-sees-request.png');
  await req.getByRole('button', { name: 'Accept bobby' }).click();
  await a.locator('.conv', { hasText: 'bobby' }).waitFor(T);
  await b.locator('.conv', { hasText: 'alice' }).waitFor(T);
  if (await a.locator('.requests .req').count()) throw new Error('the request should be gone after accepting');
});

await step('carol signs up with a typed code; alice asks her by exact name; carol accepts from the sidebar', async () => {
  const a = alice.page, c = carol.page;
  await signUpManual(carol);
  await a.locator('.new-btn').click();
  await a.getByRole('button', { name: 'Someone already here', exact: true }).click();
  await a.getByLabel('Their exact username', { exact: true }).fill('carol');
  await a.getByRole('button', { name: 'Send request' }).click();
  await a.getByText(/Request sent to carol/).waitFor(T);
  await a.keyboard.press('Escape');
  await a.locator('.requests .req.wait', { hasText: 'Waiting for carol' }).waitFor(T);
  await c.locator('.requests .req', { hasText: 'alice wants to chat' }).getByRole('button', { name: 'Accept alice' }).click();
  await c.locator('.conv', { hasText: 'alice' }).waitFor(T);
  await a.locator('.conv', { hasText: 'carol' }).waitFor(T);
});

await step('contact link (#add=): signed-in carol opens bobby\'s link and is told the result', async () => {
  const b = bobby.page, c = carol.page;
  await b.locator('.new-btn').click();
  await b.getByRole('button', { name: 'Someone already here', exact: true }).click();
  await b.locator('details.more summary').click();
  await b.getByRole('button', { name: 'Create a contact link' }).click();
  const link = await b.getByLabel('Your contact link', { exact: true }).inputValue();
  if (!/#add=/.test(link)) throw new Error('contact link format ' + link);
  await b.keyboard.press('Escape');
  await c.goto(link);
  await c.getByRole('dialog', { name: 'Request sent to bobby' }).waitFor(T);
  if (/#add=/.test(c.url())) throw new Error('the token must be removed from the address bar');
  await c.getByRole('button', { name: 'OK' }).click();
  await b.locator('.requests .req', { hasText: 'carol wants to chat' }).getByRole('button', { name: 'Decline carol' }).click();
  await b.locator('.requests .req', { hasText: 'carol' }).waitFor({ state: 'detached', timeout: 15000 });
});

await step('contact link survives the door and sign-in when you are not signed in yet', async () => {
  const a = alice.page;
  await a.locator('.new-btn').click();
  await a.getByRole('button', { name: 'Someone already here', exact: true }).click();
  await a.locator('details.more summary').click();
  await a.getByRole('button', { name: 'Create a contact link' }).click();
  const link = await a.getByLabel('Your contact link', { exact: true }).inputValue();
  await a.keyboard.press('Escape');
  const fresh = await person('bobby2');
  const p = fresh.page;
  await p.goto(link);
  await p.getByRole('heading', { name: 'Enter the access password' }).waitFor(T);
  await signInAs(p, 'bobby');
  // bobby and alice are already connected, so the honest answer is a plain "already connected" box
  await p.getByRole('dialog', { name: 'That link did not work' }).getByText(/already connected/i).waitFor(T);
  await p.getByRole('button', { name: 'OK' }).click();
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
  await a.screenshot({ path: SHOTS + '/e2e-02-chat.png' });
});

await step('the database holds only ciphertext, no plaintext anywhere', async () => {
  if (REMOTE) return;
  const out = execFileSync('python3', ['-c', `
import sqlite3,sys
c=sqlite3.connect('${dataDir}/commu.db')
rows=c.execute("select iv,ct from messages where kind='msg'").fetchall()
blob=' '.join(a+b for a,b in rows)+' '.join(str(x) for x in c.execute('select * from users').fetchall())
assert len(rows)==2, rows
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
print('ok')`]).toString();
  if (!out.startsWith('ok')) throw new Error(out);
  await a.screenshot({ path: SHOTS + '/e2e-06-cleared.png' });
});

await step('sign out, sign back in on a fresh browser with the passphrase only', async () => {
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

await step('phone (360px): a friend joins by link, sees the get-started card, alice sees the request on her phone', async () => {
  const a = alice.page;
  await a.locator('.new-btn').click();
  const dlg = a.getByRole('dialog', { name: 'Add someone' });
  // alice already has an open link from before (the first one was used); make a fresh one if the panel offers it
  const btn = dlg.getByRole('button', { name: /Create an invite link|Make another invite link/ });
  await btn.click();
  await dlg.locator('.invite-link').first().waitFor(T);
  const link = await readInviteLink(a, dlg);
  await a.keyboard.press('Escape');

  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const dora = { name: 'dora', page: await ctx.newPage() };
  dora.page.setDefaultTimeout(15000);
  dora.page.on('pageerror', (e) => problems.push('dora pageerror: ' + e.message));
  await signUpViaLink(dora, link, 'alice', '07-phone');
  const d = dora.page;
  await d.getByText('Waiting for').first().waitFor(T);
  await d.getByRole('heading', { name: 'You\'re in.' }).waitFor(T);
  await shot(d, '08-phone-welcome.png');
  await d.locator('.side-start').getByRole('button', { name: 'Invite a friend' }).click();
  await d.locator('.side-start .invite-link').first().waitFor(T);
  await d.locator('.side-start .invite-link').first().scrollIntoViewIfNeeded();
  await shot(d, '09-phone-invite-link.png');
  const over = await d.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  if (over > 0) throw new Error('phone welcome overflows sideways by ' + over);
  const tooSmall = await d.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 13 && e.offsetParent).map((e) => e.tagName + ':' + e.textContent.trim().slice(0, 20)));
  if (tooSmall.length) throw new Error('text under 13px: ' + tooSmall.join(', '));

  const ctx2 = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const ap = await ctx2.newPage();
  ap.setDefaultTimeout(15000);
  await ap.goto(URL);
  await signInAs(ap, 'alice');
  const req = ap.locator('.requests .req', { hasText: 'dora wants to chat' });
  await req.waitFor(T);
  await shot(ap, '10-phone-incoming-request.png');
  await req.getByRole('button', { name: 'Accept dora' }).click();
  await ap.getByRole('heading', { name: 'dora' }).waitFor(T);
});

await browser.close();
stop();
const relevant = problems.filter((p) => !/Failed to load resource.*(401|404|409)/.test(p));
if (relevant.length) { console.log('\nBROWSER ERRORS:\n  ' + relevant.join('\n  ')); }
if (failed) console.log('\nSERVER LOG TAIL:\n' + serverLog.split('\n').slice(-15).join('\n'));
console.log(failed ? `\n${failed} step(s) failed` : '\nALL STEPS PASSED');
process.exit(failed || relevant.length ? 1 : 0);
