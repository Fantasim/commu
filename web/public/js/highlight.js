// highlight.js: small, dependency-free syntax colouring for "code" messages.
//
// highlight(code, lang) returns tokens [{ t, v }]. Joining every v gives back the input exactly.
// The UI puts each v in a text node inside <span class="tok-{t}">, never in innerHTML, so token
// values are plain data. Scanners are hand-written index loops (no backtracking regexes), so any
// input is coloured in linear time; an unterminated string or comment runs to the end of its
// line or of the input. No DOM, no network: it runs the same in the browser and under node --test.
//
// Token types: kw type str com num fn pre var tag attr add del meta plain.

export const LANGS = [
  { id: 'plaintext', label: 'Plain text', aliases: ['text', 'txt', 'plain'] },
  { id: 'bash', label: 'Bash / shell', aliases: ['sh', 'shell', 'zsh', 'console'] },
  { id: 'c', label: 'C', aliases: ['h'] },
  { id: 'cpp', label: 'C++', aliases: ['c++', 'cc', 'cxx', 'hpp'] },
  { id: 'csharp', label: 'C#', aliases: ['cs', 'c#'] },
  { id: 'java', label: 'Java', aliases: [] },
  { id: 'javascript', label: 'JavaScript / TypeScript', aliases: ['js', 'ts', 'typescript', 'jsx', 'tsx', 'mjs'] },
  { id: 'python', label: 'Python', aliases: ['py', 'python3'] },
  { id: 'go', label: 'Go', aliases: ['golang'] },
  { id: 'rust', label: 'Rust', aliases: ['rs'] },
  { id: 'php', label: 'PHP', aliases: [] },
  { id: 'ruby', label: 'Ruby', aliases: ['rb'] },
  { id: 'sql', label: 'SQL', aliases: ['mysql', 'postgres', 'postgresql', 'sqlite'] },
  { id: 'json', label: 'JSON', aliases: ['jsonc'] },
  { id: 'yaml', label: 'YAML', aliases: ['yml'] },
  { id: 'html', label: 'HTML / XML', aliases: ['xml', 'svg', 'htm', 'xhtml'] },
  { id: 'css', label: 'CSS', aliases: [] },
  { id: 'diff', label: 'Diff / patch', aliases: ['patch'] },
  { id: 'markdown', label: 'Markdown', aliases: ['md'] },
  { id: 'kotlin', label: 'Kotlin', aliases: ['kt', 'kts'] },
  { id: 'swift', label: 'Swift', aliases: [] },
  { id: 'lua', label: 'Lua', aliases: [] },
];

const BY_NAME = new Map();
for (const l of LANGS) for (const k of [l.id, ...l.aliases]) BY_NAME.set(k, l);

export function langById(idOrAlias) {
  return BY_NAME.get(String(idOrAlias ?? '').trim().toLowerCase()) || LANGS[0];
}

// ---------- character helpers ----------

const isDigit = (c) => c >= '0' && c <= '9';
const isAlpha = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
const isIdStart = (c) => isAlpha(c) || c === '_' || c > '\x7f'; // non-ASCII counts as a letter
const isIdChar = (c) => isIdStart(c) || isDigit(c);
const isBlank = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v';
const W = (s) => new Set(s.split(' '));

function identEnd(code, k, dollar) {
  while (isIdChar(code[k]) || (dollar && code[k] === '$')) k++;
  return k;
}
// Index just past the next `s` at or after `from`, or the end of input.
function findEnd(code, s, from) {
  const e = code.indexOf(s, from);
  return e < 0 ? code.length : e + s.length;
}
// End of a quoted string starting at j. flags: 1 = backslash escapes, 2 = may span lines.
function strEnd(code, j, flags) {
  const q = code[j];
  for (let k = j + 1; k < code.length; k++) {
    const ch = code[k];
    if (ch === '\\' && flags & 1) k++;
    else if (ch === q) return k + 1;
    else if (ch === '\n' && !(flags & 2)) return k;
  }
  return code.length;
}
function bracketEnd(code, k, open, close) {
  for (let depth = 0; k < code.length; k++) {
    if (code[k] === open) depth++;
    else if (code[k] === close && --depth === 0) return k + 1;
  }
  return code.length;
}
// Lua long bracket [[ ]] / [==[ ]==] starting at k; -1 when it is not one.
function longBracket(code, k) {
  let e = k + 1;
  while (code[e] === '=') e++;
  if (code[e] !== '[') return -1;
  return findEnd(code, ']' + '='.repeat(e - k - 1) + ']', e + 1);
}

// ---------- C-like languages (one configurable scanner) ----------

const C_KW = 'auto break case const continue default do else enum extern for goto if inline register restrict return ' +
  'sizeof static struct switch typedef union volatile while NULL true false';
const C_TY = 'bool char double float int long short signed unsigned void size_t ssize_t int8_t int16_t int32_t ' +
  'int64_t uint8_t uint16_t uint32_t uint64_t FILE';
const BLOCK = [['/*', '*/']];
const CQ = { '"': 1, "'": 1 };

