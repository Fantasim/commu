// Run: node --test web/public/js/crypto.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from './crypto.js';
import { WORDS } from './wordlist.js';

const FAST = 1000; // iterations used by tests; the constant itself is checked separately

test('protocol constants', () => {
  assert.equal(C.PBKDF2_ITER, 600000);
  assert.equal(WORDS.length, 128);
  assert.equal(new Set(WORDS).size, 128);
  assert.deepEqual(WORDS.slice(0, 4), ['ember', 'harbor', 'quartz', 'lantern']);
});

test('base64url round trip, no padding, url alphabet', () => {
  for (const n of [0, 1, 2, 3, 4, 31, 65, 60000]) {
    const bytes = C.randomBytes(n);
    const s = C.b64u(bytes);
    assert.match(s, /^[A-Za-z0-9_-]*$/);
    assert.deepEqual(C.unb64u(s), bytes);
  }
  assert.throws(() => C.unb64u('ab+/'));
});

test('PBKDF2 + HKDF: deterministic, separated, salt and passphrase sensitive', async () => {
  const salt = C.randomBytes(16);
  const a = await C.deriveFromPassphrase('correct horse battery', salt, FAST);
  const b = await C.deriveFromPassphrase('correct horse battery', salt, FAST);
  assert.equal(a.auth.length, 32);
  assert.deepEqual(a.auth, b.auth);
  const c = await C.deriveFromPassphrase('correct horse batterY', salt, FAST);
  assert.notDeepEqual(a.auth, c.auth);
  const d = await C.deriveFromPassphrase('correct horse battery', C.randomBytes(16), FAST);
  assert.notDeepEqual(a.auth, d.auth);
  // NFKC: composed and decomposed forms are the same passphrase
  const e1 = await C.deriveFromPassphrase('café au lait!!', salt, FAST);
  const e2 = await C.deriveFromPassphrase('café au lait!!', salt, FAST);
  assert.deepEqual(e1.auth, e2.auth);
  // the kek is a non-extractable wrap key
  assert.equal(a.kek.extractable, false);
  assert.deepEqual(a.kek.usages.sort(), ['unwrapKey', 'wrapKey']);
});

test('wrap/unwrap identity round trip, AAD binds the username, key stays non-extractable', async () => {
  const salt = C.randomBytes(16);
  const { kek } = await C.deriveFromPassphrase('a long enough passphrase', salt, FAST);
  const { privateKey, pub } = await C.generateIdentity();
  assert.equal(pub.length, 65);
  assert.equal(pub[0], 4);
  const wrapped = await C.wrapIdentity(privateKey, kek, 'alice');
  const raw = C.unb64u(wrapped);
  assert.ok(raw.length > 12 + 16 + 100, 'iv || ciphertext+tag');
  const back = await C.unwrapIdentity(wrapped, kek, 'alice', true);
  assert.deepEqual(await C.rawPubFromPrivate(back), pub);
  const locked = await C.unwrapIdentity(wrapped, kek, 'alice', false);
  assert.equal(locked.extractable, false);
  await assert.rejects(C.unwrapIdentity(wrapped, kek, 'mallory', false));
  const other = await C.deriveFromPassphrase('another passphrase!!', salt, FAST);
  await assert.rejects(C.unwrapIdentity(wrapped, other.kek, 'alice', false));
});

