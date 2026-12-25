'use strict';
// The agent panel's backend with a stand-in for the Claude Code CLI: real processes, real MCP calls, a SQLite database.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Agent, contextText, isCommand, explain, findClaude } = require('../electron/agent.cjs');
const { SqliteDriver } = require('../electron/drivers/sqlite.cjs');

process.removeAllListeners('warning');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pelican-agent-'));
const driver = new SqliteDriver({ type: 'sqlite', file: path.join(dir, 't.db') });
const conns = [{ id: 'c1', name: 'shop', type: 'sqlite' }, { id: 'c2', name: 'private', type: 'sqlite' }];
const policies = {};
const events = [];
const uiCalls = [];
let onAsk = null;
let uiReply = null;
const agent = new Agent({
  dir: path.join(dir, 'agent'), home: dir, path: () => process.env.PATH, settings: () => ({ model: '', instructions: 'Say ครับ', apiKey: '', cli: path.join(__dirname, 'fixtures/fake-claude.cjs') }),
  connections: () => conns, policies: () => policies, setAccess: (id, a) => { (policies[id] ||= {}).agent = a; }, open: async () => ({ driver }), log: () => {}, activity: () => {},
  emit: (e) => { events.push(e); if (e.type === 'ask') setTimeout(() => { const d = onAsk?.(e.ask); if (d) agent.answer(e.ask.id, d); }, 5); },
  ui: async (q) => { uiCalls.push(q); return uiReply; },
});
test.before(async () => {
  await driver.connect();
  await driver.main.call('exec', { sql: "create table users (id integer primary key, name text); insert into users (name) values ('ann'), ('bob'), ('cy'); create table secrets (v text); insert into secrets values ('hunter2');" });
});
test.after(async () => { agent.closeAll(); await driver.close(); fs.rmSync(dir, { recursive: true, force: true }); });

let n = 0;
async function ask(text, { id = `chat${++n}`, context } = {}) {
  events.length = 0;
  await agent.send(id, text, context);
  while (!events.some((e) => e.type === 'done')) await new Promise((r) => setTimeout(r, 10));
  const chat = agent.load(id);
  const answer = chat.messages[chat.messages.length - 1];
  return { id, chat, answer, text: answer.parts.filter((p) => p.t === 'text').map((p) => p.text).join(''), tools: answer.parts.filter((p) => p.t === 'tool'), asks: events.filter((e) => e.type === 'ask').map((e) => e.ask) };
}
const Q = (sql, c = 'shop') => `CALL query ${JSON.stringify({ connection: c, sql })}`;
const X = (sql, c = 'shop') => `CALL execute ${JSON.stringify({ connection: c, sql })}`;
const count = async () => (await driver.query(null, 'select count(*) from users')).rows[0][0];

test('the CLI gets no tools of its own, only Pelican’s, and the user’s instructions', async () => {
  const r = await ask('ARGS\nTOOLS');
  const args = JSON.parse(r.text.split('\n\n')[0]);
  assert.strictEqual(args[args.indexOf('--tools') + 1], '');
  assert.ok(args.includes('--strict-mcp-config') && args[args.indexOf('--setting-sources') + 1] === '');
  assert.match(args[args.indexOf('--system-prompt') + 1], /<user_instructions>\nSay ครับ/);
  assert.match(r.text, /current_rows open_sql open_table show_chart/);
  assert.strictEqual(r.answer.model, 'claude-test-1');
  assert.strictEqual(fs.statSync(path.join(dir, 'agent', `mcp-${r.id}.json`)).mode & 0o777, 0o600, 'the file with the token is private');
});