const CFG = {
  c: { kw: W(C_KW), ty: W(C_TY), line: ['//'], block: BLOCK, q: CQ, cpre: 1 },
  cpp: {
    kw: W(C_KW + ' alignas alignof and asm catch class constexpr consteval constinit const_cast co_await co_return ' +
      'co_yield concept decltype delete dynamic_cast explicit export final friend mutable namespace new noexcept not ' +
      'nullptr operator or override private protected public reinterpret_cast requires static_assert static_cast ' +
      'template this throw try typeid typename using virtual'),
    ty: W(C_TY + ' wchar_t char8_t char16_t char32_t string vector map set unordered_map unique_ptr shared_ptr'),
    line: ['//'], block: BLOCK, q: CQ, cpre: 1, cppRaw: 1, digitSep: 1, prefix: W('R u8R uR UR LR u8 u U L'),
  },
  csharp: {
    kw: W('abstract as async await base break case catch checked class const continue default delegate do else ' +
      'enum event explicit extern false finally fixed for foreach get goto if implicit in init interface internal is ' +
      'lock namespace new null operator out override params private protected public readonly record ref return ' +
      'sealed set sizeof stackalloc static struct switch this throw true try typeof unchecked unsafe using var ' +
      'virtual volatile when where while yield'),
    ty: W('bool byte char decimal double dynamic float int long nint nuint object sbyte short string uint ulong ushort void'),
    line: ['//'], block: BLOCK, q: CQ, cpre: 1, cs: 1, capTypes: 1,
  },
  java: {
    kw: W('abstract assert break case catch class const continue default do else enum extends final finally for ' +
      'goto if implements import instanceof interface native new package permits private protected public record ' +
      'return sealed static strictfp super switch synchronized this throw throws transient try var volatile while ' +
      'yield null true false'),
    ty: W('boolean byte char double float int long short void'),
    line: ['//'], block: BLOCK, q: CQ, triple: '"', deco: 1, capTypes: 1,
  },
  javascript: {
    kw: W('abstract as async await break case catch class const continue debugger declare default delete do else ' +
      'enum export extends false finally for from function if implements import in instanceof interface keyof let ' +
      'new null of private protected public readonly return satisfies static super switch this throw true try type ' +
      'typeof undefined var void while with yield'),
    ty: W('any bigint boolean never number object string symbol unknown'),
    line: ['//'], block: BLOCK, q: { '"': 1, "'": 1, '`': 3 }, deco: 1, regex: 1, dollar: 1,
  },
  python: {
    kw: W('False None True and as assert async await break class continue def del elif else except finally for ' +
      'from global if import in is lambda nonlocal not or pass raise return try while with yield'),
    ty: W('bool bytearray bytes complex dict float frozenset int list object set str tuple'),
    line: ['#'], q: CQ, triple: '"\'', deco: 1, prefix: W('r u b f rb br fr rf'), prefixCi: 1,
  },
  go: {
    kw: W('break case chan const continue default defer else fallthrough for func go goto if import interface map ' +
      'package range return select struct switch type var nil true false iota'),
    ty: W('any bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint ' +
      'uint8 uint16 uint32 uint64 uintptr'),
    line: ['//'], block: BLOCK, q: { '"': 1, "'": 1, '`': 2 },
  },
  rust: {
    kw: W('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match ' +
      'mod move mut pub ref return self Self static struct super trait true type unsafe use where while'),
    ty: W('bool char str i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64'),
    line: ['//'], block: BLOCK, q: { '"': 3 }, rust: 1, rustAttr: 1, capTypes: 1, prefix: W('r br b'),
  },
  php: {
    kw: W('abstract and array as break callable case catch class clone const continue declare default do echo ' +
      'else elseif empty enddeclare endfor endforeach endif endswitch endwhile enum extends false final finally fn ' +
      'for foreach function global goto if implements include include_once instanceof insteadof interface isset ' +
      'list match namespace new null or print private protected public readonly require require_once return static ' +
      'switch throw trait true try unset use var while xor yield'),
    ty: W('bool float int iterable mixed never object string void self parent'),
    line: ['//', '#'], block: BLOCK, q: { '"': 3, "'": 3 }, php: 1, ci: 1,
  },
  ruby: {
    kw: W('BEGIN END alias and begin break case class def defined? do else elsif end ensure false for if in module ' +
      'next nil not or redo rescue retry return self super then true undef unless until when while yield require ' +
      'require_relative include extend attr_accessor attr_reader attr_writer private protected public raise'),
    line: ['#'], block: [['=begin', '=end', 1]], q: { '"': 3, "'": 3, '`': 3 }, ruby: 1, regex: 1, capTypes: 1,
  },
  sql: {
    kw: W('add all alter and as asc begin between by case check column commit constraint create cross default ' +
      'delete desc distinct drop else end exists false foreign from full group having if in index inner insert into ' +
      'is join key left like limit not null offset on or order outer primary references returning right rollback ' +
      'select set table then transaction true union unique update using values view when where with'),
    ty: W('bigint blob bool boolean char date datetime decimal double float int integer json jsonb numeric real ' +
      'serial smallint text time timestamp uuid varchar'),
    line: ['--'], block: BLOCK, q: { "'": 2, '"': 2, '`': 2 }, ci: 1,
  },
  json: { kw: W('true false null'), line: ['//'], block: BLOCK, q: { '"': 1 }, keys: 1 },
  kotlin: {
    kw: W('abstract annotation as break by catch class companion const constructor continue data do else enum ' +
      'false final finally for fun if import in init inline interface internal is lateinit null object open ' +
      'operator out override package private protected public return sealed super suspend this throw true try ' +
      'typealias val var vararg when while'),
    line: ['//'], block: BLOCK, q: CQ, triple: '"', deco: 1, capTypes: 1,
  },
  swift: {
    kw: W('actor any as associatedtype async await break case catch class continue default defer deinit do else ' +
      'enum extension fallthrough false fileprivate final for func guard if import in init inout internal is lazy ' +
      'let mutating nil open operator override private protocol public repeat rethrows return self Self some ' +
      'static struct subscript super switch throw throws true try typealias var weak where while'),
    line: ['//'], block: BLOCK, q: CQ, triple: '"', deco: 1, hashWord: 1, capTypes: 1,
  },
  lua: {
    kw: W('and break do else elseif end false for function goto if in local nil not or repeat return then true until while'),
    line: ['--'], q: CQ, lua: 1,
  },
};

// Characters that may start a comment, string, directive, number or variable in each language;
// any other punctuation is plain and is taken as a run, which keeps long symbol runs cheap.
for (const L of Object.values(CFG)) {
  L.start = new Set([...L.line.map((o) => o[0]), ...(L.block || []).map((b) => b[0][0]), ...Object.keys(L.q), '.',
    ...(L.php ? '<?$' : ''), ...(L.ruby ? '@:' : ''), ...(L.deco ? '@' : ''), ...(L.cs ? '@$' : ''), ...(L.lua ? '[-' : ''),
    ...(L.rust ? "'#" : ''), ...(L.cpre || L.hashWord ? '#' : ''), ...(L.regex ? '/' : ''), ...(L.dollar ? '$' : '')]);
}

