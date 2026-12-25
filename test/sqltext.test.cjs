'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { maskCode, splitStatements, statementAt, readOnlyProblem, statementKind, cacheable, dangerOf, findParams, fillParams, paramLiteral, literal, quoteIdent } = require('../electron/lib/sqltext.cjs');

test('splits on top-level semicolons only', () => {
  const sql = `select 'a;b' as x; -- c;d
select "we;ird" from t; /* x; y */ select $$ ; $$; select $tag$ a;b $tag$`;
  assert.deepStrictEqual(splitStatements(sql, 'pg').map((s) => s.sql), [`select 'a;b' as x`, `-- c;d\nselect "we;ird" from t`, `/* x; y */ select $$ ; $$`, `select $tag$ a;b $tag$`]);
});

test('keeps trigger bodies together', () => {
  const sql = `create trigger t after insert on a begin insert into b values (1); update c set x = 1; end; select 1`;
  assert.strictEqual(splitStatements(sql, 'sqlite').length, 2);
});

test('mysql backticks and backslash escapes', () => {
  const sql = "select `a;b` from t where x = 'it\\'s;'; select 2";
  assert.strictEqual(splitStatements(sql, 'mysql').length, 2);
});

test('statementAt finds the statement under the cursor', () => {
  const text = 'select 1;\n\nselect 2;\nselect 3';
  assert.strictEqual(statementAt(text, text.indexOf('2'), 'pg').sql, 'select 2');
  assert.strictEqual(statementAt(text, text.length, 'pg').sql, 'select 3');
});

test('read-only check', () => {
  assert.strictEqual(readOnlyProblem('select * from t', 'pg'), null);
  assert.strictEqual(readOnlyProblem('with x as (select 1) select * from x', 'pg'), null);
  assert.strictEqual(readOnlyProblem("select 'delete from t' as s, \"update\" from t", 'pg'), null);
  assert.ok(readOnlyProblem('delete from t', 'pg'));
  assert.ok(readOnlyProblem('with x as (delete from t returning *) select * from x', 'pg'));
  assert.ok(readOnlyProblem('select 1; select 2', 'pg'));
  assert.ok(readOnlyProblem("select * into outfile '/tmp/x' from t", 'mysql'));
  assert.ok(readOnlyProblem("select set_config('a', 'b', false)", 'pg'));
  assert.ok(readOnlyProblem('explain analyze delete from t', 'pg'));
  assert.ok(readOnlyProblem('pragma writable_schema = 1', 'sqlite'));
  assert.strictEqual(readOnlyProblem("pragma table_info('t')", 'sqlite'), null);
  assert.strictEqual(statementKind('  -- hi\nSELECT 1', 'pg'), 'read');
  assert.strictEqual(statementKind('insert into t values (1)', 'pg'), 'write');
});

test('literals and identifiers', () => {
  assert.strictEqual(literal("it's", 'pg'), "'it''s'");
  assert.strictEqual(literal('a\\b', 'mysql'), "'a\\\\b'");
  assert.strictEqual(literal(Buffer.from([1, 255]), 'pg'), "'\\x01ff'");
  assert.strictEqual(literal(Buffer.from([1, 255]), 'mysql'), "X'01ff'");
  assert.strictEqual(literal(null, 'pg'), 'NULL');
  assert.strictEqual(literal(true, 'mysql'), '1');
  assert.strictEqual(quoteIdent('we"ird', 'pg'), '"we""ird"');
  assert.strictEqual(quoteIdent('a`b', 'mysql'), '`a``b`');
});

test('procedures with IF / LOOP / CASE blocks stay whole', () => {
  const sql = `create procedure p() begin if a then update t set x = 1; end if; while b do set c = 1; end while; case x when 1 then select 1; end case; end; select 2`;
  assert.strictEqual(splitStatements(sql, 'mysql').length, 2);
});

test('PostgreSQL E-strings, MySQL # comments and comment-only pieces', () => {
  assert.strictEqual(splitStatements(String.raw`select E'it\'s; ok'; select 2`, 'pg').length, 2);
  assert.deepStrictEqual(splitStatements('select 1; # nothing; here\n;-- end;\n', 'mysql').map((s) => s.sql), ['select 1']);
  assert.strictEqual(splitStatements('', 'pg').length, 0);
});

