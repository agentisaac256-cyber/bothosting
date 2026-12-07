// Run with: npm test   (uses tsx's built-in node:test support)
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAppName, normalizeAppName, APP_NAME_RE } from '../src/services/appNameRules.ts';

const ok = (n: string) => assert.equal(validateAppName(n).valid, true, `expected valid: ${n}`);
const bad = (n: string, msg?: RegExp) => {
  const r = validateAppName(n);
  assert.equal(r.valid, false, `expected invalid: ${n}`);
  if (msg && !r.valid) assert.match(r.message, msg);
};

test('accepts normal names', () => {
  ok('abc');
  ok('my-bot');
  ok('my-bot-2');
  ok('a1b');
  ok('a'.repeat(30));
});

test('length bounds (3-30)', () => {
  bad('', /Enter/);
  bad('ab', /at least 3/);
  bad('a'.repeat(31), /at most 30/);
});

test('must start with a letter', () => {
  bad('1bot', /start with a letter/);
  bad('-bot', /start with a letter/);
});

test('only lowercase letters, numbers, dashes', () => {
  bad('my_bot', /lowercase/);
  bad('my bot', /lowercase/);
  bad('MyBot', /lowercase/); // validate expects already-normalized input
  bad('bot!', /lowercase/);
});

test('no trailing dash', () => {
  bad('my-bot-', /end with a dash/);
});

test('normalize trims and lowercases', () => {
  assert.equal(normalizeAppName('  MyBot-1 '), 'mybot-1');
  assert.equal(normalizeAppName(undefined), '');
  assert.equal(validateAppName(normalizeAppName('  MyBot ')).valid, true);
});

test('validateAppName agrees with APP_NAME_RE', () => {
  const samples = ['abc', 'a-b', 'ab', 'a-', '-ab', 'a--b', 'a1', 'abc1', 'a'.repeat(30), 'a'.repeat(31), 'a_b'];
  for (const s of samples) assert.equal(validateAppName(s).valid, APP_NAME_RE.test(s), s);
});
