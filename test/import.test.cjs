'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { SqliteDriver } = require('../electron/drivers/sqlite.cjs');
const { preview, runImport, CsvParser, guessType, guessDelimiter } = require('../electron/import.cjs');
const { writeXlsx } = require('../electron/xlsx.cjs');

process.removeAllListeners('warning');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pelican-import-'));
const driver = new SqliteDriver({ type: 'sqlite', file: path.join(dir, 't.db') });
test.before(() => driver.connect());
test.after(async () => { await driver.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const file = (name, data) => { const f = path.join(dir, name); fs.writeFileSync(f, data); return f; };
const rowsOf = async (sql) => (await driver.query(null, sql)).rows;
const plan = (p) => p.columns.map((c, i) => ({ from: i, to: c.name, type: c.type }));

test('CSV parser: quotes, line breaks, CRLF, and any split of the input', () => {
  const text = 'a,b,c\r\n1,"x ""y"", z",\r\n2,"line\nbreak",""\n\n3,plain,"end"';
  const want = [['a', 'b', 'c'], ['1', 'x "y", z', null], ['2', 'line\nbreak', ''], ['3', 'plain', 'end']];
  for (const size of [1, 2, 3, 7, 1000]) {
    const p = new CsvParser(',');
    const out = [];
    for (let i = 0; i < text.length; i += size) out.push(...p.push(text.slice(i, i + size)));
    out.push(...p.end());
    assert.deepStrictEqual(out, want, `in pieces of ${size}`);
  }
  assert.strictEqual(guessDelimiter('a;b;c\n1,5;2;3\n'), ';');
  assert.strictEqual(guessDelimiter('a\tb\n1\t2\n'), '\t');
});

test('column types are guessed from the values', () => {
  assert.deepStrictEqual(guessType(['1', '22', null]), { cat: 'int', size: 4 });
  assert.strictEqual(guessType(['3000000000']).size, 8);
  assert.strictEqual(guessType(['1.5', '2']).cat, 'dec');
  assert.strictEqual(guessType(['1,234.50', '12']).cat, 'dec');
  assert.strictEqual(guessType(['0812345678']).cat, 'varchar', 'leading zeros are text');
  assert.strictEqual(guessType(['true', 'FALSE']).cat, 'bool');
  assert.strictEqual(guessType(['2025-01-02', '2025-12-31']).cat, 'date');
  assert.strictEqual(guessType(['2025-01-02 10:20', '2025-12-31']).cat, 'ts');
  assert.strictEqual(guessType(['2025-01-02T10:20:30Z']).cat, 'tstz');
  assert.deepStrictEqual(guessType(['31/12/2025', '01/02/2025']), { cat: 'date', order: 'dmy' });
  assert.deepStrictEqual(guessType(['12/31/2025']), { cat: 'date', order: 'mdy' });
  assert.strictEqual(guessType(['{"a":1}', '[1]']).cat, 'json');
  assert.strictEqual(guessType(['x'.repeat(300)]).cat, 'text');
});

test('CSV into a new table, then more rows into the same table', async () => {
  const f = file('people.csv', 'id,name,born,score,active\n1,สมชาย,31/12/1990,"1,234.5",true\n2,"O\'Hara",01/02/1985,7,false\n3,,,,\n');
  const p = await preview(f);
  assert.deepStrictEqual([p.format, p.encoding, p.delimiter], ['csv', 'utf-8', ',']);
  assert.deepStrictEqual(p.columns.map((c) => c.type.cat), ['int', 'varchar', 'date', 'dec', 'bool']);
  const columns = plan(p); columns[0].pk = true;
  const r = await runImport({ driver }, { file: f, target: { schema: 'main', table: 'people' }, create: true, columns });
  assert.strictEqual(r.rows, 3);
  assert.deepStrictEqual(await rowsOf('select id, name, born, score, active from people order by id'), [[1, 'สมชาย', '1990-12-31', 1234.5, 1], [2, "O'Hara", '1985-02-01', 7, 0], [3, null, null, null, null]]);
  const more = file('more.csv', 'full name;no\nแดง;4\n');
  await runImport({ driver }, { file: more, target: { schema: 'main', table: 'people' }, columns: [{ from: 1, to: 'id' }, { from: 0, to: 'name' }] });
  assert.deepStrictEqual(await rowsOf('select name from people where id = 4'), [['แดง']]);
});

test('a bad row names itself and nothing is imported', async () => {
  const n0 = (await rowsOf('select count(*) from people'))[0][0];
  const f = file('dup.csv', 'id,name\n100,a\n101,b\n1,again\n102,c\n');
  await assert.rejects(runImport({ driver }, { file: f, target: { schema: 'main', table: 'people' }, columns: [{ from: 0, to: 'id' }, { from: 1, to: 'name' }] }), /Row 3: .*UNIQUE.*Nothing was imported/s);
  assert.strictEqual((await rowsOf('select count(*) from people'))[0][0], n0);
  await assert.rejects(runImport({ driver }, { file: f, target: { schema: 'main', table: 'broken' }, create: true, columns: [{ from: 0, to: 'id', type: { cat: 'bool' } }] }), /Row 1: id: “100” is not true or false/);
  assert.strictEqual((await rowsOf("select count(*) from sqlite_schema where name = 'broken'"))[0][0], 0, 'the new table is gone again');
});

test('Thai Windows-874, gzip, JSON, JSON Lines and Excel', async () => {
  const thai = file('thai.csv', Buffer.concat([Buffer.from('name\n'), Buffer.from([0xca, 0xc1, 0xaa, 0xd2, 0xc2]), Buffer.from('\n')]));
  const p = await preview(thai);
  assert.strictEqual(p.encoding, 'windows-874');
  assert.strictEqual(p.rows[0][0], 'สมชาย');
  assert.deepStrictEqual((await preview(file('z.csv.gz', zlib.gzipSync('a,b\n1,2\n')))).rows, [['1', '2']]);

  const j = await preview(file('d.json', JSON.stringify({ rows: [{ id: 1, tags: ['a'] }, { id: 2, name: 'x' }] })));
  assert.deepStrictEqual(j.columns.map((c) => [c.name, c.type.cat]), [['id', 'int'], ['tags', 'json'], ['name', 'varchar']]);
  assert.strictEqual(j.total, 2);
  const lines = file('d.jsonl', '{"id":1,"ok":true}\n{"id":2,"ok":false}\n');
  await runImport({ driver }, { file: lines, target: { schema: 'main', table: 'lines' }, create: true, columns: plan(await preview(lines)) });
  assert.deepStrictEqual(await rowsOf('select id, ok from lines'), [[1, 1], [2, 0]]);

  const x = path.join(dir, 'b.xlsx');
  await writeXlsx(x, (async function* () { yield { columns: [{ name: 'รหัส' }, { name: 'qty' }], rows: [['A1', 5], ['A2', 6.5]] }; })());
  const px = await preview(x);
  assert.deepStrictEqual(px.columns.map((c) => [c.name, c.type.cat]), [['รหัส', 'varchar'], ['qty', 'dec']]);
  assert.strictEqual((await runImport({ driver }, { file: x, target: { schema: 'main', table: 'xl' }, create: true, columns: plan(px) })).rows, 2);
});

test('a large file goes in quickly and in one transaction', async () => {
  const f = file('big.csv', 'id,name,v\n' + Array.from({ length: 50000 }, (_, i) => `${i},name ${i},${i / 2}`).join('\n'));
  const r = await runImport({ driver }, { file: f, target: { schema: 'main', table: 'big' }, create: true, columns: plan(await preview(f)) });
  assert.strictEqual(r.rows, 50000);
  assert.deepStrictEqual(await rowsOf('select count(*), max(id) from big'), [[50000, 49999]]);
  assert.ok(r.ms < 10000);
});