test('device link: both devices derive the same id, proof and wrap key from the QR secret', async () => {
  const secret = C.randomBytes(C.DEVICE_SECRET_BYTES);
  const url = C.deviceLinkUrl('https://chat.example', secret);
  assert.match(url, /^https:\/\/chat\.example\/#device=[A-Za-z0-9_-]{43}$/);
  const a = await C.deriveDeviceLink(secret);
  const b = await C.deriveDeviceLink(C.unb64u(url.split('#device=')[1]));
  assert.equal(C.unb64u(a.id).length, 16);
  assert.equal(a.id, b.id);
  assert.deepEqual(a.auth, b.auth);
  assert.notDeepEqual(C.unb64u(a.id), a.auth.subarray(0, 16));
  const { privateKey, pub } = await C.generateIdentity();
  const wrapped = await C.wrapIdentity(privateKey, a.kek, 'dora');
  const back = await C.unwrapIdentity(wrapped, b.kek, 'dora', true);
  assert.deepEqual(await C.rawPubFromPrivate(back), pub);
  const other = await C.deriveDeviceLink(C.randomBytes(32));
  await assert.rejects(C.unwrapIdentity(wrapped, other.kek, 'dora', false));
});

test('createAccountMaterial produces a consistent registration body', async () => {
  const m = await C.createAccountMaterial('carol', 'my very good passphrase', FAST);
  const b = m.body;
  assert.deepEqual(Object.keys(b).sort(), ['auth', 'kdf', 'pub', 'wrap_pass']);
  assert.equal(b.kdf.iter, FAST);
  assert.equal(C.unb64u(b.kdf.salt).length, 16);
  assert.equal(C.unb64u(b.auth).length, 32);
  assert.equal(C.unb64u(b.pub).length, 65);
  // sign-in on another device: same passphrase + server salt -> same auth and a key that unwraps
  const { kek, auth } = await C.deriveFromPassphrase('my very good passphrase', C.unb64u(b.kdf.salt), b.kdf.iter);
  assert.equal(C.b64u(auth), b.auth);
  const priv = await C.unwrapIdentity(b.wrap_pass, kek, 'carol', true);
  assert.equal(C.b64u(await C.rawPubFromPrivate(priv)), b.pub);
});

test('attachments: per-file key, round trip, tamper and wrong key fail', async () => {
  const data = new Uint8Array(100000).map((_, i) => (i * 31) & 255);
  const a = await C.encryptFile(data);
  const b = await C.encryptFile(data);
  assert.notEqual(a.key, b.key, 'one key per file');
  assert.equal(a.blob.length, 12 + data.length + 16);
  assert.deepEqual(await C.decryptFile(a.blob, a.key), data);
  const bad = a.blob.slice(); bad[500] ^= 1;
  await assert.rejects(C.decryptFile(bad, a.key));
  await assert.rejects(C.decryptFile(a.blob, b.key));
});

test('profile picture keys: the peer and my own devices open them, nobody else', async () => {
  const { a, b, pubA, pubB } = await twoParties();
  const pic = await C.encryptFile(new Uint8Array([1, 2, 3, 4, 5]));
  const convA = await C.deriveConvKey(a.privateKey, pubB, 'conv1');
  const convB = await C.deriveConvKey(b.privateKey, pubA, 'conv1');
  const wrap = await C.wrapAvatarKey(convA, pic.key, 'conv1', 'alice');
  assert.equal(await C.unwrapAvatarKey(convB, wrap, 'conv1', 'alice'), pic.key);
  await assert.rejects(C.unwrapAvatarKey(convB, wrap, 'conv2', 'alice'), 'bound to the conversation');
  await assert.rejects(C.unwrapAvatarKey(convB, wrap, 'conv1', 'mallory'), 'bound to the owner');
  const self = await C.wrapAvatarKey(await C.selfKey(a.privateKey, pubA), pic.key, 'self', 'alice');
  assert.equal(await C.unwrapAvatarKey(await C.selfKey(a.privateKey, pubA), self, 'self', 'alice'), pic.key);
  await assert.rejects(C.unwrapAvatarKey(await C.selfKey(b.privateKey, pubB), self, 'self', 'alice'));
});

async function twoParties() {
  const a = await C.generateIdentity();
  const b = await C.generateIdentity();
  return { a, b, pubA: C.b64u(a.pub), pubB: C.b64u(b.pub) };
}

test('conversation key: both parties derive the same key, others cannot', async () => {
  const { a, b, pubA, pubB } = await twoParties();
  const kA = await C.deriveConvKey(a.privateKey, pubB, 'conv-1');
  const kB = await C.deriveConvKey(b.privateKey, pubA, 'conv-1');
  const env = await C.encryptMessage(kA, 'conv-1', 'alice', { t: 'text', body: 'hello' });
  assert.deepEqual(await C.decryptMessage(kB, 'conv-1', 'alice', env), { t: 'text', body: 'hello' });
  // different conversation id gives a different key
  const kOther = await C.deriveConvKey(b.privateKey, pubA, 'conv-2');
  await assert.rejects(C.decryptMessage(kOther, 'conv-1', 'alice', env));
  // a third party cannot derive it
  const eve = await C.generateIdentity();
  const kEve = await C.deriveConvKey(eve.privateKey, pubA, 'conv-1');
  await assert.rejects(C.decryptMessage(kEve, 'conv-1', 'alice', env));
});

test('message envelope: AAD binds conversation and sender, padding is a multiple of 32, unicode survives', async () => {
  const { a, b, pubA, pubB } = await twoParties();
  const kA = await C.deriveConvKey(a.privateKey, pubB, 'c');
  const kB = await C.deriveConvKey(b.privateKey, pubA, 'c');
  const body = 'Bonjour à tous — 你好';
  const env = await C.encryptMessage(kA, 'c', 'alice', { t: 'text', body });
  assert.deepEqual(Object.keys(env).sort(), ['ct', 'iv']);
  assert.equal(C.unb64u(env.iv).length, 12);
  const ctLen = C.unb64u(env.ct).length;
  assert.equal((ctLen - 16) % 32, 0, 'plaintext was padded to 32');
  assert.equal((await C.decryptMessage(kB, 'c', 'alice', env)).body, body);
  await assert.rejects(C.decryptMessage(kB, 'c', 'bob', env), 'wrong sender in AAD');
  await assert.rejects(C.decryptMessage(kB, 'other', 'alice', env), 'wrong conversation in AAD');
  const tampered = { iv: env.iv, ct: C.b64u(Object.assign(C.unb64u(env.ct), { 0: C.unb64u(env.ct)[0] ^ 1 })) };
  await assert.rejects(C.decryptMessage(kB, 'c', 'alice', tampered));
  // a fresh IV every time
  const env2 = await C.encryptMessage(kA, 'c', 'alice', { t: 'text', body });
  assert.notEqual(env.iv, env2.iv);
  assert.notEqual(env.ct, env2.ct);
});

test('pad32 / unpad', () => {
  assert.equal(C.pad32(new Uint8Array(1)).length, 32);
  assert.equal(C.pad32(new Uint8Array(32)).length, 32);
  assert.equal(C.pad32(new Uint8Array(33)).length, 64);
  const x = new TextEncoder().encode('{"a":1}');
  assert.deepEqual(C.unpad(C.pad32(x)), x);
});

test('call signalling envelope binds conv, sender and call id', async () => {
  const { a, b, pubA, pubB } = await twoParties();
  const kA = await C.deriveConvKey(a.privateKey, pubB, 'c');
  const kB = await C.deriveConvKey(b.privateKey, pubA, 'c');
  const env = await C.encryptEnv(kA, 'c', 'alice', 'call-1', { type: 'offer', sdp: 'v=0' });
  assert.deepEqual(await C.decryptEnv(kB, 'c', 'alice', 'call-1', env), { type: 'offer', sdp: 'v=0' });
  await assert.rejects(C.decryptEnv(kB, 'c', 'alice', 'call-2', env));
  await assert.rejects(C.decryptEnv(kB, 'c', 'bob', 'call-1', env));
});

test('safety number: symmetric, 12 groups of 5 digits, changes with keys', async () => {
  const { pubA, pubB } = await twoParties();
  const n1 = await C.safetyNumber(pubA, pubB);
  const n2 = await C.safetyNumber(pubB, pubA);
  assert.deepEqual(n1, n2);
  assert.equal(n1.length, 12);
  for (const g of n1) assert.match(g, /^\d{5}$/);
  const { pubB: pubC } = await twoParties();
  assert.notDeepEqual(await C.safetyNumber(pubA, pubC), n1);
  // deterministic for fixed inputs
  const fixedA = C.b64u(new Uint8Array(65).fill(1));
  const fixedB = C.b64u(new Uint8Array(65).fill(2));
  assert.deepEqual(await C.safetyNumber(fixedA, fixedB), await C.safetyNumber(fixedB, fixedA));
});

const SDP = (fp) => [
  'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=fingerprint:sha-256 ' + fp, 'a=setup:actpass',
  'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=fingerprint:sha-256 ' + fp, ''
].join('\r\n');

test('call code: deterministic, order independent, four words from the list', async () => {
  const fpA = 'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89';
  const fpB = '11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF';
  const a = C.extractFingerprints(SDP(fpA));
  const b = C.extractFingerprints(SDP(fpB));
  assert.deepEqual(a, [fpA.replace(/:/g, '').toLowerCase()], 'duplicates across m-lines are collapsed');
  const c1 = await C.callCode([...a, ...b]);
  const c2 = await C.callCode([...b, ...a]);
  assert.deepEqual(c1, c2);
  assert.equal(c1.length, 4);
  for (const w of c1) assert.ok(WORDS.includes(w));
  assert.deepEqual(await C.callCode([...a, ...b]), c1);
  const other = await C.callCode([...a, ...C.extractFingerprints(SDP(fpA.replace('AB', 'AC')))]);
  assert.notDeepEqual(other, c1);
  // colon / case differences do not matter
  assert.deepEqual(await C.callCode([fpA, fpB]), await C.callCode([a[0], b[0].toUpperCase()]));
});

test('real iteration count is accepted by the derivation (slow, once)', async () => {
  const t = Date.now();
  const r = await C.deriveFromPassphrase('timing check passphrase', C.randomBytes(16), C.PBKDF2_ITER);
  assert.equal(r.auth.length, 32);
  assert.ok(Date.now() - t < 20000);
});