function quotedEnd(code, i, L) {
  const c = code[i];
  if (L.triple && L.triple.includes(c) && code[i + 1] === c && code[i + 2] === c) return findEnd(code, c + c + c, i + 3);
  return strEnd(code, i, L.q[c]);
}

// String after a prefix word (r"..", f'..', b"..", R"x(..)x", r#".."#); -1 when not a string.
function prefixedEnd(code, k, L, w) {
  const nx = code[k];
  if (L.rust && (w === 'r' || w === 'br') && (nx === '#' || nx === '"')) {
    let h = k;
    while (code[h] === '#') h++;
    return code[h] === '"' ? findEnd(code, '"' + code.slice(k, h), h + 1) : -1;
  }
  if (L.cppRaw && w.endsWith('R') && nx === '"') {
    let p = k + 1;
    while (p < k + 18 && p < code.length && code[p] !== '(' && code[p] !== '"' && code[p] !== '\n') p++;
    return code[p] === '(' ? findEnd(code, ')' + code.slice(k + 1, p) + '"', p + 1) : -1;
  }
  return L.q[nx] ? quotedEnd(code, k, L) : -1;
}

// Rust ' : a char literal ('a', '\n', '\u{1F600}') or a lifetime ('a, 'static).
function rustQuote(code, i) {
  const d = code[i + 1];
  if (d === '\\') {
    let k = i + 3;
    while (k < i + 12 && k < code.length && code[k] !== "'" && code[k] !== '\n') k++;
    if (code[k] === "'") return ['str', k + 1];
  } else if (d !== undefined && d !== '\n' && d !== "'") {
    const w = code.codePointAt(i + 1) > 0xffff ? 2 : 1;
    if (code[i + 1 + w] === "'") return ['str', i + 2 + w];
  }
  if (isIdStart(d)) return ['type', identEnd(code, i + 1)];
  return ['plain', i + 1];
}

// C preprocessor line, with backslash continuations, stopping before a comment.
function preEnd(code, k) {
  while (k < code.length && code[k] !== '\n') {
    if (code[k] === '/' && (code[k + 1] === '/' || code[k + 1] === '*')) break;
    if (code[k] === '\\' && code[k + 1] === '\n') k += 2;
    else if (code[k] === '\\' && code[k + 1] === '\r' && code[k + 2] === '\n') k += 3;
    else k++;
  }
  return k;
}

function numEnd(code, i, L) {
  const hex = code[i] === '0' && (code[i + 1] === 'x' || code[i + 1] === 'X');
  let k = i + 1;
  for (;;) {
    const ch = code[k];
    if (isAlpha(ch) || isDigit(ch) || ch === '_') k++;
    else if (ch === '.' && isDigit(code[k + 1])) k++;
    else if ((ch === '+' || ch === '-') && !hex && (code[k - 1] === 'e' || code[k - 1] === 'E')) k++;
    else if (ch === "'" && L.digitSep && isDigit(code[k + 1])) k++;
    else return k;
  }
}

