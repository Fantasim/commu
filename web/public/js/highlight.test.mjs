// Run: cd web/public/js && node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LANGS, langById, detectLang, highlight } from './highlight.js';

const TYPES = new Set(['kw', 'type', 'str', 'com', 'num', 'fn', 'pre', 'var', 'tag', 'attr', 'add', 'del', 'meta', 'op', 'plain']);
const IDS = LANGS.map((l) => l.id);

// Checks every structural promise of a token list: lossless, no empty v, merged, known types.
function check(code, lang) {
  const toks = highlight(code, lang);
  assert.equal(toks.map((t) => t.v).join(''), code, `lossless ${lang}: ${JSON.stringify(code.slice(0, 80))}`);
  for (let k = 0; k < toks.length; k++) {
    assert.ok(typeof toks[k].v === 'string' && toks[k].v.length > 0, `empty token in ${lang}`);
    assert.ok(TYPES.has(toks[k].t), `unknown type ${toks[k].t}`);
    if (k) assert.notEqual(toks[k].t, toks[k - 1].t, `unmerged ${toks[k].t} in ${lang}`);
  }
  return toks;
}

// Token types overlapping the first occurrence of `sub` (searched from `from`).
function typesOf(code, lang, sub, from = 0) {
  const at = code.indexOf(sub, from);
  assert.ok(at >= 0, `${sub} not in sample`);
  const set = new Set();
  let pos = 0;
  for (const t of check(code, lang)) {
    const end = pos + t.v.length;
    if (end > at && pos < at + sub.length) set.add(t.t);
    pos = end;
  }
  return [...set];
}
const is = (code, lang, sub, type, from) =>
  assert.deepEqual(typesOf(code, lang, sub, from), [type], `${lang}: ${JSON.stringify(sub)} in ${JSON.stringify(code)}`);
const isNot = (code, lang, sub, type) =>
  assert.ok(!typesOf(code, lang, sub).includes(type), `${lang}: ${JSON.stringify(sub)} should not be ${type}`);

const SAMPLES = {
  plaintext: 'Hello Mary,\r\nsee you on Sunday 😀\n',
  bash: '#!/bin/bash\n# install\nexport X=1\necho "$HOME and ${#arr[@]}" a#b\ncat <<EOF\nbody $X\nEOF\nif [ -f x ]; then ls; fi\n',
  c: '#include <stdio.h>\n// line\n/* block */\nint main(void) { printf("hi\\n"); return 0; }\n',
  cpp: '#include <iostream>\nauto s = R"x(raw ")x";\nint n = 1\'000\'000;\nstd::cout << s;\n',
  csharp: 'using System;\nvar p = @"C:\\path""q";\nConsole.WriteLine($"hi {p}");\n',
  java: '@Override\npublic static void main(String[] args) { System.out.println("x"); }\n',
  javascript: 'const re = /a\\/b[/]/g; let s = `t ${x} `;\nconst d = a / b / c; // c\nfoo(1.5e3);\n',
  python: '#!/usr/bin/env python3\n@decorator\ndef f(x):\n    """doc"""\n    return r\'\\d\' + f"{x}"  # c\n',
  go: 'package main\nimport "fmt"\nfunc main() { s := `raw\nline`; fmt.Println(s, \'r\') }\n',
  rust: '#[derive(Debug)]\nfn f<\'a>(x: &\'a str) -> char { let c = \'x\'; println!("{}", r#"raw"#); \'\\n\' }\n',
  php: '<?php\n$x = "hi"; # c\nfunction f($a) { return $a; }\n?>\n',
  ruby: 'require "x"\ndef ok?(a)\n  @n = :sym\n  a.each do |v| puts v end\nend\n=begin\nblock\n=end\n',
  sql: 'SELECT id, name FROM users WHERE x = \'a\' -- c\nselect count(*) from t;\n',
  json: '{\n  "name": "Mary",\n  "age": 81,\n  "ok": true\n}\n',
  yaml: '# conf\nname: Mary\nage: 81\nlist:\n  - "a"\n  - b # c\ntext: |\n  long\n  block\nend: true\n',
  html: '<!DOCTYPE html>\n<!-- c -->\n<div class="a" data-x=1 hidden>Hi &amp; bye</div>\n<script>const a = "<b>";</script>\n<style>p { color: red; }</style>\n',
  css: '/* c */\n@media (max-width: 600px) {\n  .btn:hover, #id > p { color: #fff; margin: 0 1.5rem !important; }\n}\n',
  diff: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n',
  markdown: '# Title\nSome `code` and **bold** and snake_case_name.\n- item\n```js\nlet x = 1;\n```\n> quote\n',
  kotlin: '@JvmStatic\nfun main() { val s: String = """raw\n""" ; println(s) }\n',
  swift: '@objc\nimport Foundation\nfunc f(x: Int) -> Int { guard let y = x else { return 0 }; #if DEBUG\n return y }\n',
  lua: '-- c\n--[[ block ]]\nlocal s = [[long\nstring]]\nlocal function f(a) if a ~= nil then return a end end\n',
};

