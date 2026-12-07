// Password strength, judged in the browser when an account is made. No dependency, no network: a rough estimate of
// how many guesses an attacker would need, counting repeats, runs like "1234" or "qwerty", and very common words as
// almost free. There is no recovery, and the server holds the password-wrapped key, so a stolen database could be
// attacked offline: the bar is set accordingly.
import { MIN_PASSPHRASE } from './crypto.js';

// Very common passwords and pieces of them (lower case, letters only). Matching one costs almost nothing to guess.
const COMMON = [
  'password', 'passwort', 'motdepasse', 'contrasena', 'qwerty', 'azerty', 'qwertz', 'asdf', 'zxcv', 'letmein', 'welcome',
  'iloveyou', 'admin', 'login', 'monkey', 'dragon', 'master', 'sunshine', 'princess', 'football', 'baseball', 'soccer',
  'shadow', 'superman', 'batman', 'trustno', 'secret', 'hello', 'bonjour', 'soleil', 'chocolat', 'doudou', 'loulou',
  'nicolas', 'marseille', 'jetaime', 'amour', 'abc', 'abcd', 'test', 'guest', 'user', 'pass', 'changeme', 'default',
  'commu', 'private', 'chat', 'freedom', 'whatever', 'computer', 'internet', 'summer', 'winter', 'spring', 'autumn',
  'family', 'friends', 'flower', 'love', 'lovely', 'cookie', 'cheese', 'pokemon', 'starwars', 'jordan', 'michael',
  'charlie', 'thomas', 'robert', 'daniel', 'jessica', 'ashley', 'hunter', 'killer', 'pepper', 'ginger', 'tigger'
];
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', 'azertyuiop', 'qsdfghjklm', 'wxcvbn', '1234567890', 'abcdefghijklmnopqrstuvwxyz'];

/** Characters that add real surprise: repeats and keyboard/alphabet runs count for a quarter. */
function effectiveLength(text) {
  const s = text.toLowerCase();
  let eff = 0;
  for (let i = 0; i < s.length; i++) {
    const prev = s[i - 1];
    const repeat = prev === s[i];
    const run = prev !== undefined && ROWS.some((r) => {
      const a = r.indexOf(prev), b = r.indexOf(s[i]);
      return a >= 0 && b >= 0 && Math.abs(a - b) === 1;
    });
    eff += repeat || run ? 0.25 : 1;
  }
  return eff;
}

/** Rough bits of one piece: a run of letters, of digits, or of other characters. */
function pieceBits(piece, known) {
  if (/^[a-zA-Z]+$/.test(piece)) {
    const lower = piece.toLowerCase();
    const capital = /^[A-Z][a-z]+$/.test(piece) ? 1 : 0;
    if (known.some((w) => lower === w)) return 2 + capital;
    const vowels = (lower.match(/[aeiouy]/g) || []).length;
    const wordlike = piece.length >= 4 && (/^[a-z]+$/.test(piece) || capital === 1) && vowels / piece.length >= 0.2;
    let bits = wordlike ? Math.min(piece.length * 4.7, 8 + piece.length * 1.2) + capital
      : effectiveLength(piece) * (/[a-z]/.test(piece) && /[A-Z]/.test(piece) ? 5.7 : 4.7);
    for (const w of known) if (w.length >= 4 && lower.length > w.length && lower.includes(w)) bits -= w.length * 2.5;
    return Math.max(bits, 2);
  }
  if (/^[0-9]+$/.test(piece)) return effectiveLength(piece) * 3.32;
  if (/^\s+$/.test(piece)) return 0;
  return effectiveLength(piece) * 4;
}

/**
 * Returns { ok, level: 0..3, label, hint, bits }. level 0 = too short, 1 = too weak (refused), 2 = good, 3 = strong.
 * `ok` is false for levels 0 and 1. `others` are words that must not carry the password (the username).
 */
export function passwordStrength(password, others = []) {
  const pw = String(password || '').normalize('NFKC');
  if (pw.length < MIN_PASSPHRASE) {
    return { ok: false, level: 0, bits: 0, label: 'Too short', hint: 'Use at least ' + MIN_PASSPHRASE + ' characters. Three or four unrelated words work well.' };
  }
  const known = COMMON.concat(others.filter(Boolean).map((o) => String(o).toLowerCase().replace(/[^a-z]/g, '')).filter((o) => o.length >= 3));
  const pieces = pw.match(/[a-zA-Z]+|[0-9]+|\s+|[^a-zA-Z0-9\s]+/g) || [];
  let bits = 0;
  for (const p of pieces) bits += pieceBits(p, known);
  const letters = pw.toLowerCase().replace(/[^a-z]/g, '');
  const commonHit = known.some((w) => w.length >= 4 && letters.includes(w));
  bits = Math.min(bits, new Set(pw.toLowerCase()).size * 6); // "abab abab abab" is not long, whatever its length
  if (bits < 40) {
    return {
      ok: false, level: 1, bits, label: 'Too weak',
      hint: commonHit ? 'It contains a very common word or your name. Add more unrelated words.' : 'Too easy to guess. Make it longer: add another word or two.'
    };
  }
  if (bits < 52) return { ok: true, level: 2, bits, label: 'Good', hint: 'Good. One more word would make it strong.' };
  return { ok: true, level: 3, bits, label: 'Strong', hint: 'Strong password.' };
}