function scanCode(code, L, push) {
  const n = code.length;
  let i = 0, bol = true, val = false, reOff = -1; // val: last token was a value (so `/` divides)
  const eol = (k) => { const e = code.indexOf('\n', k); return e < 0 ? n : e; };
  const emit = (t, end, isVal = val) => { push(t, end - i); i = end; val = isVal; };
  while (i < n) {
    const c = code[i], d = code[i + 1];
    if (c === '\n') { push('plain', c); i++; bol = true; continue; }
    if (isBlank(c)) { let k = i + 1; while (isBlank(code[k])) k++; emit('plain', k); continue; }
    const atBol = bol;
    bol = false;
    let j = -1;
    if (i === 0 && c === '#' && d === '!') { emit('pre', eol(0)); continue; }
    if (!L.start.has(c) && !isIdChar(c)) {
      let k = i + 1;
      while (k < n && !L.start.has(code[k]) && !isIdChar(code[k]) && !isBlank(code[k]) && code[k] !== '\n') k++;
      emit('plain', k, ')]}'.includes(code[k - 1])); continue;
    }
    // comments and directives
    if (L.lua && c === '-' && d === '-' && code[i + 2] === '[' && (j = longBracket(code, i + 2)) > 0) { emit('com', j); continue; }
    if (L.block) for (const [o, cl, bolOnly] of L.block) {
      if (code.startsWith(o, i) && (!bolOnly || atBol)) { j = findEnd(code, cl, i + o.length); break; }
    }
    if (j > 0) { emit('com', j); continue; }
    if (L.rustAttr && c === '#' && (d === '[' || (d === '!' && code[i + 2] === '['))) {
      emit('pre', bracketEnd(code, d === '[' ? i + 1 : i + 2, '[', ']'), false); continue;
    }
    if (L.cpre && atBol && c === '#') { emit('pre', preEnd(code, i + 1), false); continue; }
    if (L.hashWord && c === '#' && isIdStart(d)) { emit('pre', identEnd(code, i + 1), false); continue; }
    if (L.line.some((o) => code.startsWith(o, i))) { emit('com', eol(i)); continue; }
    if (L.php) {
      if (c === '<' && d === '?') { let k = i + 2; while (isAlpha(code[k]) || code[k] === '=') k++; emit('pre', k, false); continue; }
      if (c === '?' && d === '>') { emit('pre', i + 2, false); continue; }
      if (c === '$' && isIdStart(d)) { emit('var', identEnd(code, i + 1), true); continue; }
    }
    if (L.ruby) {
      const k = c === '@' && d === '@' ? i + 2 : i + 1;
      if (c === '@' && isIdStart(code[k])) { emit('var', identEnd(code, k), true); continue; }
      if (c === ':' && isIdStart(d) && code[i - 1] !== ':' && !isIdChar(code[i - 1])) { emit('str', identEnd(code, i + 1), true); continue; }
    }
    if (L.deco && c === '@' && isIdStart(d)) {
      let k = i + 1;
      while (isIdChar(code[k]) || (code[k] === '.' && isIdStart(code[k + 1]))) k++;
      emit('pre', k, false); continue;
    }
    // strings
    if (L.cs && (c === '@' || c === '$')) {
      let k = i;
      while (k < i + 2 && (code[k] === '@' || code[k] === '$')) k++;
      if (code[k] === '"') {
        if (!code.slice(i, k).includes('@')) { emit('str', strEnd(code, k, 1), true); continue; }
        let p = k + 1; // verbatim: no escapes, "" is a quote
        while (p < n && !(code[p] === '"' && code[p + 1] !== '"')) p += code[p] === '"' ? 2 : 1;
        emit('str', Math.min(p + 1, n), true); continue;
      }
    }
    if (L.lua && c === '[' && (j = longBracket(code, i)) > 0) { emit('str', j, true); continue; }
    if (L.rust && c === "'") { const [t, e] = rustQuote(code, i); emit(t, e, t !== 'plain'); continue; }
    if (L.q[c]) {
      j = quotedEnd(code, i, L);
      let t = 'str';
      if (L.keys) { let k = j; while (code[k] === ' ' || code[k] === '\t') k++; if (code[k] === ':') t = 'attr'; }
      emit(t, j, true); continue;
    }
    if (isDigit(c) || (c === '.' && isDigit(d))) { emit('num', numEnd(code, i, L), true); continue; }
    if (isIdStart(c) || (L.dollar && c === '$')) {
      let k = identEnd(code, i + 1, L.dollar);
      if (L.ruby && (code[k] === '?' || code[k] === '!') && code[k + 1] !== '=') k++;
      const w = code.slice(i, k), nx = code[k];
      if (L.prefix && L.prefix.has(L.prefixCi ? w.toLowerCase() : w) && (j = prefixedEnd(code, k, L, w)) > 0) {
        emit('str', j, true); continue;
      }
      const lw = L.ci ? w.toLowerCase() : w;
      if (L.kw.has(lw)) emit('kw', k, false);
      else if (L.ty && L.ty.has(lw)) emit('type', k, true);
      else if (nx === '(') emit('fn', k, true);
      else if (L.rust && nx === '!' && '([{'.includes(code[k + 1] || ' ')) emit('fn', k + 1, true);
      else if (L.capTypes && c >= 'A' && c <= 'Z' && w !== w.toUpperCase()) emit('type', k, true);
      else emit('plain', k, true);
      continue;
    }
    if (L.regex && c === '/' && !val && i > reOff) { // regex literal, only where a value is expected
      let k = i + 1, cls = false;
      for (; k < n && code[k] !== '\n'; k++) {
        const ch = code[k];
        if (ch === '\\') k++;
        else if (ch === '[') cls = true;
        else if (ch === ']') cls = false;
        else if (ch === '/' && !cls) break;
      }
      if (code[k] === '/') { k++; while (isAlpha(code[k])) k++; emit('str', k, true); continue; }
      reOff = k; // no regex can start before here: keeps the scan linear
    }
    emit('plain', i + 1, c === ')' || c === ']' || c === '}');
  }
}

// ---------- Bash ----------

const SH_KW = W('if then else elif fi for while until do done case esac in function select time');
const SH_BUILTIN = W('alias break cd continue declare echo eval exec exit export local printf pwd read readonly return ' +
  'set shift source test trap typeset unset wait');
const SH_SEP = ' \t\r\n;&|()<>`{}';

function dollarEnd(code, i) {
  const d = code[i + 1];
  if (d === '{') return bracketEnd(code, i + 1, '{', '}');
  if (d === "'") return strEnd(code, i + 1, 3);
  if (isIdStart(d)) return identEnd(code, i + 2);
  if (isDigit(d) || (d && '@*#?$!-'.includes(d))) return i + 2;
  return -1;
}

function heredocStart(code, i) {
  let k = i + 2;
  const strip = code[k] === '-';
  if (strip) k++;
  while (code[k] === ' ' || code[k] === '\t') k++;
  const opEnd = k, q = code[k] === "'" || code[k] === '"' ? code[k] : '';
  if (q) k++;
  const s = k;
  if (!isIdStart(code[s])) return null;
  k = identEnd(code, s);
  const delim = code.slice(s, k);
  if (q) { if (code[k] !== q) return null; k++; }
  return { opEnd, end: k, delim, strip };
}

function heredocEnd(code, i, h) {
  while (i < code.length) {
    let e = code.indexOf('\n', i);
    if (e < 0) e = code.length;
    let a = i, b = e;
    if (b > a && code[b - 1] === '\r') b--;
    if (h.strip) while (a < b && code[a] === '\t') a++;
    if (b - a === h.delim.length && code.startsWith(h.delim, a)) return e;
    i = e + 1;
  }
  return code.length;
}

