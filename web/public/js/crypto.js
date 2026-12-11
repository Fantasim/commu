// All browser-side cryptography for Commu. WebCrypto only. Contract: docs/PROTOCOL.md.
// This module has no DOM dependency so it runs unchanged under `node --test`.
import { WORDS } from './wordlist.js';

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

export const PBKDF2_ITER = 600000;
export const MIN_PASSPHRASE = 10;
export const USERNAME_RE = /^[a-z0-9_-]{3,24}$/;

const EMPTY = new Uint8Array(0);
const AAD_IDKEY = 'commu/v1/idkey/';

/* ---------- bytes and base64url ---------- */

export function randomBytes(n) {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

export function concat(...parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export function b64u(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  }
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  if (typeof str !== 'string' || /[^A-Za-z0-9_-]/.test(str)) throw new Error('bad_base64');
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function compareBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/* ---------- hashing and HKDF ---------- */

export async function sha256(bytes) {
  return new Uint8Array(await subtle.digest('SHA-256', bytes));
}

function hkdfKey(ikm) {
  return subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits', 'deriveKey']);
}

async function hkdfBits(ikmKey, info, salt = EMPTY, bits = 256) {
  const out = await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, ikmKey, bits);
  return new Uint8Array(out);
}

function hkdfWrapKey(ikmKey, info) {
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: EMPTY, info: enc.encode(info) },
    ikmKey, { name: 'AES-GCM', length: 256 }, false, ['wrapKey', 'unwrapKey']
  );
}

/* ---------- passphrase (shown as "password" in the UI) ---------- */

export function normalizePassphrase(p) {
  return String(p).normalize('NFKC');
}

/** Returns { kek: CryptoKey (wrap/unwrap), auth: Uint8Array(32) }. */
export async function deriveFromPassphrase(passphrase, salt, iter = PBKDF2_ITER) {
  const pw = await subtle.importKey('raw', enc.encode(normalizePassphrase(passphrase)), 'PBKDF2', false, ['deriveBits']);
  const base = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, pw, 256));
  const k = await hkdfKey(base);
  const kek = await hkdfWrapKey(k, 'commu/v1/kek');
  const auth = await hkdfBits(k, 'commu/v1/auth');
  base.fill(0);
  return { kek, auth };
}

/* ---------- adding a device with a QR code (PROTOCOL.md 3.1) ---------- */

export const DEVICE_SECRET_BYTES = 32;

/** From the QR secret: { id (b64u, 16 bytes), auth (32 bytes), kek (AES-GCM wrap key) }. */
export async function deriveDeviceLink(secret) {
  const k = await hkdfKey(secret);
  return {
    id: b64u(await hkdfBits(k, 'commu/v1/dl-id', EMPTY, 128)),
    auth: await hkdfBits(k, 'commu/v1/dl-auth'),
    kek: await hkdfWrapKey(k, 'commu/v1/dl-kek')
  };
}

/** The address the QR code holds. The part after # never reaches the server. */
export function deviceLinkUrl(origin, secret) {
  return origin + '/#device=' + b64u(secret);
}

/* ---------- identity key ---------- */

export async function generateIdentity() {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, pub };
}

/** iv || AES-GCM(kek, pkcs8, aad) as b64u. The private key must be extractable. */
export async function wrapIdentity(privateKey, kek, username) {
  const iv = randomBytes(12);
  const ct = await subtle.wrapKey('pkcs8', privateKey, kek, { name: 'AES-GCM', iv, additionalData: enc.encode(AAD_IDKEY + username) });
  return b64u(concat(iv, new Uint8Array(ct)));
}

