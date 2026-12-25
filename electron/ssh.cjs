'use strict';
// SSH tunnels through the Mac's own `ssh`, so ~/.ssh/config, keys, the agent and jump hosts work as they do in Terminal.
// Pelican never asks for or stores an SSH password: BatchMode makes ssh fail instead of prompting.
const { spawn } = require('child_process');
const net = require('net');
const os = require('os');

const BIN = () => process.env.PELICAN_SSH || '/usr/bin/ssh'; // the variable is for tests

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
function answers(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1000, () => done(false));
  });
}

/** The ssh command line for { host, port, user, key } forwarding `local` to target. */
function sshArgs(o, target, local) {
  const host = String(o.host || '').trim();
  if (!/^[A-Za-z0-9_][\w.:%-]*$/.test(host)) throw new Error('SSH: enter a host name, an address, or a Host from ~/.ssh/config.');
  const th = String(target.host);
  const args = ['-N', '-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=15',
    '-o', 'StrictHostKeyChecking=accept-new', '-L', `127.0.0.1:${local}:${th.includes(':') ? `[${th}]` : th}:${+target.port}`];
  if (+o.port) args.push('-p', String(+o.port));
  if (o.user) args.push('-l', String(o.user));
  if (o.key) args.push('-i', String(o.key).replace(/^~(?=\/)/, os.homedir()), '-o', 'IdentitiesOnly=yes');
  args.push('--', host);
  return args;
}

function explain(text, o) {
  const who = `${+o.port && +o.port !== 22 ? `-p ${+o.port} ` : ''}${o.user ? o.user + '@' : ''}${o.host}`;
  const last = String(text).trim().split('\n').filter((l) => !/^(Warning: Permanently added|\*\*)/.test(l)).pop() || '';
  if (/permission denied|too many authentication/i.test(text)) return `SSH: ${o.host} refused the sign-in. Pelican uses your SSH keys and agent and cannot type a password. Try it in Terminal: ssh ${who}`;
  if (/host key verification failed|identification has changed/i.test(text)) return `SSH: the host key of ${o.host} does not match ~/.ssh/known_hosts. Check it in Terminal: ssh ${who}`;
  if (/could not resolve/i.test(text)) return `SSH: ${o.host} was not found.`;
  return `SSH: ${last || 'the connection ended'}`;
}

/** Opens a tunnel. Resolves with { port, close(), onDown(fn), lastError } once the local port answers. */
async function openSsh(o, target, { timeout = 25000 } = {}) {
  const local = await freePort();
  const p = spawn(BIN(), sshArgs(o, target, local), { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  let gone = false;
  let closing = false;
  const down = [];
  const t = { port: local, lastError: null, onDown: (fn) => down.push(fn), close: async () => { closing = true; p.kill('SIGTERM'); } };
  p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  p.on('error', (e) => { gone = true; err = e.message; });
  p.on('exit', () => {
    gone = true;
    if (closing) return;
    t.lastError = new Error(explain(err, o));
    for (const fn of down) fn(t.lastError);
  });
  const until = Date.now() + timeout;
  while (!gone && Date.now() < until) {
    if (await answers(local)) return t;
    await new Promise((r) => setTimeout(r, 80));
  }
  closing = true;
  p.kill('SIGTERM');
  throw new Error(gone ? explain(err, o) : `SSH: ${o.host} did not answer in time.`);
}

module.exports = { openSsh, sshArgs, explain };
