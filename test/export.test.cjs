'use strict';
// Exports from a throwaway SQLite database, in every format.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { SqliteDriver } = require('../electron/drivers/sqlite.cjs');
const { runExport, asJson, asCell } = require('../electron/export.cjs');
const { readXlsx, writeXlsx, colName } = require('../electron/xlsx.cjs');

process.removeAllListeners('warning');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pelican-export-'));
const driver = new SqliteDriver({ type: 'sqlite', file: path.join(dir, 't.db') });
test.before(async () => {
  await driver.connect();
  await driver.query(null, 'create table t (id integer primary key, name text, price real, note text, meta json)');
  await driver.bulk(null, async (exec) => {
    for (let i = 1; i <= 5000; i++) await exec('insert into t values (?, ?, ?, ?, ?)', [i, i === 1 ? 'a, "b"\nc' : `ชื่อ ${i}`, i / 4, i % 2 ? null : '', i === 2 ? '{"a":[1,2]}' : null]);
  });
});
test.after(async () => { await driver.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const run = (o) => { const out = path.join(dir, 'out.' + o.format); return runExport({ driver }, { db: null, schema: 'main', table: 't', out, ...o }).then((r) => ({ ...r, text: o.format === 'xlsx' || o.gzip ? null : fs.readFileSync(out, 'utf8') })); };

test('CSV quotes what needs quoting and tells NULL from an empty string', async () => {
  const r = await run({ format: 'csv' });
  assert.strictEqual(r.rows, 5000);
  assert.ok(r.text.startsWith('id,name,price,note,meta\r\n1,"a, ""b""\nc",0.25,,\r\n2,ชื่อ 2,0.5,"","{""a"":[1,2]}"\r\n'), r.text.slice(0, 120));
  const semi = await run({ format: 'csv', delimiter: ';', header: false, nullText: 'NULL', bom: true, where: 'id = 3' });
  assert.strictEqual(semi.text, '﻿3;ชื่อ 3;0.75;NULL;NULL\r\n');
});

test('JSON and JSON Lines keep types and nested JSON', async () => {
  const r = JSON.parse((await run({ format: 'json' })).text);
  assert.strictEqual(r.length, 5000);
  assert.deepStrictEqual(r[1], { id: 2, name: 'ชื่อ 2', price: 0.5, note: '', meta: { a: [1, 2] } });
  const lines = (await run({ format: 'ndjson', filters: [{ col: 'id', op: 'lte', values: [3] }], order: [{ col: 'id', dir: 'desc' }] })).text.trim().split('\n').map((l) => JSON.parse(l).id);
  assert.deepStrictEqual(lines, [3, 2, 1]);
  assert.strictEqual((await run({ format: 'json', where: 'id < 0' })).text, '[]\n');
  assert.strictEqual(asJson('12345678901234567890', 'num'), '12345678901234567890', 'no digits lost');
  assert.strictEqual(asJson('t', 'bool'), 'true');
  assert.strictEqual(asCell('12345678901234567890', 'num'), '12345678901234567890', 'Excel would round this, so it stays text');
});

test('SQL INSERTs load into another database, gzip works', async () => {
  const r = await run({ format: 'sql' });
  const copy = new SqliteDriver({ type: 'sqlite', file: path.join(dir, 'copy.db') });
  await copy.connect();
  await copy.query(null, 'create table t (id integer primary key, name text, price real, note text, meta json)');
  await copy.main.call('exec', { sql: r.text });
  assert.deepStrictEqual((await copy.query(null, 'select count(*), sum(price), max(name) from t')).rows, (await driver.query(null, 'select count(*), sum(price), max(name) from t')).rows);
  await copy.close();
  const gz = await run({ format: 'csv', gzip: true, where: 'id = 1' });
  assert.match(zlib.gunzipSync(fs.readFileSync(gz.out)).toString(), /^id,name/);
});

test('Excel files read back the same', async () => {
  const r = await run({ format: 'xlsx' });
  const x = readXlsx(r.out);
  assert.deepStrictEqual(x.sheets, ['t']);
  const rows = [...x.rows(0)];
  assert.strictEqual(rows.length, 5001);
  assert.deepStrictEqual(rows[0], ['id', 'name', 'price', 'note', 'meta']);
  assert.deepStrictEqual(rows[1].slice(0, 3), [1, 'a, "b"\nc', 0.25]);
  assert.deepStrictEqual(rows[5000].slice(0, 3), [5000, 'ชื่อ 5000', 1250]);
  assert.strictEqual(colName(0) + colName(25) + colName(26) + colName(701) + colName(702), 'AZAAZZAAA');
  const f = path.join(dir, 'odd.xlsx');
  await writeXlsx(f, (async function* () { yield { columns: [{ name: 'a<b' }], rows: [[' x & "y" '], [true], [null], ['\u0001ok']] }; })(), { sheet: 'We/ird' });
  assert.deepStrictEqual([...readXlsx(f).rows(0)], [['a<b'], [' x & "y" '], [true], [], ['ok']]);
});

test('a query exports too, writes are refused, cancel removes the file', async () => {
  const q = await run({ format: 'csv', table: undefined, sql: 'select id, name from t where id < 3;' });
  assert.strictEqual(q.rows, 2);
  await assert.rejects(run({ format: 'csv', table: undefined, sql: 'delete from t' }), /reads/);
  const ac = new AbortController();
  ac.abort();
  const out = path.join(dir, 'cancel.csv');
  await assert.rejects(runExport({ driver }, { schema: 'main', table: 't', format: 'csv', out }, () => {}, ac.signal), /cancelled/);
  assert.ok(!fs.existsSync(out));
});
