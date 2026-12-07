// Keeps the unlocked identity (a NON-extractable CryptoKey) in IndexedDB so a reload does not ask for the
// passphrase again. Falls back to memory when IndexedDB is unavailable (private windows on some browsers).
const DB = 'commu';
const STORE = 'keys';
const KEY = 'identity';
let memory = null;

function open() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis)) return reject(new Error('no_idb'));
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb_error'));
  });
}

function run(mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const out = fn(tx.objectStore(STORE));
    tx.oncomplete = () => { db.close(); resolve(out && 'result' in out ? out.result : undefined); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => { db.close(); reject(tx.error); };
  }));
}

/** rec = { username, pub (b64u), priv (CryptoKey, non-extractable) } */
export async function saveIdentity(rec) {
  memory = rec;
  try { await run('readwrite', (s) => s.put(rec, KEY)); } catch (e) { /* memory only */ }
}

export async function loadIdentity() {
  try {
    const rec = await run('readonly', (s) => s.get(KEY));
    if (rec) return rec;
  } catch (e) { /* fall through */ }
  return memory;
}

export async function clearIdentity() {
  memory = null;
  try { await run('readwrite', (s) => s.delete(KEY)); } catch (e) { /* nothing stored */ }
}