test('masking keeps offsets and is fast on big scripts', () => {
  const sql = `select 'a;b', "c;d" -- x\n, $$q$$ from t`;
  assert.strictEqual(maskCode(sql, 'pg').length, sql.length);
  assert.ok(!/[;'"$]/.test(maskCode(sql, 'pg')));
  const big = `insert into t values (1, 'it''s; ok');\n`.repeat(50000);
  const t0 = performance.now();
  assert.strictEqual(splitStatements(big, 'pg').length, 50000);
  assert.ok(performance.now() - t0 < 1500, 'a 2 MB script splits quickly');
});

test('writes hidden in a read are writes, and volatile reads are not cached', () => {
  assert.strictEqual(statementKind('with x as (delete from t returning *) select * from x', 'pg'), 'write');
  assert.strictEqual(statementKind('with x as (select * from t for update) select * from x', 'pg'), 'read');
  assert.strictEqual(statementKind('select * into copy from t', 'pg'), 'write');
  assert.strictEqual(statementKind("select 'insert into' as s", 'pg'), 'read');
  assert.strictEqual(statementKind('explain analyze delete from t', 'pg'), 'write');
  assert.strictEqual(statementKind('explain delete from t', 'pg'), 'read');
  assert.strictEqual(statementKind('pragma foreign_keys = on', 'sqlite'), 'write');
  assert.strictEqual(statementKind('pragma foreign_keys', 'sqlite'), 'read');
  assert.ok(cacheable('select * from orders', 'pg'));
  assert.ok(!cacheable("select nextval('s')", 'pg'));
  assert.ok(!cacheable('select * from pg_stat_activity', 'pg'));
  assert.ok(cacheable("select 'now()' as t", 'pg'));
});

test('dangerous statements are recognised', () => {
  assert.match(dangerOf('delete from t', 'pg'), /every row/);
  assert.match(dangerOf("update t set a = 'where'", 'pg'), /every row/);
  assert.strictEqual(dangerOf('update t set a = 1 where id = 2', 'pg'), null);
  assert.match(dangerOf('drop table t', 'pg'), /table/);
  assert.match(dangerOf('drop materialized view v', 'pg'), /view/);
  assert.match(dangerOf('alter table t drop column c', 'pg'), /column/);
  assert.strictEqual(dangerOf('alter table t alter column c drop default', 'pg'), null);
  assert.strictEqual(dangerOf('select 1', 'pg'), null);
  assert.match(dangerOf('db.orders.deleteMany({})', 'mongo'), /every document/);
  assert.strictEqual(dangerOf('db.orders.deleteMany({ a: 1 })', 'mongo'), null);
  assert.match(dangerOf('db.orders.drop()', 'mongo'), /collection/);
});

test(':name parameters', () => {
  const sql = "select * from t where a = :id and b = :name and c::text = ':no' and d[1:2] = e[x:y] -- :nope\n and z = :id";
  assert.deepStrictEqual(findParams(sql, 'pg'), ['id', 'name']);
  assert.deepStrictEqual(findParams('set @x := 1', 'mysql'), []);
  assert.strictEqual(fillParams('a = :id and b = :name and c = :id', { id: '5', name: "O'Hara" }, 'pg'), "a = 5 and b = 'O''Hara' and c = 5");
  assert.strictEqual(paramLiteral('null'), 'NULL');
  assert.strictEqual(paramLiteral('0812345678'), "'0812345678'", 'a phone number stays text');
  assert.strictEqual(paramLiteral("'42'"), "'42'");
  assert.strictEqual(paramLiteral('a\\b', 'mysql'), "'a\\\\b'");
});

test('the editor copy of the helpers matches the main one', () => {
  const src = fs.readFileSync(path.join(__dirname, '../electron/lib/sqltext.cjs'), 'utf8');
  const copy = fs.readFileSync(path.join(__dirname, '../src/lib/sqlsplit.js'), 'utf8');
  const body = (s) => s.slice(s.indexOf('// ---- shared with'), s.indexOf('// ---- end shared')).replace(/export /g, '').trim();
  assert.ok(body(src).length > 1000);
  assert.strictEqual(body(copy), body(src));
});
