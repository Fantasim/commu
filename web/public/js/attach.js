// Encrypted attachments on the wire (PROTOCOL.md 4.1): upload with progress, download + decrypt + cache as blob URLs.
import * as C from './crypto.js';
import { ApiError } from './api.js';
import { SAFE_MIME } from './media.js';

/** Encrypts and uploads one Blob. onProgress(0..1). Resolves { id, key, size }. */
export async function uploadBlob(convId, blob, onProgress = () => {}) {
  const { key, blob: data } = await C.encryptFile(new Uint8Array(await blob.arrayBuffer()));
  const id = await new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', '/api/conversations/' + encodeURIComponent(convId) + '/attachments');
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.setRequestHeader('X-Commu', '1');
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => {
      let body = null;
      try { body = JSON.parse(x.responseText); } catch (e) { body = null; }
      if (x.status === 201 && body && body.id) resolve(body.id);
      else reject(new ApiError(x.status, (body && body.error) || (x.status === 413 ? 'too_large' : 'server'), body && body.message));
    };
    x.onerror = () => reject(new ApiError(0, 'network'));
    x.send(data);
  });
  return { id, key, size: blob.size };
}

const cache = new Map(); // id -> Promise<objectURL>
const MAX_CACHED = 300;

/** A blob: URL for an attachment reference { id, key, mime }. Only safe types become viewable. */
export function attachmentUrl(ref) {
  if (!ref || !ref.id || !ref.key) return Promise.reject(new Error('bad_ref'));
  if (!cache.has(ref.id)) {
    const p = (async () => {
      const res = await fetch('/api/attachments/' + encodeURIComponent(ref.id), { credentials: 'same-origin' });
      if (!res.ok) throw new ApiError(res.status, res.status === 404 ? 'gone' : 'server');
      const plain = await C.decryptFile(new Uint8Array(await res.arrayBuffer()), ref.key);
      const type = SAFE_MIME.has(ref.mime) ? ref.mime : 'application/octet-stream';
      return URL.createObjectURL(new Blob([plain], { type }));
    })();
    p.catch(() => cache.delete(ref.id));
    cache.set(ref.id, p);
    if (cache.size > MAX_CACHED) { // forget the oldest
      const [oldId, oldP] = cache.entries().next().value;
      cache.delete(oldId);
      oldP.then((u) => URL.revokeObjectURL(u)).catch(() => {});
    }
  }
  return cache.get(ref.id);
}

export function forgetAttachments() {
  for (const p of cache.values()) p.then((u) => URL.revokeObjectURL(u)).catch(() => {});
  cache.clear();
}