test('the first use of a connection asks, once, and the answer is remembered', async () => {
  onAsk = () => 'read';
  const r = await ask(`${Q('select name from users order by id')}\n${Q('select count(*) from users')}`);
  assert.deepStrictEqual(r.asks.map((a) => [a.kind, a.need, a.connection]), [['access', 'read', 'shop']]);
  assert.strictEqual(policies.c1.agent, 'read');
  assert.deepStrictEqual(r.tools[0].result.rows, [['ann'], ['bob'], ['cy']]);
  assert.strictEqual(r.tools[0].rows, 3);
  assert.match(r.text, /"rows":\[\["ann"\]/);
});

test('declining access keeps the data away and is not asked again in the same answer', async () => {
  onAsk = () => 'deny';
  const r = await ask(`${Q('select * from users', 'private')}\n${Q('select 1', 'private')}`);
  assert.strictEqual(r.asks.length, 1);
  assert.ok(r.tools.every((t) => t.ok === false && t.denied));
  assert.strictEqual(policies.c2, undefined);
});

test('changes need write access and a yes for the statement', async () => {
  onAsk = (a) => (a.kind === 'access' ? 'deny' : 'once');
  assert.match((await ask(X("insert into users (name) values ('dan')"))).text, /did not allow changes/);
  assert.strictEqual(await count(), 3);
  onAsk = (a) => (a.kind === 'access' ? 'write' : 'deny');
  const no = await ask(X("insert into users (name) values ('dan')"));
  assert.deepStrictEqual(no.asks.map((a) => a.kind), ['access', 'write']);
  assert.match(no.asks[1].sql, /insert into users/);
  assert.match(no.text, /declined/);
  assert.strictEqual(await count(), 3);
  // "for this chat" covers ordinary changes, never the ones that wipe a table
  onAsk = () => 'chat';
  const yes = await ask(`${X("insert into users (name) values ('dan')")}\n${X("insert into users (name) values ('eve')")}\n${X('delete from users')}`);
  assert.deepStrictEqual(yes.asks.map((a) => !!a.danger), [false, true]);
  assert.strictEqual(await count(), 0);
  await driver.query(null, "insert into users (name) values ('ann'), ('bob')");
});

test('scope holds for queries, rows on screen and charts', async () => {
  Object.assign(policies.c1, { agent: 'read', scope: 'custom', allow: { '|main': ['users'] } });
  assert.match((await ask(Q('select * from secrets'))).text, /Not allowed.*secrets/);
  uiReply = { connId: 'c1', schema: 'main', table: 'secrets', columns: ['v'], rows: [['hunter2']], total: 1 };
  assert.ok(!/hunter2/.test((await ask('CALL current_rows {}')).text));
  uiReply = { connId: 'c1', sql: 'select v from secrets', schema: 'main', columns: ['v'], rows: [['hunter2']], total: 1 };
  assert.ok(!/hunter2/.test((await ask('CALL current_rows {}')).text));
  assert.ok((await ask(`CALL show_chart ${JSON.stringify({ connection: 'shop', sql: 'select v, 1 as n from secrets', type: 'bar', title: 'x' })}`)).tools[0].ok === false);
  uiReply = { connId: 'c1', schema: 'main', table: 'users', columns: ['id'], rows: [[1]], total: 1 };
  assert.match((await ask('CALL current_rows {}')).text, /"rows":\[\[1\]\]/);
  Object.assign(policies.c1, { scope: 'all' });
});

test('open_sql runs reads only; charts arrive with their rows', async () => {
  uiCalls.length = 0;
  const w = await ask(`CALL open_sql ${JSON.stringify({ connection: 'shop', sql: 'delete from users', run: true })}\nCALL open_sql ${JSON.stringify({ connection: 'shop', sql: 'select 1', run: true })}`);
  assert.deepStrictEqual(uiCalls.map((c) => c.run), [false, true]);
  assert.match(w.text, /was not run/);
  const c = await ask(`CALL show_chart ${JSON.stringify({ connection: 'shop', sql: 'select name, id from users', type: 'bar', title: 'Users' })}`);
  const chart = c.answer.parts.find((p) => p.t === 'chart');
  assert.deepStrictEqual([chart.x, chart.y, chart.rows.length], ['name', ['id'], 2]);
});

test('chats are kept, continue their session, and errors say what to do', async () => {
  const a = await ask('hello');
  agent.close(a.id);
  const b = await ask('ARGS', { id: a.id });
  assert.match(b.text, /"--resume","sess-1"/);
  assert.strictEqual(b.chat.messages.length, 4);
  assert.strictEqual(agent.list()[0].title, 'hello');
  const f = await ask('FAIL');
  const err = f.answer.parts.find((p) => p.t === 'error');
  assert.strictEqual(err.fix, 'login');
  agent.remove(a.id);
  assert.strictEqual(agent.load(a.id), null);
});

test('stop ends the answer even when the CLI does not listen', async () => {
  events.length = 0;
  await agent.send('slow', 'one\nSLEEP 60000\ntwo');
  while (!events.some((e) => e.type === 'text')) await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(agent.send('slow', 'again'), /still answering/);
  agent.stop('slow');
  while (!events.some((e) => e.type === 'done')) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(events.find((e) => e.type === 'done').stopped, true);
});

test('context is sent once and only for shared connections', async () => {
  const context = { conn: { id: 'c1', name: 'shop', type: 'sqlite', version: 'SQLite 3' }, tab: 'table main.users', sql: 'select 1', error: 'boom' };
  assert.match(contextText(context, true), /Connection: "shop" \(SQLite 3\)\nOpen tab: table main.users\n<\/context>\n<editor>\nselect 1/);
  assert.ok(!/select 1|users/.test(contextText(context, false)));
  const a = await ask('hi', { context });
  assert.match(a.text, /<error>/);
  assert.ok(!/<context>/.test((await ask('more', { id: a.id, context })).text), 'nothing new on screen, nothing sent again');
  assert.ok(isCommand('/compact') && isCommand('/context now') && !isCommand('/etc/hosts is a file') && !isCommand('select 1 / 2'));
  assert.strictEqual(explain('OAuth token expired').fix, 'login');
  assert.strictEqual(findClaude({ override: '/nope', home: dir }), null);
});
