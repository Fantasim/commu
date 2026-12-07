// Makes photos and videos smaller before they are encrypted and sent (PROTOCOL.md 4.1). Everything happens in the
// browser with its own encoders: no library, no network. Redrawing a photo also drops its hidden metadata (EXIF, GPS).

export const MAX_FILE = 100 * 1024 * 1024;
export const MAX_ITEMS = 10;
const PHOTO_MAX = 2048;
const THUMB_MAX = 480;
const VIDEO_MAX = 1280;          // long side, px
const VIDEO_BITRATE = 1_500_000; // bits per second
const KEEP_SMALL_VIDEO = 8 * 1024 * 1024;
const KEEP_GIF = 8 * 1024 * 1024;

/** What a reader agrees to show. Anything else (SVG, HTML...) is never turned into a viewable object. */
export const SAFE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime',
  'audio/webm', 'audio/ogg', 'audio/mp4']);

export const isImageFile = (f) => /^image\/(jpeg|png|webp|gif|heic|heif|avif|bmp)$/i.test(f.type) || (!f.type && /\.(jpe?g|png|webp|gif|heic|avif)$/i.test(f.name));
export const isVideoFile = (f) => /^video\//i.test(f.type) || (!f.type && /\.(mp4|mov|webm|m4v)$/i.test(f.name));

function fit(w, h, max) {
  const s = Math.min(1, max / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

function canvasOf(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function toBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, quality));
}

let webpOk = null;
async function canWebp() {
  if (webpOk === null) {
    const b = await toBlob(canvasOf(2, 2), 'image/webp', 0.8);
    webpOk = !!b && b.type === 'image/webp';
  }
  return webpOk;
}

/** Draws a source (image bitmap, video frame) into a new picture of at most `max` px; WebP when the browser can. */
async function encodePicture(source, sw, sh, max, quality) {
  const { w, h } = fit(sw, sh, max);
  const c = canvasOf(w, h);
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(source, 0, 0, w, h);
  const type = (await canWebp()) ? 'image/webp' : 'image/jpeg';
  const blob = await toBlob(c, type, quality);
  if (!blob) throw new Error('cannot_encode');
  return { blob, mime: blob.type || type, w, h };
}

async function decodeImage(file) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) { /* fall back */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } catch (e) {
    throw new Error('cannot_read_image');
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** -> { kind: 'image', blob, mime, w, h, thumb: { blob, mime, w, h } } */
export async function preparePhoto(file) {
  const img = await decodeImage(file);
  const sw = img.width || img.naturalWidth, sh = img.height || img.naturalHeight;
  const thumb = await encodePicture(img, sw, sh, THUMB_MAX, 0.7);
  if (/gif/i.test(file.type) && file.size <= KEEP_GIF) {
    // Keep the animation: GIFs are sent as they are (they carry no camera metadata worth stripping).
    return { kind: 'image', blob: file, mime: 'image/gif', w: sw, h: sh, thumb };
  }
  const full = await encodePicture(img, sw, sh, PHOTO_MAX, 0.82);
  if (img.close) img.close();
  return { kind: 'image', ...full, thumb };
}

/** A small picture for a link preview: the server's bytes are redrawn, never shown as they came. */
export async function prepareThumb(bytes, max = 600) {
  const img = await decodeImage(new Blob([bytes]));
  const t = await encodePicture(img, img.width || img.naturalWidth, img.height || img.naturalHeight, max, 0.72);
  if (img.close) img.close();
  return t;
}

function loadVideo(file) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.preload = 'auto';
    v.playsInline = true;
    v.muted = true;
    v.src = URL.createObjectURL(file);
    v.onloadedmetadata = () => resolve(v);
    v.onerror = () => { URL.revokeObjectURL(v.src); reject(new Error('cannot_read_video')); };
  });
}

function seek(v, t) {
  return new Promise((resolve) => {
    const done = () => { v.removeEventListener('seeked', done); resolve(); };
    v.addEventListener('seeked', done);
    v.currentTime = t;
    setTimeout(done, 3000);
  });
}