function scanBash(code, push) {
  const n = code.length;
  let i = 0, here = [];
  const emit = (t, end) => { push(t, end - i); i = end; };
  const eol = (k) => { const e = code.indexOf('\n', k); return e < 0 ? n : e; };
  const wordStart = (k) => k === 0 || SH_SEP.includes(code[k - 1]);
  while (i < n) {
    const c = code[i], d = code[i + 1];
    if (c === '\n') {
      emit('plain', i + 1);
      here.forEach((h, x) => {
        if (x && code[i] === '\n') emit('plain', i + 1);
        emit('str', heredocEnd(code, i, h));
      });
      here = [];
      continue;
    }
    if (isBlank(c)) { let k = i + 1; while (isBlank(code[k])) k++; emit('plain', k); continue; }
    if (i === 0 && c === '#' && d === '!') { emit('pre', eol(0)); continue; }
    if (c === '#' && wordStart(i)) { emit('com', eol(i)); continue; }
    if (c === "'") { emit('str', findEnd(code, "'", i + 1)); continue; }
    if (c === '`') { emit('str', strEnd(code, i, 3)); continue; }
    if (c === '"') { // double quotes: $VAR inside stays a variable
      let k = i + 1, s = i;
      while (k < n && code[k] !== '"') {
        if (code[k] === '\\') { k += 2; continue; }
        const e = code[k] === '$' && code[k + 1] !== "'" ? dollarEnd(code, k) : -1;
        if (e > 0) { push('str', code.slice(s, k)); push('var', code.slice(k, e)); s = k = e; continue; }
        k++;
      }
      k = Math.min(n, k + 1);
      push('str', code.slice(s, k));
      i = k;
      continue;
    }
    if (c === '$') { const e = dollarEnd(code, i); if (e > 0) { emit(d === "'" ? 'str' : 'var', e); continue; } }
    if (c === '<' && d === '<' && code[i + 2] !== '<') {
      const h = heredocStart(code, i);
      if (h) { emit('plain', h.opEnd); emit('str', h.end); here.push(h); continue; }
    }
    if (isIdChar(c)) {
      const k = identEnd(code, i + 1), w = code.slice(i, k), nx = code[k];
      const ws = wordStart(i), we = k >= n || SH_SEP.includes(nx);
      let t = 'plain';
      if (/^\d+$/.test(w) && we) t = 'num';
      else if (ws && we && SH_KW.has(w)) t = 'kw';
      else if (ws && we && SH_BUILTIN.has(w)) t = 'fn';
      else if (ws && nx === '=' && isIdStart(c)) t = 'var';
      else if (ws && nx === '(' && code[k + 1] === ')') t = 'fn';
      emit(t, k);
      continue;
    }
    emit('plain', i + 1);
  }
}

// ---------- HTML / XML ----------

const RAW_END = { script: /<\/script/gi, style: /<\/style/gi };

function scanHtml(code, push) {
  const n = code.length;
  let i = 0;
  const emit = (t, end) => { push(t, end - i); i = end; };
  while (i < n) {
    const c = code[i], d = code[i + 1];
    if (c !== '<') { const e = code.indexOf('<', i); emit('plain', e < 0 ? n : e); continue; }
    if (code.startsWith('<!--', i)) { emit('com', findEnd(code, '-->', i + 4)); continue; }
    if (code.startsWith('<![CDATA[', i)) { emit('str', findEnd(code, ']]>', i + 9)); continue; }
    if (d === '!' || d === '?') { emit('pre', findEnd(code, '>', i + 2)); continue; }
    const closing = d === '/';
    if (!isAlpha(closing ? code[i + 2] : d)) { emit('plain', i + 1); continue; }
    emit('plain', i + (closing ? 2 : 1));
    let k = i;
    while (isIdChar(code[k]) || code[k] === '-' || code[k] === ':' || code[k] === '.') k++;
    const name = code.slice(i, k).toLowerCase();
    emit('tag', k);
    let afterEq = false, ended = false;
    while (i < n) {
      const ch = code[i];
      if (ch === '>') { emit('plain', i + 1); ended = true; break; }
      if (ch === '/' && code[i + 1] === '>') { emit('plain', i + 2); break; }
      if (ch === '<') break;
      if (isBlank(ch) || ch === '\n') { k = i + 1; while (isBlank(code[k]) || code[k] === '\n') k++; emit('plain', k); continue; }
      if (ch === '=') { emit('plain', i + 1); afterEq = true; continue; }
      if (ch === '"' || ch === "'") { emit('str', findEnd(code, ch, i + 1)); afterEq = false; continue; }
      k = i + 1;
      while (k < n && !' \t\r\n\f\v=>"\'<'.includes(code[k]) && !(code[k] === '/' && code[k + 1] === '>')) k++;
      emit(afterEq ? 'str' : 'attr', k);
      afterEq = false;
    }
    if (ended && !closing && RAW_END[name]) { // <script>/<style> bodies get their own colouring
      const re = RAW_END[name];
      re.lastIndex = i;
      const m = re.exec(code), e = m ? m.index : n;
      for (const tk of highlight(code.slice(i, e), name === 'script' ? 'javascript' : 'css')) push(tk.t, tk.v);
      i = e;
    }
  }
}

// ---------- CSS ----------

const CSS_NEST = W('media supports document layer container scope'); // at-rules whose blocks hold rules
const isCssStart = (c, d) => isIdStart(c) || (c === '-' && (isIdStart(d) || d === '-'));
const cssIdentEnd = (code, k) => { while (isIdChar(code[k]) || code[k] === '-') k++; return k; };

