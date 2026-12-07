import { test } from 'node:test';
import assert from 'node:assert/strict';
import { passwordStrength } from './strength.js';

test('password strength refuses short, common and patterned passwords', () => {
  for (const p of ['short', 'password12', 'Password123!', 'aaaaaaaaaaaaaaaa', 'qwertyuiop12', 'abababababababab',
    '1234567890123', 'sunshine2024', 'elephant river', 'Blue Tractor', 'summer house garden']) {
    assert.equal(passwordStrength(p).ok, false, p);
  }
  assert.equal(passwordStrength('louislouis99', ['louis']).ok, false, 'the username is not a secret');
});

test('password strength accepts unrelated words and random strings', () => {
  for (const p of ['correct horse battery', 'grandma likes tea', 'my cat is grey', 'K9m!xQ2pL7', 'xkqzvbmwptrs', 'Tr0ub4dor&3x']) {
    assert.equal(passwordStrength(p).ok, true, p);
  }
  assert.equal(passwordStrength('blue tractor singing loudly').level, 3);
});