function recorderType() {
  if (typeof MediaRecorder === 'undefined') return '';
  const types = ['video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/mp4;codecs=avc1,opus', 'video/mp4',
    'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return types.find((t) => { try { return MediaRecorder.isTypeSupported(t); } catch (e) { return false; } }) || '';
}

/** Can this browser re-record a video smaller? (Chrome, Edge, Firefox, Android; not Safari.) */
export function canShrinkVideo() {
  const v = document.createElement('video');
  return !!recorderType() && typeof HTMLCanvasElement.prototype.captureStream === 'function' &&
    (typeof v.captureStream === 'function' || typeof v.mozCaptureStream === 'function' || 'AudioContext' in window);
}

/**
 * Plays the video once, silently, into a smaller canvas and records it (as long as the video itself).
 * onProgress(0..1). Returns the smaller Blob, or null when it could not be done.
 */
async function shrinkVideo(v, onProgress) {
  const type = recorderType();
  const { w, h } = fit(v.videoWidth, v.videoHeight, VIDEO_MAX);
  const c = canvasOf(w - (w % 2), h - (h % 2));
  const g = c.getContext('2d');
  const stream = c.captureStream(30);
  let audioCtx = null;
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') await audioCtx.resume().catch(() => {});
    const src = audioCtx.createMediaElementSource(v); // routed only into the recording, not the speakers
    const dest = audioCtx.createMediaStreamDestination();
    src.connect(dest);
    for (const t of dest.stream.getAudioTracks()) stream.addTrack(t);
    v.muted = false;
    v.volume = 1;
  } catch (e) { audioCtx = null; v.muted = true; }

  const chunks = [];
  const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: VIDEO_BITRATE, audioBitsPerSecond: 96000 });
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const stopped = new Promise((resolve) => { rec.onstop = resolve; });

  let running = true;
  const draw = () => {
    if (!running) return;
    g.drawImage(v, 0, 0, c.width, c.height);
    if (v.duration) onProgress(Math.min(1, v.currentTime / v.duration));
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(draw);
    else requestAnimationFrame(draw);
  };
  await seek(v, 0);
  rec.start(1000);
  draw();
  try {
    await v.play();
  } catch (e) {
    running = false;
    rec.stop();
    await stopped;
    if (audioCtx) audioCtx.close();
    return null;
  }
  await new Promise((resolve) => { v.onended = resolve; v.onerror = resolve; });
  running = false;
  rec.stop();
  await stopped;
  stream.getTracks().forEach((t) => t.stop());
  if (audioCtx) audioCtx.close();
  onProgress(1);
  const blob = new Blob(chunks, { type: type.split(';')[0] });
  return blob.size > 1000 ? blob : null;
}

/** -> { kind: 'video', blob, mime, w, h, dur, thumb } ; onProgress(phase, 0..1) with phase 'shrink'. */
export async function prepareVideo(file, onProgress = () => {}) {
  const v = await loadVideo(file);
  try {
    const dur = Math.round(v.duration || 0);
    await seek(v, Math.min(0.5, (v.duration || 1) / 2));
    const thumb = await encodePicture(v, v.videoWidth, v.videoHeight, THUMB_MAX, 0.7);
    const small = file.size <= KEEP_SMALL_VIDEO && Math.max(v.videoWidth, v.videoHeight) <= VIDEO_MAX;
    let blob = file;
    let mime = file.type || 'video/mp4';
    let { videoWidth: w, videoHeight: h } = v;
    if (!small && canShrinkVideo()) {
      const out = await shrinkVideo(v, (p) => onProgress('shrink', p));
      if (out && out.size < file.size) {
        blob = out;
        mime = out.type;
        ({ w, h } = fit(w, h, VIDEO_MAX));
      }
    }
    if (blob.size > MAX_FILE) throw new Error('video_too_big');
    if (!SAFE_MIME.has(mime)) mime = 'video/mp4';
    return { kind: 'video', blob, mime, w, h, dur, thumb };
  } finally {
    v.pause();
    URL.revokeObjectURL(v.src);
  }
}

export function fmtDur(s) {
  s = Math.max(0, Math.round(s || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