test('LANGS has every required language and langById resolves aliases case-insensitively', () => {
  for (const id of ['plaintext', 'bash', 'c', 'cpp', 'csharp', 'java', 'javascript', 'python', 'go', 'rust', 'php',
    'ruby', 'sql', 'json', 'yaml', 'html', 'css', 'diff', 'markdown', 'kotlin', 'swift', 'lua']) {
    assert.equal(langById(id).id, id);
    assert.ok(SAMPLES[id], `sample for ${id}`);
  }
  for (const [alias, id] of [['sh', 'bash'], ['ZSH', 'bash'], ['js', 'javascript'], [' TS ', 'javascript'], ['typescript', 'javascript'],
    ['jsx', 'javascript'], ['py', 'python'], ['golang', 'go'], ['rs', 'rust'], ['rb', 'ruby'], ['yml', 'yaml'], ['xml', 'html'],
    ['svg', 'html'], ['patch', 'diff'], ['md', 'markdown'], ['Shell', 'bash']]) {
    assert.equal(langById(alias).id, id, alias);
  }
  for (const bad of ['cobol', '', null, undefined, 42, {}]) assert.equal(langById(bad).id, 'plaintext');
  for (const l of LANGS) assert.ok(l.label && Array.isArray(l.aliases));
});

test('unknown language is plain text; empty input gives no tokens', () => {
  assert.deepEqual(highlight('int x = 1; // y', 'cobol'), [{ t: 'plain', v: 'int x = 1; // y' }]);
  assert.deepEqual(highlight('a\nb', 'plaintext'), [{ t: 'plain', v: 'a\nb' }]);
  for (const id of IDS) { assert.deepEqual(highlight('', id), []); assert.deepEqual(highlight(null, id), []); }
});

test('samples are lossless, merged and use known types in every language', () => {
  for (const id of IDS) for (const code of Object.values(SAMPLES)) check(code, id);
});

test('random fragments are lossless in every language (fuzz)', () => {
  const parts = ['"', "'", '`', '/', '*', '#', '<', '>', '-', '+', '@', '$', '{', '}', '[', ']', '(', ')', '\\', '\n',
    '\r\n', '\t', ' ', ':', ';', '=', '!', '?', '.', '%', '|', '&', 'a', 'Z', '_', '0', '9', 'x', 'é', '日本', '😀',
    '<!--', '-->', '/*', '*/', '"""', "'''", '${', '#!', '<<EOF\n', 'EOF', '```', '---', '+++', '@@', 'def', 'if',
    'R"x(', ')x"', 'r#"', '"#', '[[', ']]', '--[[', '=begin', '#include', 'select', '<script>', '</script>', '<style>',
    "'a", '\\u{1F600}', '- k: ', '|\n', '<a ', '1e+5', '0x1F', '\uD83D'];
  let seed = 12345;
  const rnd = (m) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % m; };
  for (const id of IDS) {
    for (let r = 0; r < 300; r++) {
      let s = '';
      for (let k = rnd(60); k > 0; k--) s += parts[rnd(parts.length)];
      check(s, id);
    }
  }
});

