// Short chat sounds, made in the browser with WebAudio: no sound files, no network. Gentle and quiet on purpose.
// Browsers only allow sound after the person has touched the page, so the audio starts on the first tap or key.
import { getSounds } from './prefs.js';

let ctx = null;
const lastPlayed = new Map();

function audio() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { ctx = new AC(); } catch (e) { return null; }
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => { /* not allowed yet */ });
  return ctx;
}

for (const type of ['pointerdown', 'keydown']) {
  addEventListener(type, () => { if (getSounds()) audio(); }, { capture: true, passive: true });
}

function tone(c, { freq, to = 0, start = 0, dur = 0.12, vol = 0.15, type = 'sine' }) {
  const t0 = c.currentTime + start + 0.01;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (to) osc.frequency.exponentialRampToValueAtTime(to, t0 + dur);
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(gain).connect(c.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.03);
}

const SOUNDS = {
  sent: [{ freq: 520, to: 900, dur: 0.14, vol: 0.1 }],
  received: [{ freq: 784, dur: 0.16, vol: 0.14 }, { freq: 1047, start: 0.12, dur: 0.24, vol: 0.12 }],
  delivered: [{ freq: 1250, dur: 0.05, vol: 0.05, type: 'triangle' }],
  read: [{ freq: 1100, dur: 0.06, vol: 0.06, type: 'triangle' }, { freq: 1480, start: 0.08, dur: 0.08, vol: 0.06, type: 'triangle' }],
  connected: [{ freq: 523, dur: 0.2, vol: 0.12 }, { freq: 659, start: 0.13, dur: 0.2, vol: 0.12 }, { freq: 784, start: 0.26, dur: 0.36, vol: 0.12 }],
  request: [{ freq: 660, dur: 0.14, vol: 0.12 }, { freq: 880, start: 0.16, dur: 0.2, vol: 0.12 }]
};

export const SOUND_NAMES = Object.keys(SOUNDS);

/** Plays one of SOUND_NAMES, unless sounds are off. The same sound is not repeated within 400 ms. */
export function play(name, { force = false } = {}) {
  if (!force && !getSounds()) return;
  const now = Date.now();
  if (now - (lastPlayed.get(name) || 0) < 400) return;
  lastPlayed.set(name, now);
  const c = audio();
  if (!c || c.state !== 'running') return;
  for (const t of SOUNDS[name] || []) tone(c, t);
}
