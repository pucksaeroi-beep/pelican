#!/usr/bin/env node
// Stands in for the Claude Code CLI in tests: speaks its JSON lines on stdin / stdout and calls the MCP server it was
// given for real. A message is a script: lines "CALL tool {json}" are tool calls, "SLEEP ms" waits, anything else is said.
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
const srv = JSON.parse(fs.readFileSync(arg('--mcp-config'), 'utf8')).mcpServers.pelican;
const session_id = arg('--resume') || 'sess-1';
const out = (o) => process.stdout.write(JSON.stringify({ session_id, ...o }) + '\n');
let n = 0;
const rpc = async (method, params) => (await (await fetch(srv.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...srv.headers }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) })).json()).result;
let queue = Promise.resolve();
rl.on('line', (l) => { const m = JSON.parse(l); if (m.type === 'user') queue = queue.then(() => turn(String(m.message.content))); });
rl.on('close', () => queue.then(() => process.exit(0)));
async function turn(text) {
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: { elicitation: {} } });
  const tools = (await rpc('tools/list')).tools.map((t) => t.name);
  out({ type: 'system', subtype: 'init', model: arg('--model') || 'claude-test-1', tools, mcp_servers: [{ name: 'pelican', status: 'connected' }] });
  if (text.includes('FAIL')) { out({ type: 'result', is_error: true, result: 'Invalid API key · Please run /login' }); return; }
  const say = (t) => { out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } }); out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } }); };
  for (const line of text.split('\n')) {
    const call = /^CALL (\w+) (.*)$/.exec(line);
    if (/^SLEEP/.test(line)) { await new Promise((r) => setTimeout(r, +line.slice(6))); continue; }
    if (!call) { say(line === 'ARGS' ? JSON.stringify(process.argv.slice(2)) : line === 'TOOLS' ? tools.join(' ') : line); continue; }
    const id = `toolu_${++n}`;
    out({ type: 'assistant', message: { model: 'claude-test-1', content: [{ type: 'tool_use', id, name: 'mcp__pelican__' + call[1], input: JSON.parse(call[2]) }], usage: { input_tokens: 10, output_tokens: 5 } } });
    const r = await rpc('tools/call', { name: call[1], arguments: JSON.parse(call[2]), _meta: { 'claudecode/toolUseId': id } });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !!r.isError, content: r.content }] } });
    say(`→ ${r.content[0].text}`);
  }
  out({ type: 'result', is_error: false, result: 'ok', total_cost_usd: 0.01, modelUsage: { 'claude-test-1': { contextWindow: 200000 } } });
}