test('unterminated strings and comments run to the end without throwing', () => {
  for (const id of IDS) {
    for (const s of ['"abc', "'abc", '`abc', '/* abc', '<!-- abc', '"""abc', "r#\"abc", '--[[ abc', '${abc', '<a b="c',
      '#[abc', 'x = "abc\ny = 2', '<<EOF\nabc']) check(s, id);
  }
  is('x = "abc\ny = 2', 'javascript', 'y', 'plain'); // single-line strings stop at the end of the line
  is('/* abc\ndef', 'c', 'def', 'com');
  is('s = """abc\ndef', 'python', 'def', 'str');
});

test('hostile 200 000-character inputs highlight fast in every language', () => {
  const hostile = [
    '"'.repeat(1e5), "'".repeat(2e5), '`'.repeat(2e5), '/*'.repeat(1e5), '<'.repeat(2e5), 'a'.repeat(2e5),
    '('.repeat(1e5) + ')'.repeat(1e5), '{'.repeat(1e5) + '}'.repeat(1e5), '['.repeat(2e5), '#['.repeat(1e5),
    '${'.repeat(1e5), '<a'.repeat(1e5), '/[/'.repeat(66667), '(/'.repeat(1e5), 'a\n'.repeat(1e5), '- a: '.repeat(4e4),
    '\\'.repeat(2e5), 'R"('.repeat(66667), '<<a\n'.repeat(5e4), '"\\'.repeat(1e5), '`a'.repeat(1e5), "'a".repeat(1e5),
    '[='.repeat(1e5), '#'.repeat(2e5), '*_'.repeat(1e5), '😀'.repeat(1e5), ' '.repeat(2e5), 'a: '.repeat(66667),
    '"a":'.repeat(5e4), '@'.repeat(2e5), '$'.repeat(2e5), '-'.repeat(2e5), '.5'.repeat(1e5), "r#".repeat(1e5),
    '<!'.repeat(1e5), '``'.repeat(1e5) + 'x', '0x'.repeat(1e5),
  ];
  let worst = 0, worstWhat = '';
  for (const id of IDS) {
    for (const s of hostile) {
      const t0 = performance.now();
      const toks = highlight(s, id);
      const ms = performance.now() - t0;
      if (ms > worst) { worst = ms; worstWhat = `${id} ${JSON.stringify(s.slice(0, 6))}`; }
      assert.ok(ms < 1000, `${id} took ${ms.toFixed(0)}ms on ${JSON.stringify(s.slice(0, 6))}`);
      assert.equal(toks.map((t) => t.v).join(''), s);
    }
  }
  for (const s of hostile) {
    const t0 = performance.now();
    detectLang(s);
    assert.ok(performance.now() - t0 < 200, `detectLang slow on ${JSON.stringify(s.slice(0, 6))}`);
  }
  assert.ok(worst < 1000, `worst ${worst.toFixed(0)}ms (${worstWhat})`);
});

test('C and C++', () => {
  const c = SAMPLES.c;
  is(c, 'c', '#include <stdio.h>', 'pre');
  is(c, 'c', '// line', 'com');
  is(c, 'c', '/* block */', 'com');
  is(c, 'c', 'int', 'type');
  is(c, 'c', 'return', 'kw');
  is(c, 'c', 'printf', 'fn');
  is(c, 'c', '"hi\\n"', 'str');
  is(c, 'c', '0', 'num');
  is('#define X 1 // note', 'c', '// note', 'com');
  is('#define LONG a \\\n  b\nint y;', 'c', 'b', 'pre');
  is('a = b # c;', 'c', '#', 'plain'); // # only starts a directive at the start of a line
  is(SAMPLES.cpp, 'cpp', 'R"x(raw ")x"', 'str');
  is(SAMPLES.cpp, 'cpp', "1'000'000", 'num');
  is(SAMPLES.cpp, 'cpp', 'auto', 'kw');
  is("char c = 'a'; int d;", 'c', "'a'", 'str');
  is("char c = 'a'; int d;", 'c', 'd', 'plain');
});

