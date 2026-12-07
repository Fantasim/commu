// Voice messages (PROTOCOL.md 4.4): recorded in the browser, sent encrypted like photos, played in the chat with a
// waveform. The waveform is measured while recording (48 bars), so the reader never has to decode the audio to draw it.
import { h, icon } from './dom.js';
import { attachmentUrl } from './attach.js';

export const MAX_SECONDS = 300;
const BARS = 48;

function pickType() {
  if (typeof MediaRecorder === 'undefined') return '';
  // AAC in MP4 first when the browser can: every phone plays it (older iPhones cannot play WebM).
  for (const t of ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm']) {
    try { if (MediaRecorder.isTypeSupported(t)) return t; } catch (e) { /* next */ }
  }
  return '';
}

export const canRecord = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && !!pickType();

export const fmt = (s) => { s = Math.max(0, Math.round(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

/**
 * Starts recording. onLevel(0..1, seconds) is called ~10 times a second for the live meter. Resolves an object with
 * stop() -> Promise<{ blob, mime, dur, peaks }> and cancel(). Rejects 'no_mic' when the microphone is refused.
 */
export async function startRecording(onLevel = () => {}) {
  const type = pickType();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) { throw new Error('no_mic'); }
  const rec = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 32000 });
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
  const src = ctx.createMediaStreamSource(stream);
  const an = ctx.createAnalyser();
  an.fftSize = 1024;
  src.connect(an);
  const buf = new Float32Array(an.fftSize);
  const levels = [];
  const t0 = performance.now();
  let stopped = false;
  let autoStop = null;
  const tick = setInterval(() => {
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const rms = Math.min(1, Math.sqrt(sum / buf.length) * 4);
    levels.push(rms);
    const secs = (performance.now() - t0) / 1000;
    onLevel(rms, secs);
    if (secs >= MAX_SECONDS && autoStop) autoStop();
  }, 100);
  rec.start(500);

  function cleanup() {
    clearInterval(tick);
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  }
  const finished = new Promise((resolve) => { rec.onstop = resolve; });

  async function stop() {
    if (stopped) return null;
    stopped = true;
    const dur = Math.max(1, Math.round((performance.now() - t0) / 1000));
    if (rec.state !== 'inactive') rec.stop();
    await finished;
    cleanup();
    const mime = (type.split(';')[0] || 'audio/webm');
    const blob = new Blob(chunks, { type: mime });
    // 48 bars: the loudest moment of each slice, scaled to 0..31
    const peaks = [];
    const per = Math.max(1, levels.length / BARS);
    const top = Math.max(0.05, ...levels);
    for (let b = 0; b < BARS && b * per < levels.length; b++) {
      const slice = levels.slice(Math.floor(b * per), Math.floor((b + 1) * per) || undefined);
      peaks.push(Math.round(Math.max(0, ...slice) / top * 31));
    }
    return { blob, mime, dur, peaks };
  }
  function cancel() {
    if (stopped) return;
    stopped = true;
    try { if (rec.state !== 'inactive') rec.stop(); } catch (e) { /* already stopped */ }
    cleanup();
  }
  const handle = { stop, cancel };
  autoStop = () => { handle.onAutoStop && handle.onAutoStop(); };
  return handle;
}

/* ---------- the player in a bubble ---------- */

let playing = null; // only one voice message plays at a time

/** item = { id, key, mime, dur, peaks } (or a message still being sent: no id yet). */
export function voicePlayer(item, { sending = false } = {}) {
  const bars = (item.peaks && item.peaks.length ? item.peaks : new Array(BARS).fill(6)).map(() => h('i', { class: 'vb' }));
  bars.forEach((b, k) => { b.style.height = (0.2 + (item.peaks?.[k] ?? 6) / 31 * 1.8).toFixed(3) + 'rem'; }); // 0.2 to 2rem
  const wave = h('span', { class: 'voice-wave', 'aria-hidden': 'true' }, bars);
  const time = h('span', { class: 'voice-time' }, fmt(item.dur));
  const playBtn = h('button', { type: 'button', class: 'voice-play', 'aria-label': 'Play voice message', disabled: sending || !item.id }, icon('play', 22));
  const speedBtn = h('button', { type: 'button', class: 'voice-speed', 'aria-label': 'Playback speed', hidden: true }, '1×');
  const el = h('div', { class: 'voice' + (sending ? ' sending' : '') }, playBtn, h('span', { class: 'voice-body' }, wave, h('span', { class: 'voice-row' }, time, speedBtn)));
  let audio = null;
  let speed = 1;
  const setProgress = (frac) => {
    const n = Math.round(frac * bars.length);
    bars.forEach((b, k) => b.classList.toggle('done', k < n));
  };
  const showPlaying = (on) => {
    playBtn.replaceChildren(icon(on ? 'pause' : 'play', 22));
    playBtn.setAttribute('aria-label', on ? 'Pause' : 'Play voice message');
    el.classList.toggle('is-playing', on);
    speedBtn.hidden = !on && (!audio || audio.currentTime === 0);
  };
  async function ensureAudio() {
    if (audio) return audio;
    const url = await attachmentUrl(item);
    audio = new Audio();
    audio.preload = 'auto';
    audio.src = url;
    audio.playbackRate = speed;
    audio.addEventListener('timeupdate', () => {
      const d = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : item.dur || 1;
      setProgress(audio.currentTime / d);
      time.textContent = fmt(audio.currentTime);
    });
    audio.addEventListener('ended', () => { showPlaying(false); setProgress(0); time.textContent = fmt(item.dur); if (playing === audio) playing = null; });
    audio.addEventListener('pause', () => showPlaying(false));
    audio.addEventListener('play', () => showPlaying(true));
    return audio;
  }
  playBtn.addEventListener('click', async () => {
    try {
      const a = await ensureAudio();
      if (!a.paused) { a.pause(); return; }
      if (playing && playing !== a) playing.pause();
      playing = a;
      await a.play();
    } catch (e) { time.textContent = 'Cannot play'; }
  });
  speedBtn.addEventListener('click', () => {
    speed = speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1;
    speedBtn.textContent = (speed === 1.5 ? '1.5' : speed) + '×';
    if (audio) audio.playbackRate = speed;
  });
  // tap on the waveform to jump there
  wave.addEventListener('click', async (e) => {
    if (sending || !item.id) return;
    const r = wave.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const a = await ensureAudio();
    const d = isFinite(a.duration) && a.duration > 0 ? a.duration : item.dur;
    a.currentTime = frac * d;
    setProgress(frac);
  });
  return el;
}
