'use strict';
// The MCP server against a throwaway SQLite database: tokens, read-only, scope and write confirmation.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { McpServer, allowed, fit, tokens } = require('../electron/mcp.cjs');
const { SqliteDriver } = require('../electron/drivers/sqlite.cjs');

process.removeAllListeners('warning');

test('policy scope rules', () => {
  const p = { access: 'read', scope: 'custom', allow: { 'app|public': ['users'], '|shop': '*' } };
  assert.ok(allowed(p, 'app', 'public', 'users'));
  assert.ok(!allowed(p, 'app', 'public', 'secrets'));
  assert.ok(!allowed(p, 'other', 'public', 'users'));
  assert.ok(allowed(p, null, 'shop', 'anything'));
  assert.ok(!allowed({ access: 'off' }, null, 'shop', 'x'));
  assert.ok(allowed({ access: 'read', scope: 'all' }, null, 'x', 'y'));
  assert.ok(allowed({ access: 'read', scope: 'custom', allow: { '|Shop': ['Orders'] } }, null, 'shop', 'orders', true));
});

test('MCP over HTTP', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pelican-mcp-'));
  const file = path.join(dir, 't.db');
  const driver = new SqliteDriver({ type: 'sqlite', file });
  await driver.connect();
  await driver.query(null, 'create table users (id integer primary key, name text)');
  await driver.query(null, 'create table secrets (id integer primary key, value text)');
  await driver.query(null, "insert into users (name) values ('ann'), ('bob'), ('cy')");
  await driver.query(null, "insert into secrets (value) values ('hunter2')");
  const conns = [{ id: 'c1', name: 'local', type: 'sqlite', file }];
  const mcp = { enabled: true, port: 7439, token: 'tok', requireToken: true, policies: { c1: { access: 'read', scope: 'custom', allow: { '|main': ['users'] }, maxRows: 2 } } };
  let confirmed = null;
  const server = new McpServer({
    config: () => ({ mcp, connections: conns }), open: async () => ({ driver, cfg: conns[0] }),
    log: () => {}, activity: () => {}, confirm: async (x) => { confirmed = x; return true; },
  });
  await server.start();
  t.after(async () => { await server.stop(); await driver.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const rpc = async (method, params, token = 'tok', extra = {}) => {
    const r = await fetch('http://127.0.0.1:7439/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...extra }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return { status: r.status, body: r.status === 200 ? await r.json() : null };
  };
  const tool = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); return r.body.result; };

  assert.strictEqual((await rpc('initialize', {}, null)).status, 401);
  assert.strictEqual((await rpc('initialize', {}, 'wrong')).status, 401);
  assert.strictEqual((await rpc('initialize', {}, 'tok', { Origin: 'https://evil.example' })).status, 403);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.strictEqual(init.body.result.serverInfo.name, 'pelican');
  const names = (await rpc('tools/list')).body.result.tools.map((x) => x.name);
  assert.ok(names.includes('query') && !names.includes('execute'), 'no execute tool while every connection is read-only');

  const tables = JSON.parse((await tool('list_tables', { connection: 'local' })).content[0].text);
  assert.deepStrictEqual(tables.schemas.main.map((x) => x.name), ['users']);

  const ok = await tool('query', { connection: 'local', sql: 'select name from users order by id' });
  const data = JSON.parse(ok.content[0].text);
  assert.deepStrictEqual(data.rows, [['ann'], ['bob']]);
  assert.strictEqual(data.truncated, true, 'capped by the policy max rows');

  for (const sql of ['select * from secrets', 'select u.name from users u join secrets s on s.id = u.id', 'select (select value from secrets) from users']) {
    const r = await tool('query', { connection: 'local', sql });
    assert.ok(r.isError && /secrets/.test(r.content[0].text), `blocked: ${sql}`);
  }
  const w = await tool('query', { connection: 'local', sql: "update users set name = 'x'" });
  assert.ok(w.isError);
  const desc = await tool('describe_table', { connection: 'local', schema: 'main', table: 'secrets' });
  assert.ok(desc.isError);

  // now allow writes with confirmation
  mcp.policies.c1 = { access: 'write', scope: 'all', confirmWrites: true };
  const ex = await tool('execute', { connection: 'local', sql: "update users set name = 'zed' where id = 3" });
  assert.ok(!ex.isError, ex.content[0].text);
  assert.strictEqual(JSON.parse(ex.content[0].text).affected_rows, 1);
  assert.match(confirmed.sql, /update users/);
  const unknown = await tool('query', { connection: 'nope', sql: 'select 1' });
  assert.ok(unknown.isError);
});