test('Python', () => {
  const p = SAMPLES.python;
  is(p, 'python', '#!/usr/bin/env python3', 'pre');
  is(p, 'python', '@decorator', 'pre');
  is(p, 'python', 'def', 'kw');
  is(p, 'python', '"""doc"""', 'str');
  is("x = '''doc\nmore''' + 1", 'python', "'''doc\nmore'''", 'str');
  is(p, 'python', "r'\\d'", 'str');
  is(p, 'python', 'f"{x}"', 'str');
  is(p, 'python', '# c', 'com');
  is('print(len(x))', 'python', 'print', 'fn');
  is('if x is None: pass', 'python', 'None', 'kw');
});

test('Bash', () => {
  const b = SAMPLES.bash;
  is(b, 'bash', '#!/bin/bash', 'pre');
  is(b, 'bash', '# install', 'com');
  assert.ok(['kw', 'fn'].includes(typesOf(b, 'bash', 'echo')[0]));
  is(b, 'bash', '$HOME', 'var');
  is(b, 'bash', '"', 'str', b.indexOf('echo'));
  is(b, 'bash', '${#arr[@]}', 'var');
  isNot(b, 'bash', 'a#b', 'com');
  is(b, 'bash', 'X', 'var', b.indexOf('export'));
  is(b, 'bash', 'body', 'str');
  is(b, 'bash', 'if', 'kw', b.indexOf('if ['));
  is(b, 'bash', 'fi', 'kw', b.indexOf('fi\n'));
  is("echo 'it''s'", 'bash', "'it'", 'str');
  is('cd /tmp/if', 'bash', 'if', 'plain');
  is('x=$(ls) # tail', 'bash', '# tail', 'com');
  is('cat <<-"END"\n\tq $x\n\tEND\necho done', 'bash', 'echo', 'fn'); // the heredoc ended
  is('cat <<-"END"\n\tq $x\n\tEND\necho done', 'bash', 'q $x', 'str');
});

test('JavaScript / TypeScript', () => {
  const j = SAMPLES.javascript;
  is(j, 'javascript', '`t ${x} `', 'str');
  is(j, 'javascript', '/a\\/b[/]/g', 'str');
  is(j, 'javascript', 'a / b / c', 'plain'); // division, not a regex
  is(j, 'javascript', '// c', 'com');
  is(j, 'javascript', 'foo', 'fn');
  is(j, 'javascript', '1.5e3', 'num');
  is(j, 'ts', 'const', 'kw');
  is('let n: number = 1', 'ts', 'number', 'type');
  is('@Component({})\nclass A {}', 'typescript', '@Component', 'pre');
  is('const $el = 1', 'js', '$el', 'plain');
});

test('Go, Rust, Java, C#, Kotlin, Swift', () => {
  is(SAMPLES.go, 'go', '`raw\nline`', 'str');
  is(SAMPLES.go, 'go', 'func', 'kw');
  is(SAMPLES.go, 'go', "'r'", 'str');
  const r = SAMPLES.rust;
  is(r, 'rust', '#[derive(Debug)]', 'pre');
  is(r, 'rust', "'a", 'type');
  is(r, 'rust', 'str', 'type', r.indexOf("&'a str"));
  is(r, 'rust', 'char', 'type');
  is(r, 'rust', "'x'", 'str');
  is(r, 'rust', 'println!', 'fn');
  is(r, 'rust', 'r#"raw"#', 'str');
  is(r, 'rust', "'\\n'", 'str');
  is("fn f<'a>(x: &'a str) {}", 'rust', '{}', 'plain'); // lifetimes do not swallow the line
  is(SAMPLES.java, 'java', '@Override', 'pre');
  is(SAMPLES.java, 'java', 'String', 'type');
  is(SAMPLES.java, 'java', 'void', 'type');
  is(SAMPLES.csharp, 'csharp', '@"C:\\path""q"', 'str');
  is(SAMPLES.csharp, 'csharp', '$"hi {p}"', 'str');
  is(SAMPLES.kotlin, 'kotlin', '"""raw\n"""', 'str');
  is(SAMPLES.kotlin, 'kotlin', 'fun', 'kw');
  is(SAMPLES.swift, 'swift', 'guard', 'kw');
  is(SAMPLES.swift, 'swift', '#if', 'pre');
  is(SAMPLES.swift, 'swift', '@objc', 'pre');
});