function scanCss(code, push) {
  const n = code.length, stack = [];
  let i = 0, at = '', value = false;
  const emit = (t, end) => { push(t, end - i); i = end; };
  while (i < n) {
    const c = code[i], d = code[i + 1];
    const decl = stack.length > 0 && stack[stack.length - 1], inValue = (decl && value) || at !== '';
    if (c === '/' && d === '*') { emit('com', findEnd(code, '*/', i + 2)); continue; }
    if (c === '"' || c === "'") { emit('str', strEnd(code, i, 1)); continue; }
    if (isBlank(c) || c === '\n') { let k = i + 1; while (isBlank(code[k]) || code[k] === '\n') k++; emit('plain', k); continue; }
    if (c === '{') { stack.push(!CSS_NEST.has(at)); at = ''; value = false; emit('plain', i + 1); continue; }
    if (c === '}' || c === ';') { if (c === '}') stack.pop(); at = ''; value = false; emit('plain', i + 1); continue; }
    if (c === '@' && isCssStart(d, code[i + 2])) { const k = cssIdentEnd(code, i + 1); at = code.slice(i + 1, k).toLowerCase(); emit('kw', k); continue; }
    if (c === '!' && code.startsWith('important', i + 1)) { emit('kw', i + 10); continue; }
    if (isDigit(c) || ((c === '.' || c === '-' || c === '+') && isDigit(d))) {
      let k = i + 1;
      while (isDigit(code[k]) || code[k] === '.') k++;
      while (isAlpha(code[k]) || code[k] === '%') k++;
      emit('num', k); continue;
    }
    if (c === '#' && inValue) { emit('num', identEnd(code, i + 1)); continue; }
    if ((c === '.' || c === '#') && !inValue && isCssStart(d, code[i + 2])) { emit('type', cssIdentEnd(code, i + 1)); continue; }
    if (c === ':') {
      if (decl && !value && !at) { value = true; emit('plain', i + 1); continue; }
      const k = d === ':' ? i + 2 : i + 1;
      if (!inValue && isCssStart(code[k], code[k + 1])) { emit('kw', cssIdentEnd(code, k)); continue; }
      emit('plain', i + 1); continue;
    }
    if (isCssStart(c, d)) {
      const k = cssIdentEnd(code, i);
      let t = 'plain';
      if (code[k] === '(') t = 'fn';
      else if ((decl && !value) || at) {
        let p = k;
        while (isBlank(code[p])) p++;
        t = code[p] === ':' ? 'attr' : at ? 'plain' : 'tag';
      } else if (!decl) t = 'tag';
      emit(t, k); continue;
    }
    emit('plain', i + 1);
  }
}

// ---------- YAML ----------

const YAML_KW = W('true false null yes no on off ~');
const YAML_NUM = /^[-+]?(\d[\d_]*(\.\d*)?([eE][-+]?\d+)?|\.\d+|0x[\da-f]+|0o[0-7]+|\.inf|\.nan)$/i;

function yamlKeyEnd(code, p, end) {
  const c = code[p];
  if (c === '"' || c === "'") {
    let k = p + 1;
    while (k < end && code[k] !== c) k += code[k] === '\\' && c === '"' ? 2 : 1;
    k++;
    return k < end && code[k] === ':' && (k + 1 === end || isBlank(code[k + 1])) ? k : -1;
  }
  if (p >= end || '[{&*!|>%@`#,?'.includes(c)) return -1;
  for (let k = p; k < end; k++) {
    if (code[k] === ':' && (k + 1 === end || isBlank(code[k + 1]))) return k;
    if (code[k] === '#' && isBlank(code[k - 1])) return -1;
  }
  return -1;
}

// One line, from the first non-blank char to `end` (before \r\n). Returns the block-scalar indent or -1.
function yamlLine(code, p, end, ind, push) {
  const emit = (t, k) => { push(t, k - p); p = k; };
  const blankRun = (k) => { while (k < end && isBlank(code[k])) k++; return k; };
  if (ind === 0 && (code.startsWith('---', p) || code.startsWith('...', p)) && (p + 3 === end || isBlank(code[p + 3]))) emit('pre', p + 3);
  else if (ind === 0 && code[p] === '%') emit('pre', end);
  while (p < end && code[p] === '-' && (p + 1 === end || isBlank(code[p + 1]))) emit('plain', blankRun(p + 1));
  const k = yamlKeyEnd(code, p, end);
  if (k > p) { emit('attr', k); emit('plain', k + 1); }
  let block = -1;
  while (p < end) {
    const c = code[p], pc = code[p - 1];
    if (isBlank(c)) { emit('plain', blankRun(p)); continue; }
    if (c === '#' && (pc === undefined || pc === '\n' || isBlank(pc))) { emit('com', end); continue; }
    if (c === '"' || c === "'") {
      let q = p + 1;
      while (q < end && code[q] !== c) q += code[q] === '\\' && c === '"' ? 2 : 1;
      emit('str', Math.min(q + 1, end)); continue;
    }
    if (c === '|' || c === '>') {
      let q = p + 1;
      while (q < end && '-+0123456789'.includes(code[q])) q++;
      const r = blankRun(q);
      if (r === end || code[r] === '#') { emit('kw', q); block = ind; continue; }
    }
    if (c === '&' || c === '*' || c === '!') {
      let q = p + 1;
      while (q < end && !isBlank(code[q])) q++;
      emit(c === '!' ? 'type' : 'var', q); continue;
    }
    let q = p + 1;
    while (q < end && !(code[q] === '#' && isBlank(code[q - 1]))) q++;
    while (q > p + 1 && isBlank(code[q - 1])) q--;
    const w = code.slice(p, q);
    emit(YAML_NUM.test(w) ? 'num' : YAML_KW.has(w.toLowerCase()) ? 'kw' : 'plain', q);
  }
  return block;
}

function scanYaml(code, push) {
  const n = code.length;
  let i = 0, block = -1;
  while (i < n) {
    let e = code.indexOf('\n', i);
    if (e < 0) e = n;
    let end = e;
    if (end > i && code[end - 1] === '\r') end--;
    let p = i;
    while (p < end && (code[p] === ' ' || code[p] === '\t')) p++;
    if (block >= 0 && (p === end || p - i > block)) push('str', code.slice(i, end));
    else { push('plain', code.slice(i, p)); block = yamlLine(code, p, end, p - i, push); }
    push('plain', code.slice(end, e + 1));
    i = e + 1;
  }
}

// ---------- Diff ----------

const DIFF_META = ['@@', 'diff ', 'index ', 'new file', 'deleted file', 'similarity ', 'rename ', 'old mode',
  'new mode', 'Binary files', '\\ No newline'];

function scanDiff(code, push) {
  const n = code.length;
  for (let i = 0; i < n;) {
    let e = code.indexOf('\n', i);
    e = e < 0 ? n : e + 1;
    const c = code[i], c3 = code[i + 3];
    let t = 'plain';
    if (((code.startsWith('+++', i) || code.startsWith('---', i)) && (c3 === undefined || isBlank(c3) || c3 === '\n')) ||
      DIFF_META.some((m) => code.startsWith(m, i))) t = 'meta';
    else if (c === '+' || c === '>') t = 'add';
    else if (c === '-' || c === '<') t = 'del';
    push(t, code.slice(i, e));
    i = e;
  }
}

