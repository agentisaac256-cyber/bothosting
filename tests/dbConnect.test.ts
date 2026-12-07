import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPoolConfig, sameDatabase, describeTarget } from '../src/services/dbConnect';

test('Railway private host: no SSL', () => {
  const c = buildPoolConfig('postgresql://u:p@postgres.railway.internal:5432/railway');
  assert.equal(c.ssl, false);
});

test('Neon / public host: SSL on, sslmode + channel_binding stripped', () => {
  const c = buildPoolConfig('postgresql://u:p@ep-x-pooler.neon.tech/neondb?sslmode=require&channel_binding=require');
  assert.deepEqual(c.ssl, { rejectUnauthorized: false });
  assert.ok(!/sslmode|channel_binding/.test(c.connectionString as string));
});

test('sslmode=disable turns SSL off', () => {
  const c = buildPoolConfig('postgresql://u:p@db.example.com/x?sslmode=disable');
  assert.equal(c.ssl, false);
});

test('sameDatabase ignores credentials, describeTarget hides them', () => {
  assert.ok(sameDatabase('postgresql://a:b@h.com/d?x=1', 'postgresql://c:d@H.com/d'));
  assert.ok(!sameDatabase('postgresql://a:b@h.com/d', 'postgresql://a:b@h.com/e'));
  assert.equal(describeTarget('postgresql://user:secret@h.com/d'), 'h.com/d');
});
