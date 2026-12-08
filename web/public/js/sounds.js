// Commu's sounds, made in the browser with WebAudio: no sound files, no network. Chat sounds are gentle and quiet on
// purpose; a call rings clearly.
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

// The audio is unlocked on the first tap or key whatever the Sounds setting: a call must be able to ring.
for (const type of ['pointerdown', 'keydown']) {
  addEventListener(type, () => { audio(); }, { capture: true, passive: true });
}

/**
 * One note. A "pluck" by default (quick rise, smooth fade); hold: true keeps it at full volume until just before
 * the end (ring tones). half: also sounds one octave below, softer, for a warmer tone.
 */
function tone(c, { freq, to = 0, start = 0, dur = 0.12, vol = 0.15, type = 'sine', hold = false, half = 0 }, out) {
  const t0 = c.currentTime + start + 0.01;
  const gain = c.createGain();
  gain.gain.setValueAtTime(0.0001, t0);
  gain.gain.exponentialRampToValueAtTime(vol, t0 + (hold ? 0.008 : 0.015));
  if (hold) gain.gain.setValueAtTime(vol, t0 + dur - 0.03);
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  gain.connect(c.destination);
  for (const [f, v] of half ? [[freq, 1], [freq / 2, half]] : [[freq, 1]]) {
    const osc = c.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(f, t0);
    if (to) osc.frequency.exponentialRampToValueAtTime(to * f / freq, t0 + dur);
    let node = osc;
    if (v !== 1) { const g = c.createGain(); g.gain.value = v; osc.connect(g); node = g; }
    node.connect(gain);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
    if (out) out.push(osc);
  }
}

/** A phone-like "brr-brr": two bursts of quickly alternating notes. */
function trill() {
  const notes = [];
  for (const burst of [0, 0.95]) {
    for (let i = 0; i < 11; i++) notes.push({ freq: i % 2 ? 1319 : 1047, start: burst + i * 0.068, dur: 0.07, vol: 0.2, hold: true, half: 0.5 });
  }
  return notes;
}

const SOUNDS = {
  sent: [{ freq: 520, to: 900, dur: 0.14, vol: 0.1 }],
  received: [{ freq: 784, dur: 0.16, vol: 0.14 }, { freq: 1047, start: 0.12, dur: 0.24, vol: 0.12 }],
  here: [{ freq: 988, to: 1319, dur: 0.09, vol: 0.07 }], // a message in the chat that is open: a small pop
  delivered: [{ freq: 1250, dur: 0.05, vol: 0.05, type: 'triangle' }],
  read: [{ freq: 1100, dur: 0.06, vol: 0.06, type: 'triangle' }, { freq: 1480, start: 0.08, dur: 0.08, vol: 0.06, type: 'triangle' }],
  sticker: [{ freq: 523, to: 1047, dur: 0.1, vol: 0.1 }, { freq: 1047, to: 1568, start: 0.08, dur: 0.12, vol: 0.08 }],
  connected: [{ freq: 523, dur: 0.2, vol: 0.12 }, { freq: 659, start: 0.13, dur: 0.2, vol: 0.12 }, { freq: 784, start: 0.26, dur: 0.36, vol: 0.12 }],
  request: [{ freq: 660, dur: 0.14, vol: 0.12 }, { freq: 880, start: 0.16, dur: 0.2, vol: 0.12 }],
  recStart: [{ freq: 880, dur: 0.07, vol: 0.1 }, { freq: 1175, start: 0.08, dur: 0.1, vol: 0.1 }],
  recCancel: [{ freq: 620, to: 200, dur: 0.24, vol: 0.09, type: 'triangle' }],
  callStart: [{ freq: 587, dur: 0.12, vol: 0.13 }, { freq: 880, start: 0.1, dur: 0.12, vol: 0.13 }, { freq: 1175, start: 0.2, dur: 0.32, vol: 0.13 }],
  callEnd: [{ freq: 784, dur: 0.15, vol: 0.13 }, { freq: 587, start: 0.13, dur: 0.15, vol: 0.13 }, { freq: 392, start: 0.26, dur: 0.36, vol: 0.13 }],
  muteOn: [{ freq: 740, to: 440, dur: 0.1, vol: 0.1, type: 'triangle' }],
  muteOff: [{ freq: 440, to: 740, dur: 0.1, vol: 0.1, type: 'triangle' }],
  error: [{ freq: 330, dur: 0.14, vol: 0.12, type: 'triangle' }, { freq: 247, start: 0.13, dur: 0.26, vol: 0.12, type: 'triangle' }]
};

// Sounds that repeat until stopped. ring: someone calls you (it also vibrates, where the phone allows);
// ringback: you call someone and wait for the answer.
const LOOPS = {
  ring: { period: 3200, notes: trill(), vibrate: [500, 450, 500] },
  ringback: { period: 4000, notes: [{ freq: 440, dur: 1.2, vol: 0.05, hold: true }, { freq: 480, dur: 1.2, vol: 0.05, hold: true }] }
};

export const SOUND_NAMES = Object.keys(SOUNDS).concat(Object.keys(LOOPS));

/** Plays one of SOUND_NAMES (a loop plays once), unless sounds are off. The same sound is not repeated within 400 ms. */
export function play(name, { force = false } = {}) {
  if (!force && !getSounds()) return;
  const now = Date.now();
  if (now - (lastPlayed.get(name) || 0) < 400) return;
  lastPlayed.set(name, now);
  const c = audio();
  if (!c || c.state !== 'running') return;
  for (const t of SOUNDS[name] || (LOOPS[name] && LOOPS[name].notes) || []) tone(c, t);
}

/**
 * Starts a repeating sound (LOOPS) and returns the function that stops it at once. Calls always ring, even with
 * the chat sounds turned off. If the browser has not allowed sound yet (nobody touched the page), it stays quiet
 * and tries again on every repeat.
 */
export function loop(name) {
  const l = LOOPS[name];
  if (!l) return () => {};
  let playing = [];
  let stopped = false;
  const buzz = (p) => { try { if (navigator.vibrate) navigator.vibrate(p); } catch (e) { /* not allowed */ } };
  const once = () => {
    if (stopped) return;
    playing = [];
    const c = audio();
    if (c && c.state === 'running') for (const t of l.notes) tone(c, t, playing);
    if (l.vibrate) buzz(l.vibrate);
  };
  once();
  const timer = setInterval(once, l.period);
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    for (const o of playing) { try { o.stop(); } catch (e) { /* already stopped */ } }
    if (l.vibrate) buzz(0);
  };
}
