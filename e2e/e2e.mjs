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
const alice = await person('alice'), bobby = await person('bobby');
const pass = 'correct horse battery';

async function signUp(p) {
  const { page } = p;
  await page.goto(URL);
  await page.getByLabel('Access password', { exact: true }).fill(GATE);
  await page.getByRole('button', { name: 'Enter' }).click();
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByLabel('Invite code', { exact: true }).fill(invite());
  await page.getByLabel('Choose a name', { exact: true }).fill(p.name);
  await page.getByLabel('Choose a passphrase', { exact: true }).fill(pass);
  await page.getByLabel('Type the passphrase again', { exact: true }).fill(pass);
  await page.getByRole('button', { name: /Create my keys/ }).click();
  await page.getByRole('dialog', { name: 'Your recovery key' }).waitFor(T);
  p.recovery = (await page.locator('.recovery').textContent()).trim();
  await page.getByLabel('I have saved my recovery key somewhere safe.', { exact: true }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
}

await step('both friends create accounts with one-time invites', async () => {
  await signUp(alice); await signUp(bobby);
  await alice.page.screenshot({ path: SHOTS + '/e2e-01-empty.png' });
});

await step('alice asks bobby by exact name; bobby sees it live and accepts', async () => {
  const a = alice.page, b = bobby.page;
  await a.locator('.new-btn').click();
  await a.getByLabel('Exact username', { exact: true }).fill('bobby');
  await a.getByRole('button', { name: 'Send request' }).click();
  await a.getByText(/request.*sent|waiting/i).first().waitFor(T);
  await a.keyboard.press('Escape');
  await b.locator('.new-btn').click();
  await b.getByText('alice would like to chat', { exact: true }).waitFor(T);
  await b.getByRole('button', { name: 'Accept' }).click();
  await b.keyboard.press('Escape');
  await b.locator('.conv', { hasText: 'alice' }).waitFor(T);
  await a.locator('.conv', { hasText: 'bobby' }).waitFor(T);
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
  await p.getByLabel('Access password', { exact: true }).fill(GATE);
  await p.getByRole('button', { name: 'Enter' }).click();
  await p.getByLabel('Name', { exact: true }).fill('alice');
  await p.getByLabel('Passphrase', { exact: true }).fill(pass);
  await p.getByRole('button', { name: 'Unlock my chats' }).click();
  await p.locator('.conv', { hasText: 'bobby' }).waitFor(T);
  await p.locator('.conv', { hasText: 'bobby' }).click();
  await p.getByText(/cleared this conversation/i).first().waitFor(T);
});

await step('phone layout (360px): list, thread, back', async () => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 740 } });
  const p = await ctx.newPage();
  p.setDefaultTimeout(15000);
  await p.goto(URL);
  await p.getByLabel('Access password', { exact: true }).fill(GATE);
  await p.getByRole('button', { name: 'Enter' }).click();
  await p.getByLabel('Name', { exact: true }).fill('bobby');
  await p.getByLabel('Passphrase', { exact: true }).fill(pass);
  await p.getByRole('button', { name: 'Unlock my chats' }).click();
  await p.locator('.conv', { hasText: 'alice' }).click();
  await p.getByRole('button', { name: 'Back to all conversations' }).click();
  await p.screenshot({ path: SHOTS + '/e2e-07-phone.png' });
  const tooSmall = await p.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.childNodes.length && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(e).fontSize) < 13 && e.offsetParent).map((e) => e.tagName + ':' + e.textContent.trim().slice(0, 20)));
  if (tooSmall.length) throw new Error('text under 13px: ' + tooSmall.join(', '));
});

await browser.close();
stop();
const relevant = problems.filter((p) => !/Failed to load resource.*(401|404|409)/.test(p));
if (relevant.length) { console.log('\nBROWSER ERRORS:\n  ' + relevant.join('\n  ')); }
if (failed) console.log('\nSERVER LOG TAIL:\n' + serverLog.split('\n').slice(-15).join('\n'));
console.log(failed ? `\n${failed} step(s) failed` : '\nALL STEPS PASSED');
process.exit(failed || relevant.length ? 1 : 0);
