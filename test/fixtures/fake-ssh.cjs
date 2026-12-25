#!/usr/bin/env node
// Stands in for ssh in tests: forwards -L like the real one, or fails the way ssh does.
const net = require('net');
const a = process.argv.slice(2);
const host = a[a.length - 1];
if (host === 'denied') { process.stderr.write('someone@denied: Permission denied (publickey).\n'); process.exit(255); }
const [lh, lp, th, tp] = a[a.indexOf('-L') + 1].split(':');
setTimeout(() => {
  net.createServer((c) => { const t = net.connect(+tp, th); c.pipe(t).pipe(c); t.on('error', () => c.destroy()); c.on('error', () => t.destroy()); }).listen(+lp, lh);
}, 150);
if (host === 'dies') setTimeout(() => { process.stderr.write('client_loop: send disconnect: Broken pipe\n'); process.exit(255); }, 600);