/** Returns an ECDH private CryptoKey. extractable=false for storage, true only while re-wrapping. */
export async function unwrapIdentity(wrapped, kek, username, extractable = false) {
  const raw = unb64u(wrapped);
  if (raw.length < 12 + 16) throw new Error('bad_wrap');
  const iv = raw.subarray(0, 12);
  const ct = raw.subarray(12);
  return subtle.unwrapKey('pkcs8', ct, kek, { name: 'AES-GCM', iv, additionalData: enc.encode(AAD_IDKEY + username) },
    { name: 'ECDH', namedCurve: 'P-256' }, extractable, ['deriveBits']);
}

/** Public point (raw, 65 bytes) of an extractable private key. */
export async function rawPubFromPrivate(privateKey) {
  const jwk = await subtle.exportKey('jwk', privateKey);
  return concat(new Uint8Array([4]), unb64u(jwk.x), unb64u(jwk.y));
}

/** Everything the server needs to create an account (PROTOCOL.md 3 and 6.1). */
export async function createAccountMaterial(username, passphrase, iter = PBKDF2_ITER) {
  const salt = randomBytes(16);
  const { kek, auth } = await deriveFromPassphrase(passphrase, salt, iter);
  const { privateKey, pub } = await generateIdentity();
  const wrap_pass = await wrapIdentity(privateKey, kek, username);
  return { body: { kdf: { salt: b64u(salt), iter }, auth: b64u(auth), pub: b64u(pub), wrap_pass }, kek };
}

/* ---------- conversation key and messages ---------- */

export async function deriveConvKey(privateKey, peerPubB64, convId) {
  const peer = await subtle.importKey('raw', unb64u(peerPubB64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256));
  const k = await hkdfKey(shared);
  shared.fill(0);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(convId), info: enc.encode('commu/v1/conv') },
    k, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}

export function pad32(bytes) {
  const n = Math.ceil(bytes.length / 32) * 32;
  const out = new Uint8Array(n);
  out.set(bytes);
  return out;
}

export function unpad(bytes) {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return bytes.subarray(0, end);
}

async function seal(key, plain, aad) {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad), tagLength: 128 }, key, plain);
  return { iv: b64u(iv), ct: b64u(new Uint8Array(ct)) };
}

async function open(key, env, aad) {
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: unb64u(env.iv), additionalData: enc.encode(aad), tagLength: 128 }, key, unb64u(env.ct));
  return new Uint8Array(plain);
}

export const msgAad = (convId, sender) => 'commu/v1/msg|' + convId + '|' + sender;
export const callAad = (convId, sender, callId) => 'commu/v1/call|' + convId + '|' + sender + '|' + callId;

export function encryptMessage(convKey, convId, sender, obj) {
  return seal(convKey, pad32(enc.encode(JSON.stringify(obj))), msgAad(convId, sender));
}

export async function decryptMessage(convKey, convId, sender, env) {
  const plain = await open(convKey, env, msgAad(convId, sender));
  return JSON.parse(dec.decode(unpad(plain)));
}

/* reactions (PROTOCOL.md 4): the emoji, bound to the message and to who reacted */
const reactAad = (convId, msgId, user) => 'commu/v1/react|' + convId + '|' + msgId + '|' + user;

export function encryptReaction(convKey, convId, msgId, user, emoji) {
  return seal(convKey, pad32(enc.encode(JSON.stringify({ e: emoji }))), reactAad(convId, msgId, user));
}

export async function decryptReaction(convKey, convId, msgId, user, env) {
  const obj = JSON.parse(dec.decode(unpad(await open(convKey, env, reactAad(convId, msgId, user)))));
  return obj && typeof obj.e === 'string' && obj.e.length <= 16 ? obj.e : '';
}

/* unsent text (PROTOCOL.md 4): kept on this device only, sealed with the self key */
const draftAad = (convId) => 'commu/v1/draft|' + convId;

export function sealDraft(key, convId, obj) {
  return seal(key, pad32(enc.encode(JSON.stringify(obj))), draftAad(convId));
}

export async function openDraft(key, convId, env) {
  return JSON.parse(dec.decode(unpad(await open(key, env, draftAad(convId)))));
}

