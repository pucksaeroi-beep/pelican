'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const path = require('path');
process.env.PELICAN_SSH = path.join(__dirname, 'fixtures/fake-ssh.cjs');
const { openSsh, sshArgs } = require('../electron/ssh.cjs');
const { routeConnection } = require('../electron/netroute.cjs');

const echo = () => new Promise((r) => { const s = net.createServer((c) => c.pipe(c)); s.listen(0, '127.0.0.1', () => r(s)); });
const ask = (port) => new Promise((resolve, reject) => { const c = net.connect(port, '127.0.0.1', () => c.write('hi')); c.once('data', (d) => { c.destroy(); resolve(String(d)); }); c.once('error', reject); });

test('ssh command line', () => {
  const a = sshArgs({ host: 'bastion', port: 2222, user: 'me', key: '~/.ssh/id' }, { host: 'db.internal', port: 5432 }, 6000);
  assert.ok(a.includes('BatchMode=yes'));
  assert.ok(a.includes('127.0.0.1:6000:db.internal:5432'));
  assert.deepStrictEqual(a.slice(-2), ['--', 'bastion']);
  assert.ok(!a.some((x) => x.startsWith('~')));
  assert.throws(() => sshArgs({ host: '-oProxyCommand=evil' }, { host: 'x', port: 1 }, 1), /host name/);
  assert.throws(() => sshArgs({ host: 'a; rm -rf' }, { host: 'x', port: 1 }, 1), /host name/);
});

test('a connection goes through the tunnel and closing it frees the port', async () => {
  const srv = await echo();
  const route = await routeConnection({ type: 'postgres', host: '127.0.0.1', port: srv.address().port, sshOn: true, sshHost: 'bastion', sshUser: 'me' }, { mode: 'none' }, null, 5432);
  assert.strictEqual(route.via, 'SSH me@bastion');
  assert.strictEqual(await ask(route.cfg.tunnel.port), 'hi');
  await route.close();
  await new Promise((r) => setTimeout(r, 200));
  await assert.rejects(ask(route.cfg.tunnel.port));
  srv.close();
});

test('a refused sign-in says what to do, and a dropped tunnel is reported', async () => {
  await assert.rejects(openSsh({ host: 'denied', user: 'someone' }, { host: '127.0.0.1', port: 1 }), /denied refused the sign-in.*ssh someone@denied/);
  const srv = await echo();
  const t = await openSsh({ host: 'dies' }, { host: '127.0.0.1', port: srv.address().port });
  const e = await new Promise((r) => t.onDown(r));
  assert.match(e.message, /Broken pipe/);
  srv.close();
});