test('PHP, Ruby, Lua, SQL', () => {
  is(SAMPLES.php, 'php', '<?php', 'pre');
  is(SAMPLES.php, 'php', '$x', 'var');
  is(SAMPLES.php, 'php', '# c', 'com');
  is(SAMPLES.php, 'php', 'function', 'kw');
  is(SAMPLES.ruby, 'ruby', 'ok?', 'fn');
  is('x = a.empty? ? 1 : 2', 'ruby', 'empty?', 'plain');
  is(SAMPLES.ruby, 'ruby', '@n', 'var');
  is(SAMPLES.ruby, 'ruby', ':sym', 'str');
  is(SAMPLES.ruby, 'ruby', 'block', 'com');
  is(SAMPLES.ruby, 'ruby', 'def', 'kw');
  is(SAMPLES.lua, 'lua', '--[[ block ]]', 'com');
  is(SAMPLES.lua, 'lua', '[[long\nstring]]', 'str');
  is(SAMPLES.lua, 'lua', 'local', 'kw');
  is(SAMPLES.lua, 'lua', '-- c', 'com');
  const q = SAMPLES.sql;
  is(q, 'sql', 'SELECT', 'kw');
  is(q, 'sql', 'select', 'kw');
  is(q, 'sql', 'from', 'kw');
  is(q, 'sql', "'a'", 'str');
  is(q, 'sql', '-- c', 'com');
  is(q, 'sql', 'count', 'fn');
  is('Create Table t (id INTEGER)', 'sql', 'INTEGER', 'type');
});

test('JSON, YAML', () => {
  const j = SAMPLES.json;
  is(j, 'json', '"name"', 'attr');
  is(j, 'json', '"Mary"', 'str');
  is(j, 'json', '81', 'num');
  is(j, 'json', 'true', 'kw');
  is('{"a" : "b"}', 'json', '"a"', 'attr');
  const y = SAMPLES.yaml;
  is(y, 'yaml', '# conf', 'com');
  is(y, 'yaml', 'name', 'attr');
  is(y, 'yaml', 'Mary', 'plain');
  is(y, 'yaml', '81', 'num');
  is(y, 'yaml', '"a"', 'str');
  is(y, 'yaml', '# c', 'com');
  is(y, 'yaml', '  long', 'str');
  is(y, 'yaml', '  block', 'str');
  is(y, 'yaml', 'end', 'attr');
  is(y, 'yaml', 'true', 'kw');
  is('url: http://x.y/#frag', 'yaml', 'http://x.y/#frag', 'plain');
  is('- name: a\n  "key two": b', 'yaml', '"key two"', 'attr');
});

test('HTML, CSS', () => {
  const h = SAMPLES.html;
  is(h, 'html', 'div', 'tag');
  is(h, 'html', 'class', 'attr');
  is(h, 'html', '"a"', 'str');
  is(h, 'html', 'data-x', 'attr');
  is(h, 'html', '1', 'str');
  is(h, 'html', '<!-- c -->', 'com');
  is(h, 'html', '<!DOCTYPE html>', 'pre');
  is(h, 'html', 'Hi &amp; bye', 'plain');
  is(h, 'html', 'const', 'kw'); // script body is JavaScript
  is(h, 'html', '"<b>"', 'str');
  is(h, 'html', 'color', 'attr'); // style body is CSS
  is('<a href="x">y</a>', 'xml', 'a', 'tag', 7);
  const c = SAMPLES.css;
  is(c, 'css', '/* c */', 'com');
  is(c, 'css', '@media', 'kw');
  is(c, 'css', 'max-width', 'attr');
  is(c, 'css', '600px', 'num');
  is(c, 'css', '.btn', 'type');
  is(c, 'css', ':hover', 'kw');
  is(c, 'css', 'p', 'tag', c.indexOf('> p'));
  is(c, 'css', 'color', 'attr');
  is(c, 'css', '#fff', 'num');
  is(c, 'css', '1.5rem', 'num');
  is(c, 'css', '!important', 'kw');
  is('a { color: red; }', 'css', 'color', 'attr');
  is('a { color: red; }', 'css', 'red', 'plain');
  is('a { background: url(x.png) }', 'css', 'url', 'fn');
});