// ---------- Markdown (headings, fences, code spans, emphasis markers) ----------

function mdInline(code, i, e, push) {
  let p = i, k = i, noTick = false;
  while (code[k] === ' ') k++;
  let m = k;
  while (isDigit(code[m])) m++;
  if (m > k && (code[m] === '.' || code[m] === ')')) m++;
  else m = '-*+'.includes(code[k] || ' ') ? k + 1 : k;
  if (m > k && (code[m] === ' ' || code[m] === '\t')) { push('plain', code.slice(i, k)); push('kw', code.slice(k, m)); p = m; }
  while (p < e) {
    const c = code[p];
    if (c === '`' && !noTick) {
      let q = p + 1;
      while (q < e && code[q] !== '`' && code[q] !== '\n') q++;
      if (code[q] === '`') { push('str', code.slice(p, q + 1)); p = q + 1; continue; }
      noTick = true; // no closing backtick on this line: stop looking
    }
    if (c === '*' || c === '_') {
      let q = p + 1;
      while (code[q] === c) q++;
      const inWord = c === '_' && isIdChar(code[p - 1]) && isIdChar(code[q]);
      push(inWord ? 'plain' : 'kw', code.slice(p, q)); p = q; continue;
    }
    let q = p + 1;
    if (c === '\\') q = Math.min(e, p + 2);
    while (q < e && !'`*_\\'.includes(code[q])) q++;
    push('plain', code.slice(p, q)); p = q;
  }
}

function scanMarkdown(code, push) {
  const n = code.length;
  let fence = '';
  for (let i = 0; i < n;) {
    let e = code.indexOf('\n', i);
    e = e < 0 ? n : e + 1;
    let p = i;
    while (p < e && code[p] === ' ') p++;
    const isFence = code.startsWith('```', p) || code.startsWith('~~~', p);
    let h = p;
    while (code[h] === '#') h++;
    if (fence) {
      const closes = isFence && code.startsWith(fence, p);
      push(closes ? 'pre' : 'str', code.slice(i, e));
      if (closes) fence = '';
    } else if (isFence) { fence = code.slice(p, p + 3); push('pre', code.slice(i, e)); }
    else if (h > p && h - p <= 6 && (h === e || ' \t\r\n'.includes(code[h]))) push('kw', code.slice(i, e));
    else if (code[p] === '>') push('com', code.slice(i, e));
    else mdInline(code, i, e, push);
    i = e;
  }
}

// ---------- entry points ----------

const SCANNERS = {
  plaintext: (code, push) => push('plain', code),
  bash: scanBash, html: scanHtml, css: scanCss, yaml: scanYaml, diff: scanDiff, markdown: scanMarkdown,
};

export function highlight(code, lang) {
  code = code == null ? '' : String(code);
  const id = langById(lang).id, spans = [];
  let pos = 0;
  // Scanners push consecutive pieces of the input in order (as a string or a length),
  // so a token is just [start, end) and is sliced once at the end.
  const push = (t, v) => {
    const len = typeof v === 'number' ? v : v.length;
    if (len <= 0) return;
    const last = spans[spans.length - 1];
    if (last && last.t === t) last.e += len;
    else spans.push({ t, s: pos, e: pos + len });
    pos += len;
  };
  try {
    if (SCANNERS[id]) SCANNERS[id](code, push);
    else scanCode(code, CFG[id], push);
    if (pos !== code.length) throw new Error('highlight: lost characters');
  } catch {
    return code ? [{ t: 'plain', v: code }] : []; // never fail the message view
  }
  return spans.map((x) => ({ t: x.t, v: code.slice(x.s, x.e) }));
}

