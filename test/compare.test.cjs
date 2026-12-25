'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { SqliteDriver } = require('../electron/drivers/sqlite.cjs');
const { compareSchemas, script } = require('../electron/compare.cjs');
const { runTransfer } = require('../electron/transfer.cjs');

process.removeAllListeners('warning');
async function db(sql) {
  const d = new SqliteDriver({ type: 'sqlite', file: ':memory:' });
  await d.connect();
  await d.main.call('exec', { sql });
  return d;
}
const DEV = `create table customers (id integer primary key, name text not null, tier text default 'basic');
  create table orders (id integer primary key, customer_id integer references customers(id) on delete cascade, total real);
  create index orders_customer on orders(customer_id);
  create view big as select o.id, c.name from orders o join customers c on c.id = o.customer_id where o.total > 100;
  create view bigger as select * from big;`;

test('two schemas: missing, extra and changed tables, with a script to match them', async (t) => {
  const a = await db(DEV);
  const b = await db('create table customers (id integer primary key, name text, old text); create table legacy (id int);');
  t.after(() => Promise.all([a.close(), b.close()]));
  const r = await compareSchemas({ driver: a, schema: 'main' }, { driver: b, schema: 'main' });
  const by = Object.fromEntries(r.tables.map((x) => [x.name, x]));
  assert.deepStrictEqual(r.summary, { same: 0, changed: 1, onlyA: 3, onlyB: 1 });
  assert.deepStrictEqual(by.customers.changes.map((c) => c.what), ['null', 'column', 'column']);
  assert.strictEqual(by.legacy.status, 'only-b');
  const sql = script(r, ['orders', 'customers', 'big', 'bigger']);
  assert.match(sql, /ALTER TABLE "customers" ADD COLUMN "tier" text DEFAULT 'basic';/i);
  assert.match(sql, /-- ALTER TABLE "customers" DROP COLUMN "old"/, 'nothing is dropped unless you uncomment it');
  assert.match(sql, /FOREIGN KEY \("customer_id"\) REFERENCES "customers" \("id"\) ON DELETE CASCADE/);
  await b.main.call('exec', { sql });
  const again = await compareSchemas({ driver: a, schema: 'main' }, { driver: b, schema: 'main' });
  assert.deepStrictEqual(again.tables.filter((x) => x.status !== 'same').map((x) => x.name), ['customers', 'legacy']);
  assert.deepStrictEqual((await compareSchemas({ driver: a, schema: 'main' }, { driver: a, schema: 'main' })).summary, { same: 4, changed: 0, onlyA: 0, onlyB: 0 });
});

test('transfer copies foreign keys and views, whatever the order', async (t) => {
  const a = await db(DEV + "insert into customers values (1, 'ann', null); insert into orders values (1, 1, 150), (2, 1, 5);");
  const b = await db('');
  t.after(() => Promise.all([a.close(), b.close()]));
  const items = [{ table: 'bigger', kind: 'view' }, { table: 'orders' }, { table: 'big', kind: 'view' }, { table: 'customers' }].map((x) => ({ schema: 'main', ...x }));
  const log = [];
  const r = await runTransfer({ src: { id: 'a', driver: a }, dst: { id: 'b', driver: b }, o: { items, structure: true, data: true, indexes: true }, progress: (e) => log.push(e), signal: { aborted: false } });
  assert.strictEqual(r.errors, 0, JSON.stringify(log.filter((e) => e.error)));
  assert.deepStrictEqual((await b.query(null, 'select * from bigger')).rows, [[1, 'ann']]);
  assert.deepStrictEqual((await b.relations(null, 'main', 'orders')).map((k) => [k.columns, k.ref_table, k.ref_columns, k.on_delete]), [[['customer_id'], 'customers', ['id'], 'CASCADE']]);
  await assert.rejects(b.query(null, 'insert into orders values (3, 99, 1)'), /FOREIGN KEY/i, 'keys are enforced again afterwards');
  // without its parent the key is left out, and says so
  const c = await db('');
  const notes = [];
  await runTransfer({ src: { id: 'a', driver: a }, dst: { id: 'c', driver: c }, o: { items: [{ schema: 'main', table: 'orders' }] }, progress: (e) => notes.push(...(e.notes || [])), signal: { aborted: false } });
  assert.ok(notes.some((n) => /customers was not copied/.test(n)));
  await c.close();
});