export function encryptEnv(convKey, convId, sender, callId, obj) {
  return seal(convKey, enc.encode(JSON.stringify(obj)), callAad(convId, sender, callId));
}

export async function decryptEnv(convKey, convId, sender, callId, env) {
  return JSON.parse(dec.decode(await open(convKey, env, callAad(convId, sender, callId))));
}

/* ---------- attachments (PROTOCOL.md 4.1): one random key per file ---------- */

const ATT_AAD = enc.encode('commu/v1/att');

/** bytes (Uint8Array or ArrayBuffer) -> { key: b64u(32 bytes), blob: Uint8Array(iv || ciphertext) } */
export async function encryptFile(bytes) {
  const raw = randomBytes(32);
  const key = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: ATT_AAD }, key, bytes));
  return { key: b64u(raw), blob: concat(iv, ct) };
}

/** The reverse; throws if the key is wrong or a single byte changed. */
export async function decryptFile(blob, keyB64) {
  const raw = unb64u(keyB64);
  if (raw.length !== 32) throw new Error('bad_key');
  const data = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  if (data.length < 12 + 16) throw new Error('bad_file');
  const key = await subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: ATT_AAD }, key, data.subarray(12)));
}

/* ---------- profile pictures (PROTOCOL.md 4.3) ---------- */

/** The key a member's devices share with themselves: ECDH with their own key pair. */
export const selfKey = (privateKey, pubB64) => deriveConvKey(privateKey, pubB64, 'commu/v1/self');
const avatarAad = (scope, owner) => 'commu/v1/avatar-key|' + scope + '|' + owner;

/** Locks a picture key (b64u, 32 bytes) for a conversation (scope = conv id) or for oneself (scope = 'self'). */
export async function wrapAvatarKey(key, rawKeyB64, scope, owner) {
  const env = await seal(key, unb64u(rawKeyB64), avatarAad(scope, owner));
  return env.iv + '.' + env.ct;
}

export async function unwrapAvatarKey(key, wrap, scope, owner) {
  const [iv, ct] = String(wrap).split('.');
  if (!iv || !ct) throw new Error('bad_wrap');
  const raw = await open(key, { iv, ct }, avatarAad(scope, owner));
  if (raw.length !== 32) throw new Error('bad_wrap');
  return b64u(raw);
}

/* ---------- safety number and call code ---------- */

/** 12 groups of 5 digits, identical for both people. Pass the two b64u public keys in any order. */
export async function safetyNumber(pubA, pubB) {
  const [a, b] = [unb64u(pubA), unb64u(pubB)].sort(compareBytes);
  const d0 = await sha256(concat(a, b));
  const d1 = await sha256(concat(d0, new Uint8Array([1])));
  const d2 = await sha256(concat(d0, new Uint8Array([2])));
  const all = concat(d0, d1, d2);
  const dv = new DataView(all.buffer, all.byteOffset, all.byteLength);
  const groups = [];
  for (let i = 0; i < 12; i++) groups.push(String(dv.getUint32(i * 4) % 100000).padStart(5, '0'));
  return groups;
}

/** Hex fingerprints (lowercase, no colons) found in an SDP blob. */
export function extractFingerprints(sdp) {
  const out = [];
  const re = /^a=fingerprint:\S+\s+([0-9A-Fa-f:]+)\s*$/gm;
  let m;
  while ((m = re.exec(sdp)) !== null) {
    const fp = m[1].replace(/:/g, '').toLowerCase();
    if (!out.includes(fp)) out.push(fp);
  }
  return out;
}

/** Four words, identical on both sides, from the DTLS fingerprints of both ends. */
export async function callCode(fingerprints) {
  const norm = [...new Set(fingerprints.map((f) => f.replace(/:/g, '').toLowerCase()))].sort();
  const h = await sha256(enc.encode('commu/v1/callcode|' + norm.join('|')));
  return [0, 1, 2, 3].map((i) => WORDS[h[i] & 127]);
}