// detectLang: cheap weighted hints on the first 4000 characters; 'plaintext' unless one language
// clearly wins. Every regex is line-bounded with no nested quantifiers.
const RULES = [
  ['c', /^\s*#\s*include\s*[<"]/m, 3], ['c', /\bint\s+main\s*\(|\b(printf|malloc|sizeof)\s*\(/, 1],
  ['cpp', /^\s*#\s*include\s*[<"]/m, 3], ['cpp', /\bstd::|\bcout\s*<<|\bnamespace\s+\w+\s*\{|\btemplate\s*</, 3],
  ['go', /^package\s+\w+[ \t]*$/m, 3], ['go', /\bfmt\.\w+\(/, 2], ['go', /:=/, 1],
  ['go', /\bfunc\s+(\(\w+\s+\*?\w+\)\s*)?\w+\(/, 1],
  ['rust', /\bfn\s+\w+\s*[<(]/, 2], ['rust', /\blet\s+mut\b/, 3], ['rust', /\b(println|format|vec|panic)!/, 2],
  ['rust', /\bimpl\b|\bpub\s+fn\b|\buse\s+std::/, 2],
  ['python', /^[ \t]*def\s+\w+\s*\([^\n]*:[ \t]*$/m, 3], ['python', /^[ \t]*(from\s+[\w.]+\s+)?import\s+[\w.]+(\s+as\s+\w+)?[ \t]*$/m, 2],
  ['python', /^[ \t]*(elif\b|except\b|class\s+\w+(\([^)\n]*\))?:)/m, 2], ['python', /\bself\.\w|__name__|\bprint\(f?["']/, 1],
  ['java', /\bSystem\.out\.|^[ \t]*import\s+java\./m, 3], ['java', /\bpublic\s+(static\s+)?(final\s+)?(class|void|interface)\b/, 2],
  ['csharp', /^[ \t]*using\s+System|\bConsole\.Write/m, 3], ['csharp', /\{\s*get;|\bvar\s+\w+\s*=\s*new\b/, 1],
  ['kotlin', /\bfun\s+\w+\s*\(/, 3], ['kotlin', /\bval\s+\w+(\s*:\s*\w+)?\s*=/, 2],
  ['swift', /^[ \t]*import\s+(UIKit|SwiftUI|Foundation|Cocoa)\b/m, 3],
  ['swift', /\bfunc\s+\w+\s*\([^)\n]*\)\s*(->\s*\w+\s*)?\{/, 2], ['swift', /\bguard\s+let\b|\bif\s+let\b/, 2],
  ['javascript', /\bconsole\.\w+\(|\bdocument\.|\bwindow\./, 3],
  ['javascript', /^[ \t]*(import\s[^\n]*from\s+['"]|export\s+(default|const|function|class)\b)|\brequire\(['"]/m, 3],
  ['javascript', /\bconst\s+[\w$]+\s*=/, 2], ['javascript', /\bfunction\s*[\w$]*\s*\(/, 2],
  ['javascript', /\blet\s+[\w$]+\s*=|=>|===|!==/, 1],
  ['ruby', /^[ \t]*def\s+\w+[?!]?(\([^)\n]*\))?[ \t]*$/m, 2], ['ruby', /^[ \t]*end[ \t]*$/m, 1],
  ['ruby', /\bputs\s|\bdo\s*\|\w+|\.each\b|\battr_accessor\b/, 2], ['ruby', /^[ \t]*require\s+['"]/m, 2],
  ['lua', /\blocal\s+(function\s+)?\w+/, 3], ['lua', /\belseif\b|~=/, 1], ['lua', /^[ \t]*end[ \t]*$/m, 1],
  ['php', /\bfunction\s+\w+\s*\([^)\n]*\$/, 3], ['php', /\$\w+\s*=|->\w+\(/, 1],
  ['bash', /^[ \t]*(sudo|apt|apt-get|echo|export|git|npm|npx|yarn|pnpm|curl|wget|mkdir|rm|cp|mv|chmod|chown|docker|pip|pip3|brew|grep|sed|awk|tar|ssh|systemctl|cargo|kubectl|cd|ls)\s+\S/m, 2],
  ['bash', /^[ \t]*\$\s+\w/m, 2], ['bash', /^[ \t]*(if\s+\[|fi[ \t]*$|done[ \t]*$|esac[ \t]*$)/m, 3],
  ['bash', /\$\{\w|\$[A-Z_]{2,}|&&|\|\s*(grep|sort|head|tail|wc|xargs)\b/, 1],
  ['sql', /^[ \t]*(SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+(TABLE|INDEX|VIEW|UNIQUE)|ALTER\s+TABLE|DROP\s+TABLE)\b/m, 3],
  ['sql', /^[ \t]*(select|insert\s+into|update\s+\w+\s+set|delete\s+from|create\s+table|alter\s+table)\b/im, 1],
  ['sql', /\bselect\s+(\*|[\w.]+\s*,)/i, 2], ['sql', /\b(FROM|WHERE|JOIN|ORDER BY|GROUP BY)\b/, 1],
  ['css', /^[ \t]*[.#][\w-]+[^\n{]*\{/m, 2], ['css', /@media\b|@import\s+url|@keyframes|!important|\b\d+(px|rem|em|vh|vw)\b/, 2],
  ['css', /^[ \t]*[\w-][\w \t.#:>,*-]*\{[ \t]*$/m, 1], ['css', /^[ \t]*-{0,2}[a-z][\w-]*\s*:\s*[^;{}\n]+;[ \t]*$/m, 1],
  ['html', /<\/[a-zA-Z][\w-]*>/, 2], ['html', /<(div|span|p|a|img|br|ul|li|table|form|input|button|head|body|html)\b[^<>\n]*>/i, 2],
  ['markdown', /^```/m, 3], ['markdown', /\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:[^)\n]+\)/, 2],
  ['markdown', /^#{1,6}\s+\S/m, 1], ['markdown', /^[ \t]*[-*+]\s+\S/m, 1], ['markdown', /^>\s/m, 1],
  ['yaml', /^---[ \t]*$/m, 1],
];

const SHEBANG = [['python', /python/], ['javascript', /\b(node|deno|bun)\b/], ['ruby', /ruby/], ['php', /php/], ['lua', /lua/]];

export function detectLang(code) {
  const full = code == null ? '' : String(code);
  const s = full.slice(0, 4000), t = s.trim();
  if (!t) return 'plaintext';
  if (t.startsWith('#!')) {
    const first = t.split('\n', 1)[0];
    for (const [id, re] of SHEBANG) if (re.test(first)) return id;
    return 'bash';
  }
  if (t.startsWith('<?php')) return 'php';
  if (/^(diff --git |@@ -\d+(,\d+)? \+\d+|--- [^\n]*\n\+\+\+ )/m.test(s)) return 'diff';
  if (t[0] === '{' || t[0] === '[') {
    if (full.length <= 100000) { try { JSON.parse(full); return 'json'; } catch { /* not strict JSON */ } }
    if (/^[{[]\s*"[^"\n]*"\s*:/.test(t)) return 'json';
  }
  if (/^<(!doctype|!--|\?xml|[a-z][\w:-]*[\s>/])/i.test(t)) return 'html';
  const score = {};
  for (const [id, re, w] of RULES) if (re.test(s)) score[id] = (score[id] || 0) + w;
  const lines = s.split('\n').filter((l) => l.trim() && !/^\s*#/.test(l));
  const keys = lines.filter((l) => /^\s*(- )?[\w"'.-][\w"' .-]*:(\s|$)/.test(l)).length;
  if (keys >= 2 && keys >= lines.length * 0.6 && !lines.some((l) => /[;{}(=][ \t\r]*$/.test(l))) score.yaml = (score.yaml || 0) + 3;
  let best = 'plaintext', top = 1;
  for (const [id, v] of Object.entries(score)) if (v > top) { best = id; top = v; }
  return best;
}