test('Diff, Markdown', () => {
  const d = SAMPLES.diff;
  is(d, 'diff', 'diff --git a/x b/x\n', 'meta');
  is(d, 'diff', '--- a/x', 'meta');
  is(d, 'diff', '+++ b/x', 'meta');
  is(d, 'diff', '@@ -1,2 +1,2 @@', 'meta');
  is(d, 'diff', '-old', 'del');
  is(d, 'diff', '+new', 'add');
  is(d, 'diff', ' ctx', 'plain');
  is('--old dashes\n', 'diff', '--old', 'del');
  const m = SAMPLES.markdown;
  is(m, 'markdown', '# Title', 'kw');
  is(m, 'markdown', '`code`', 'str');
  is(m, 'markdown', '**', 'kw');
  is(m, 'markdown', 'snake_case_name', 'plain');
  is(m, 'markdown', '-', 'kw', m.indexOf('- item'));
  is(m, 'markdown', 'let x = 1;', 'str');
  is(m, 'markdown', '> quote', 'com');
  is('#hashtag not a heading', 'markdown', '#hashtag', 'plain');
});

test('detectLang', () => {
  const cases = [
    ['#!/bin/bash\necho hi', 'bash'],
    ['#!/usr/bin/env python3\nprint(1)', 'python'],
    ['#!/usr/bin/env node\nconsole.log(1)', 'javascript'],
    ['sudo apt install git\ncd ~/src && make', 'bash'],
    ['#include <stdio.h>\nint main(void) { printf("hi"); }', 'c'],
    ['#include <iostream>\nint main() { std::cout << "hi"; }', 'cpp'],
    ['import os\n\ndef main():\n    print(os.getcwd())\n', 'python'],
    ['package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hi")\n}\n', 'go'],
    ['fn main() {\n    let mut v = vec![1];\n    println!("{:?}", v);\n}\n', 'rust'],
    ['<div class="box">\n  <p>Hello</p>\n</div>', 'html'],
    ['<?xml version="1.0"?>\n<note><to>Tove</to></note>', 'html'],
    ['{"name": "Mary", "age": 81}', 'json'],
    ['[\n  {"a": 1},\n  {"a": 2}\n]', 'json'],
    ['SELECT id, name FROM users WHERE age > 80;', 'sql'],
    ['select * from users where id = 1;', 'sql'],
    ['diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n', 'diff'],
    ['--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n', 'diff'],
    ['name: commu\nversion: 2\nservices:\n  web:\n    image: x\n', 'yaml'],
    ['const x = require("fs");\nconsole.log(x);', 'javascript'],
    ['import React from "react";\nexport default function App() { return null; }', 'javascript'],
    ['public class Main {\n  public static void main(String[] args) {\n    System.out.println("hi");\n  }\n}', 'java'],
    ['using System;\nclass P { static void Main() { Console.WriteLine("hi"); } }', 'csharp'],
    ['fun main() {\n    val name = "Kotlin"\n    println(name)\n}', 'kotlin'],
    ['import SwiftUI\nstruct V: View { var body: some View { Text("hi") } }', 'swift'],
    ['<?php\necho "hi";', 'php'],
    ['def greet(name)\n  puts "Hello #{name}"\nend\n', 'ruby'],
    ['local function add(a, b)\n  return a + b\nend\n', 'lua'],
    ['.btn {\n  color: red;\n  padding: 4px;\n}\n', 'css'],
    ['# Title\n\nSome **bold** text.\n\n- one\n- two\n', 'markdown'],
    ['Here is how:\n```\nls -la\n```\n', 'markdown'],
  ];
  for (const [code, want] of cases) assert.equal(detectLang(code), want, code);
  for (const prose of [
    'Hello Mary! I hope you are well. Shall we meet on Sunday for lunch? Let me know.\nLove, Louis',
    'Select the best photo from the album and send it to me please.',
    'My cat is sleeping on the sofa again - she loves the sun.',
    'Remember: the doctor is at 10.',
    '', '   \n ', 'ok', 'Thanks!! :)',
  ]) assert.equal(detectLang(prose), 'plaintext', prose);
  assert.equal(detectLang(null), 'plaintext');
});
