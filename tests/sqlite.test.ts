import test from 'node:test';
import assert from 'node:assert/strict';
import { translate } from '../src/sqlite';

test('identity columns and bytea become SQLite types', () => {
  const { sql } = translate('CREATE TABLE t (id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, img BYTEA NOT NULL)');
  assert.match(sql, /id INTEGER PRIMARY KEY AUTOINCREMENT/);
  assert.match(sql, /img BLOB NOT NULL/);
});

test('casts are removed, boolean aliases are remembered', () => {
  const { sql, boolCols } = translate('SELECT COUNT(*)::int AS n, banned::boolean AS "banned" FROM bots WHERE a = $1::bigint');
  assert.equal(sql.includes('::'), false);
  assert.deepEqual(boolCols, ['banned']);
});

test('ILIKE / GREATEST / LEAST / FOR UPDATE are translated', () => {
  const { sql } = translate('SELECT * FROM u WHERE e ILIKE $1 AND x = GREATEST(0, $2) AND y = LEAST(1, 2) FOR UPDATE');
  assert.match(sql, /LIKE \$1/);
  assert.match(sql, /MAX\(0, \$2\)/);
  assert.match(sql, /MIN\(1, 2\)/);
  assert.equal(/FOR UPDATE/i.test(sql), false);
});

test('string literals and comments are left alone / safe', () => {
  const { sql } = translate("-- it's a comment with an apostrophe\nSELECT 'a ILIKE b::int' AS s, x::int FROM t");
  assert.match(sql, /'a ILIKE b::int'/);
  assert.equal(/it's/.test(sql), false);
  assert.match(sql, /x FROM t/);
});