test('changes are approved in the AI client when it can ask, with a pause for 10 minutes', async (t) => {
  const driver = new SqliteDriver({ type: 'sqlite', file: ':memory:' });
  await driver.connect();
  await driver.query(null, 'create table t (id integer primary key, order_total real)');
  const conns = [{ id: 'c1', name: 'local', type: 'sqlite' }, { id: 'ro', name: 'prod', type: 'sqlite', readOnly: true }];
  const mcp = { port: 0, token: 'tok', policies: { c1: { access: 'write' }, ro: { access: 'write' } } };
  let dialogs = 0;
  const server = new McpServer({ config: () => ({ mcp, connections: conns }), open: async () => ({ driver }), log: () => {}, activity: () => {}, confirm: async () => { dialogs++; return false; } });
  const port = await server.start();
  t.after(async () => { await server.stop(); await driver.close(); });
  const url = `http://127.0.0.1:${port}/mcp`;
  let sid = '';
  const post = (body, accept = 'application/json, text/event-stream') => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok', Accept: accept, ...(sid ? { 'Mcp-Session-Id': sid } : {}) }, body: JSON.stringify(body) });
  const init = async (capabilities) => { sid = ''; const r = await post({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities } }); sid = r.headers.get('mcp-session-id'); };
  /** A tool call as a client that can show forms makes it: reads the event stream and answers questions. */
  const call = async (name, args, reply) => {
    const res = await post({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
    if (!/event-stream/.test(res.headers.get('content-type'))) return { result: (await res.json()).result, asked: [] };
    let buf = ''; const asked = []; const dec = new TextDecoder();
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      const parts = buf.split('\n\n'); buf = parts.pop();
      for (const p of parts) {
        const m = JSON.parse(p.split('\n').find((l) => l.startsWith('data: ')).slice(6));
        if (m.id === 7) return { result: m.result, asked };
        asked.push(m);
        assert.strictEqual((await post({ jsonrpc: '2.0', id: m.id, result: reply })).status, 202);
      }
    }
  };
  const insert = { connection: 'local', sql: 'insert into t (order_total) values (1)' };
  const rows = async () => (await driver.query(null, 'select count(*) from t')).rows[0][0];
  await init({ elicitation: {} });
  const no = await call('execute', insert, { action: 'decline' });
  assert.strictEqual(no.asked[0].method, 'elicitation/create');
  assert.match(no.asked[0].params.message, /local.*insert into t/s);
  assert.ok(no.result.isError && await rows() === 0);
  const once = await call('execute', insert, { action: 'accept', content: {} });
  assert.ok(!once.result.isError && await rows() === 1);
  await call('execute', insert, { action: 'accept', content: { allow_10_min: true } });
  assert.strictEqual((await call('execute', insert)).asked.length, 0, 'allowed for 10 minutes');
  assert.strictEqual(await rows(), 3);
  assert.strictEqual(dialogs, 0);
  assert.match((await call('execute', { ...insert, connection: 'prod' }, { action: 'accept' })).result.content[0].text, /opened read-only/);

  server.grants.clear();
  await init({}); // a client without forms: Pelican's own dialog
  assert.ok((await call('execute', insert)).result.isError);
  assert.strictEqual(dialogs, 1);

  const found = JSON.parse((await call('search_schema', { connection: 'local', text: 'total' })).result.content[0].text);
  assert.deepStrictEqual(found.matches, [{ table: 'main.t', columns: ['order_total REAL'] }]);
});

test('long answers are cut to what AI clients accept', () => {
  const big = { columns: [{ name: 'a' }], rows: Array.from({ length: 5000 }, (_, i) => [i, 'x'.repeat(100)]), row_count: 5000 };
  const out = JSON.parse(fit(big));
  assert.ok(tokens(fit(big)) <= 18000);
  assert.ok(out.rows.length > 100 && out.rows.length < 5000);
  assert.strictEqual(out.truncated, true);
  assert.match(out.note, /of 5000 fit/);
  const thai = JSON.parse(fit({ rows: Array.from({ length: 2000 }, () => ['ข้อความภาษาไทย'.repeat(5)]) }));
  assert.ok(thai.rows.length < 300, 'Thai text costs more tokens');
  assert.ok(tokens(fit({ rows: [['y'.repeat(200000)], ['z']] })) <= 18500, 'even one huge row');
  assert.strictEqual(fit({ rows: [[1]] }), '{"rows":[[1]]}');
});
