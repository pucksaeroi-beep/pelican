// The agent panel: chat with Claude about the open databases. Everything it does is visible: each query is a row that
// opens to show the SQL and its result, and access and changes are asked for in cards.
import { h, icon, clear, uid, fmtNum, fmtMs, ago } from '../ui/h.js';
import { Grid } from '../ui/grid.js';
import { contextMenu, popover, confirmBox, toast } from '../ui/overlay.js';
import { highlighted } from '../ui/code.js';
import { drawChart, chartMenu } from '../ui/chart.js';
import { render as markdown } from '../lib/markdown.js';
import { app, api } from '../app.js';
import { engineBadge } from './sidebar.js';

const MODELS = [['', 'Default model'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku (fastest)'], ['fable', 'Fable']];
const LEVELS = { ask: 'Ask first', off: 'No access', read: 'Read only', write: 'Read & write' };
export const modelName = (id) => { const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)/.exec(id || ''); return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}` : id || ''; };
const one = (s, n = 90) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };

/** What a tool call did, in words. */
function describe(p) {
  const i = p.input || {};
  const on = i.connection ? ` · ${i.connection}` : '';
  switch (p.name) {
    case 'query': case 'mongo_find': case 'mongo_aggregate': return ['table', one(i.sql || `${i.collection} ${JSON.stringify(i.filter || i.pipeline || {})}`)];
    case 'execute': case 'mongo_write': return ['edit', one(i.sql || `${i.collection}.${i.operation}`)];
    case 'explain': return ['plan', `Plan of ${one(i.sql, 70)}`];
    case 'list_connections': return ['database', 'Looked at the shared connections'];
    case 'list_tables': return ['folder', `Listed ${i.filter ? `tables like “${i.filter}”` : 'the tables'}${i.schema ? ` of ${i.schema}` : ''}${on}`];
    case 'search_schema': return ['search', `Searched table and column names for “${one(i.text, 40)}”${on}`];
    case 'describe_table': return ['column', `Read the structure of ${i.schema ? i.schema + '.' : ''}${i.table}`];
    case 'current_rows': return ['rows', 'Read the rows on screen'];
    case 'open_sql': return ['code', `Opened in the editor: ${one(i.sql, 60)}`];
    case 'open_table': return ['table', `Opened ${i.schema}.${i.table}${i.where ? ` where ${one(i.where, 50)}` : ''}`];
    case 'show_chart': return ['chart', `Chart: ${one(i.title, 60)}`];
    default: return ['terminal', p.name];
  }
}

export class AgentPanel {
  constructor({ onClose }) {
    this.chatId = uid('a');
    this.messages = [];
    this.list = h('div', { class: 'ag-list' });
    this.input = h('textarea', { class: 'ag-in', rows: 1, placeholder: 'Ask about your data…', spellcheck: false });
    this.sendBtn = h('button', { class: 'ag-send', title: 'Send (↵)', onclick: () => (this.busy ? api.agent.stop(this.chatId) : this.submit()) }, icon('send'));
    this.ctxEl = h('div', { class: 'ag-ctx' });
    this.meter = h('span', { class: 'ag-meter muted' });
    this.modelBtn = h('button', { class: 'btn sm ghost ag-model', title: 'Model', onclick: (e) => this.modelMenu(e) });
    this.el = h('aside', { class: 'agent' },
      h('div', { class: 'ag-head' }, icon('sparkles', 'ag-logo'), h('b', {}, 'Agent'), this.modelBtn, h('span', { class: 'grow' }), this.meter,
        h('button', { class: 'icon-btn', title: 'New chat', onclick: () => this.newChat() }, icon('plus')),
        h('button', { class: 'icon-btn', title: 'Earlier chats', onclick: (e) => this.history(e) }, icon('history')),
        h('button', { class: 'icon-btn', title: 'Agent settings', onclick: () => app.emit('cmd', 'settings', 'agent') }, icon('settings')),
        h('button', { class: 'icon-btn', title: 'Close (⇧⌘A)', onclick: onClose }, icon('x'))),
      this.list,
      h('div', { class: 'ag-foot' }, this.ctxEl, h('div', { class: 'ag-box' }, this.input, this.sendBtn)));
    const fit = () => { this.input.style.height = 'auto'; this.input.style.height = Math.min(180, this.input.scrollHeight) + 'px'; };
    this.input.addEventListener('input', () => { fit(); if (!this.warmed && this.input.value.length > 1) { this.warmed = true; api.agent.warm(this.chatId).catch(() => {}); } });
    this.fit = fit;
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.submit(); }
      if (e.key === 'Escape' && this.busy) { e.preventDefault(); api.agent.stop(this.chatId); }
    });
    this.list.addEventListener('scroll', () => { this.follow = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 60; }, { passive: true });
    this.follow = true;
    this.offs = [api.on.agentEvent((e) => this.hear(e)), api.on.mcpChanged((m) => { app.state.mcp = m; app.emit('mcp', m); }), app.on('mcp', () => this.drawContext()), app.on('tab-active', () => this.drawContext()), app.on('tab-changed', () => this.drawContext()), app.on('conn-state', () => this.drawContext()), app.on('settings', () => this.drawModel())];
    this.drawModel(); this.welcome(); this.drawContext();
    api.agent.status().then((s) => { this.cli = s.cli; if (!s.cli && !this.messages.length) this.welcome(); });
  }
  focus() { this.input.focus(); this.input.setSelectionRange(this.input.value.length, this.input.value.length); }

  // ---------- what the message is about ----------
  /** The active tab, unless the user switched it off with ×. */
  context() { return this.noContext ? null : app.context?.(); }
  level(connId) { return app.state.mcp.policies?.[connId]?.agent || 'ask'; }
  drawContext() {
    if (this.ctxT) return;
    this.ctxT = requestAnimationFrame(() => {
      this.ctxT = 0;
      clear(this.ctxEl);
      const c = app.context?.();
      if (!c?.conn) return;
      const lv = this.level(c.conn.id);
      this.ctxEl.append(h('button', { class: 'ag-chip lv-' + lv, title: 'What the agent may do on this connection', onclick: (e) => this.accessMenu(e, c.conn) }, engineBadge(c.conn.type, 'xs'), h('span', { class: 'ell' }, c.conn.name), h('span', { class: 'ag-lv' }, icon(lv === 'write' ? 'edit' : lv === 'read' ? 'eye' : 'lock'), LEVELS[lv]), icon('chevronDown')));
      if (c.label && lv !== 'off') {
        this.ctxEl.append(h('span', { class: 'ag-chip' + (this.noContext ? ' off' : ''), title: this.noContext ? 'What is on screen is not sent' : 'Sent with your message: the open tab, its filter or SQL, and the last error. Rows are only read when the agent asks for them.' }, icon(c.icon || 'table'), h('span', { class: 'ell' }, c.label),
          h('button', { class: 'chip-x', title: this.noContext ? 'Send it again' : 'Do not send what is on screen', onclick: () => { this.noContext = !this.noContext; this.drawContext(); } }, icon(this.noContext ? 'plus' : 'x'))));
      }
    });
  }
  accessMenu(e, conn) {
    const cur = this.level(conn.id);
    const set = async (v) => { const m = await api.mcp.set({ policy: { id: conn.id, value: { agent: v } } }); app.state.mcp = m; app.emit('mcp', m); };
    contextMenu({ anchor: e.currentTarget }, [{ header: `The agent on ${conn.name}` },
      ...[['ask', 'Ask me first'], ['read', 'Read only'], ['write', 'Read & write, I approve every change'], ['off', 'No access']].map(([v, l]) => ({ label: l, checked: cur === v, onClick: () => set(v) })),
      '-', { label: 'Limit it to some tables…', icon: 'filter', onClick: () => app.emit('mcp', { connId: conn.id }) }]);
  }
  drawModel() { const m = app.state.settings.agent?.model || ''; clear(this.modelBtn).append(MODELS.find(([v]) => v === m)?.[1].replace(/ .*/, '') || modelName(m), icon('chevronDown')); }
  modelMenu(e) {
    const cur = app.state.settings.agent?.model || '';
    contextMenu({ anchor: e.currentTarget }, MODELS.map(([v, l]) => ({ label: l, checked: v === cur, onClick: async () => { app.state.settings = await api.agent.settings({ model: v }); this.drawModel(); } })));
  }

  // ---------- chats ----------
  newChat() {
    this.chatId = uid('a'); this.messages = []; this.answer = null; this.warmed = false; this.follow = true;
    this.setBusy(false); this.meter.textContent = '';
    this.welcome(); this.focus();
  }
  async history(e) {
    const anchor = e.currentTarget;
    const items = await api.agent.list();
    const box = h('div', { class: 'ag-hist' });
    const pop = popover(anchor, box, { cls: 'ag-hist-pop' });
    const draw = () => {
      clear(box);
      if (!items.length) box.append(h('div', { class: 'muted pad' }, 'No chats yet'));
      for (const c of items) {
        box.append(h('div', { class: 'ag-hist-row' + (c.id === this.chatId ? ' on' : ''), onclick: () => { pop.close(); this.open(c.id); } }, h('span', { class: 'ell' }, c.title || 'Chat'), c.busy ? h('span', { class: 'spin' }) : null, h('span', { class: 'muted' }, ago(new Date(c.updated))),
          h('button', { class: 'icon-btn', title: 'Delete', onclick: async (ev) => { ev.stopPropagation(); await api.agent.remove(c.id); items.splice(items.indexOf(c), 1); if (c.id === this.chatId) this.newChat(); draw(); } }, icon('trash'))));
      }
    };
    draw();
  }
  async open(id) {
    const c = await api.agent.load(id);
    if (!c) return;
    this.chatId = id; this.messages = c.messages; this.warmed = false; this.answer = null; this.follow = true;
    clear(this.list);
    for (const m of c.messages) { if (m.role === 'user') this.addUser(m.text); else { const a = this.addAnswer(m); for (const p of m.parts) this.addPart(a, p); if (!(c.busy && m === c.messages[c.messages.length - 1])) this.closeAnswer(a); } }
    this.setBusy(!!c.busy);
    if (c.busy) this.answer = this.lastAnswer;
    for (const a of c.asks || []) this.addAsk(a);
    this.drawMeter(c.messages[c.messages.length - 1]);
    this.bottom();
  }

  welcome() {
    clear(this.list);
    const c = app.context?.();
    const table = c?.kind === 'table';
    const ideas = !c?.conn ? ['What can you do?'] : table ? [`What is in ${c.label}, and what stands out?`, 'Chart the most interesting trend in this table', 'Which columns look wrong or empty?']
      : c.kind === 'editor' && c.sql ? ['Explain this query', 'Make this query faster', 'What could go wrong with this query?'] : [`Give me a tour of ${c.conn.name}`, 'Find the tables about customers and orders', 'Which tables are the biggest, and why?'];
    this.list.append(h('div', { class: 'ag-hello' }, icon('sparkles', 'ag-big'), h('h3', {}, 'Ask about your data'),
      h('p', { class: 'muted' }, 'It finds the right tables, writes and runs the SQL, draws charts, and fixes queries that fail. It asks before it reads a connection for the first time and before every change.'),
      this.cli === null ? h('div', { class: 'ag-err' }, icon('warning'), h('div', {}, h('b', {}, 'Claude Code was not found on this Mac.'), h('div', {}, 'The agent runs on it, with the login you already have. ', h('button', { class: 'link', onclick: () => api.shell.open('https://claude.com/claude-code') }, 'Install Claude Code'), ', run “claude” once in Terminal to sign in, then reopen this panel.')))
        : h('div', { class: 'ag-ideas' }, ideas.map((t) => h('button', { onclick: () => { this.input.value = t; this.submit(); } }, t))),
      h('p', { class: 'muted sm' }, 'Runs on your own Claude Code. Rows the agent reads are sent to Claude.')));
  }

  // ---------- sending ----------
  /** From elsewhere in the app: put text in the box, or send it. */
  ask(text, send) {
    if (this.busy && send) { toast('The agent is still answering.', 'info'); return; }
    this.input.value = text; this.fit(); this.focus();
    if (send) this.submit();
  }
  async submit() {
    const text = this.input.value.trim();
    if (!text || this.busy) return;
    if (!this.messages.length) clear(this.list);
    this.input.value = ''; this.fit();
    this.messages.push({ role: 'user', text });
    this.addUser(text);
    this.follow = true;
    this.setBusy(true);
    const c = this.context();
    try {
      await api.agent.send(this.chatId, text, c && { conn: { id: c.conn?.id, name: c.conn?.name, type: c.conn?.type, version: app.state.live.get(c.conn?.id) }, db: c.db, schema: c.schema, tab: c.tab, sql: c.sql, selection: c.selection, error: c.error, columns: c.columns });
    } catch (e) { this.setBusy(false); this.list.append(this.errorCard({ message: e.message })); this.bottom(); }
  }
  setBusy(on) {
    this.busy = on;
    this.el.classList.toggle('busy', on);
    clear(this.sendBtn).append(icon(on ? 'stop' : 'send'));
    this.sendBtn.title = on ? 'Stop (Esc)' : 'Send (↵)';
    app.emit('agent-busy', on);
  }

  // ---------- answers ----------
  hear(e) {
    if (e.chat !== this.chatId) { if (e.type === 'ask') toast('The agent is waiting for an answer in another chat.', 'info', 4000); return; }
    if (e.type === 'start') { this.answer = this.addAnswer({ parts: [] }); this.setBusy(true); this.think(true); return; }
    const a = this.answer;
    if (!a) return;
    switch (e.type) {
      case 'thinking': this.think(true); break;
      case 'text': { this.think(false); let p = a.m.parts[a.m.parts.length - 1]; if (p?.t !== 'text') { p = { t: 'text', text: '' }; a.m.parts.push(p); this.addPart(a, p); } p.text += e.delta; this.redrawText(p); break; }
      case 'tool': a.m.parts.push(e.part); this.addPart(a, e.part); this.think(false); break;
      case 'tool-done': { const p = a.m.parts.find((x) => x.id === e.part.id); if (p) { Object.assign(p, e.part); p.el?.replaceWith(p.el = this.toolRow(p)); } this.think(true); break; }
      case 'chart': a.m.parts.push(e.part); this.addPart(a, e.part); break;
      case 'ask': this.think(false); this.addAsk(e.ask); break;
      case 'ask-done': this.asks?.get(e.id)?.(e.decision); this.think(true); break;
      case 'error': this.addPart(a, { t: 'error', message: e.message, detail: e.detail, fix: e.fix }); break;
      case 'limit': this.meter.title = `${Math.round(e.used * 100)}% of your 5-hour Claude limit is used${e.resetsAt ? `, it resets at ${new Date(e.resetsAt * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : ''}`; this.meter.classList.add('warn'); this.limit = Math.round(e.used * 100); break;
      case 'done': Object.assign(a.m, { model: e.model, tokens: e.tokens, window: e.window, ms: e.ms, stopped: e.stopped }); this.think(false); this.closeAnswer(a); this.messages.push(a.m); this.answer = null; this.setBusy(false); this.drawMeter(a.m); break;
      default: break;
    }
    this.bottom();
  }
  drawMeter(m) {
    const pct = m?.tokens && m.window ? Math.round((m.tokens / m.window) * 100) : 0;
    this.meter.textContent = [pct >= 5 ? `${pct}% full` : '', this.limit ? `limit ${this.limit}%` : ''].filter(Boolean).join(' · ');
    if (!this.limit) this.meter.title = pct ? `This chat uses ${fmtNum(m.tokens)} of ${fmtNum(m.window)} tokens. Type /compact to shorten it, or start a new chat.` : '';
  }
  bottom() { if (this.follow) this.list.scrollTop = this.list.scrollHeight; }
  think(on) {
    const a = this.answer;
    if (!a) return;
    if (on && !a.think) { a.think = h('div', { class: 'ag-think' }, h('span', { class: 'spin' }), 'Working…'); a.body.append(a.think); } else if (on) a.body.append(a.think);
    else if (a.think) { a.think.remove(); a.think = null; }
  }
  addUser(text) { this.list.append(h('div', { class: 'ag-user' }, h('div', {}, text))); }
  addAnswer(m) {
    const body = h('div', { class: 'ag-body' });
    const el = h('div', { class: 'ag-answer' }, body);
    this.list.append(el);
    return (this.lastAnswer = { m, el, body });
  }
  closeAnswer(a) {
    const { m } = a;
    const text = m.parts.filter((p) => p.t === 'text').map((p) => p.text).join('\n\n').trim();
    a.el.append(h('div', { class: 'ag-meta muted' }, [m.stopped && 'stopped', modelName(m.model), m.ms && fmtMs(m.ms)].filter(Boolean).join(' · '),
      text ? h('button', { class: 'icon-btn', title: 'Copy the answer', onclick: () => { api.clipboard.write(text); toast('Copied', 'ok', 1200); } }, icon('copy')) : null));
  }
  addPart(a, p) {
    if (p.t === 'text') { p.el = h('div', { class: 'md' }); p.conn = this.connOf(a.m); this.drawText(p); } else if (p.t === 'tool') p.el = this.toolRow(p);
    else if (p.t === 'chart') { p.el = h('div', { class: 'ag-chart' }); this.chart(p); } else if (p.t === 'error') p.el = this.errorCard(p);
    else return;
    a.body.append(p.el);
    if (a.think) a.body.append(a.think);
  }
  /** The connection an answer is about: the one it used last, or the one on screen. */
  connOf(m) {
    for (const p of [...m.parts].reverse()) {
      const c = p.t === 'tool' && p.input?.connection && app.state.connections.find((x) => x.name === p.input.connection || x.id === p.input.connection);
      if (c) return { connId: c.id, db: c.type === 'postgres' ? p.input.database || c.database || 'postgres' : null, schema: p.input.schema || null };
    }
    const c = app.context?.();
    return c?.conn ? { connId: c.conn.id, db: c.db, schema: c.schema } : null;
  }
  redrawText(p) { p.raf ||= requestAnimationFrame(() => { p.raf = 0; this.drawText(p); this.bottom(); }); }
  drawText(p) { clear(p.el).append(markdown(p.text, { onLink: (u) => api.shell.open(u), codeBlock: (b) => this.code(b, p.conn) })); }
  code(b, at) {
    const conn = app.conn(at?.connId);
    const sql = /^(sql|pgsql|postgres|postgresql|mysql|sqlite|db2|plsql|)$/.test(b.lang || '') && /\b(select|with|insert|update|delete|create|alter|drop|explain|merge|truncate|show)\b/i.test(b.code);
    const mongo = /^(js|javascript|mongo|mongosh|mongodb)$/.test(b.lang || '') && /\bdb\./.test(b.code);
    const run = (r) => app.emit('open-editor', { ...at, text: b.code, run: r });
    return h('div', { class: 'ag-code' },
      h('div', { class: 'ag-code-bar' }, h('span', { class: 'muted' }, b.lang || 'text'), h('span', { class: 'grow' }),
        (sql || mongo) && at && b.closed !== false ? [h('button', { class: 'btn sm ghost', title: 'Run it in a new editor tab', onclick: () => run(true) }, icon('play'), 'Run'), h('button', { class: 'btn sm ghost', title: 'Open it in a new editor tab', onclick: () => run(false) }, icon('code'), 'Open')] : null,
        h('button', { class: 'icon-btn', title: 'Copy', onclick: () => { api.clipboard.write(b.code); toast('Copied', 'ok', 1200); } }, icon('copy'))),
      h('pre', {}, sql || mongo ? highlighted(b.code, mongo ? 'mongo' : app.dialectOf(conn?.type) || 'pg') : b.code));
  }
  toolRow(p) {
    const [ic, text] = describe(p);
    const running = p.ok === undefined;
    const tail = running ? h('span', { class: 'spin' }) : p.ok ? h('span', { class: 'muted' }, [p.rows != null ? `${fmtNum(p.rows)} row${p.rows === 1 ? '' : 's'}` : '', p.ms != null ? fmtMs(p.ms) : ''].filter(Boolean).join(' · ')) : h('span', { class: 'err-text' }, p.denied ? 'not allowed' : 'failed');
    const sql = p.input?.sql;
    const more = sql || p.error || p.result;
    const el = h('div', { class: 'ag-tool' + (running ? ' running' : p.ok ? '' : ' bad') + (p.name === 'execute' || p.name === 'mongo_write' ? ' write' : '') });
    const head = h('button', { class: 'ag-tool-h', onclick: () => { if (!more) return; p.open = !p.open; draw(); } }, icon(ic), h('span', { class: 'ell' + (sql ? ' mono' : '') }, text), tail, more ? icon('chevronRight', 'ag-tw') : null);
    const draw = () => {
      el.classList.toggle('open', !!p.open);
      while (el.childNodes.length > 1) el.lastChild.remove();
      if (!p.open) return;
      const at = this.connOf({ parts: [p] });
      if (p.error) el.append(h('div', { class: 'ag-tool-err' }, p.error));
      if (sql) el.append(this.code({ code: sql, lang: 'sql' }, at));
      if (p.result?.columns?.length) {
        const g = new Grid({ mode: 'local' });
        el.append(h('div', { class: 'ag-grid', style: { height: Math.min(260, 40 + p.result.rows.length * 26) + 'px' } }, g.el));
        g.setData({ columns: p.result.columns, rows: p.result.rows });
        if (p.result.total > p.result.rows.length) el.append(h('div', { class: 'muted sm ag-more' }, `The first ${p.result.rows.length} of ${fmtNum(p.result.total)} rows`));
      }
    };
    el.append(head);
    if (p.open) draw();
    return el;
  }
  chart(p) {
    const host = h('div', {});
    let c;
    p.el.append(host, h('div', { class: 'ag-chart-bar' }, h('span', { class: 'grow' }),
      h('button', { class: 'btn sm ghost', title: 'Open the query in the editor', onclick: () => app.emit('open-editor', { connId: p.connId, db: p.db, schema: p.schema, text: p.sql, run: true }) }, icon('table'), 'Rows'),
      h('button', { class: 'icon-btn', title: 'Copy or save the chart', onclick: (e) => chartMenu({ anchor: e.currentTarget }, c, p.title) }, icon('more'))));
    requestAnimationFrame(() => { c = drawChart(host, { ...p, agg: 'none' }, { height: 250 }); this.bottom(); });
  }
  errorCard(e) {
    return h('div', { class: 'ag-err' }, icon('warning'), h('div', {}, h('div', {}, e.message), e.detail && e.detail !== e.message ? h('div', { class: 'muted sm' }, e.detail) : null,
      e.fix === 'login' ? h('button', { class: 'btn sm', onclick: () => app.emit('cmd', 'settings', 'agent') }, 'Agent settings…') : null));
  }

  // ---------- cards that wait for the user ----------
  addAsk(a) {
    this.asks ||= new Map();
    const conn = app.conn(a.connId);
    const name = h('b', {}, a.connection);
    const say = (d) => api.agent.answer(a.id, d);
    const btn = (label, d, cls = '') => h('button', { class: 'btn sm ' + cls, onclick: () => say(d) }, label);
    const guard = conn?.guard ? h('div', { class: 'ag-warn' }, icon('warning'), 'This connection is marked as production.') : null;
    const card = h('div', { class: 'ag-ask' + (a.kind === 'write' ? ' write' : '') });
    if (a.kind === 'access') {
      card.append(h('div', { class: 'ag-ask-t' }, engineBadge(a.type || conn?.type), a.need === 'write' ? h('span', {}, 'Let the agent change data on ', name, '?') : h('span', {}, 'Let the agent read ', name, '?')),
        h('div', { class: 'muted' }, a.need === 'write' ? 'You still approve every statement before it runs.' : 'It can look at tables and run queries that only read. The rows it reads are sent to Claude.'), guard,
        h('div', { class: 'ag-ask-b' }, a.need === 'write' ? btn('Allow changes', 'write', 'primary') : [btn('Read only', 'read', 'primary'), conn?.readOnly ? null : btn('Read & write', 'write')], btn('Not now', 'deny', 'ghost')));
    } else {
      card.append(h('div', { class: 'ag-ask-t' }, engineBadge(a.type || conn?.type), h('span', {}, 'Run this on ', name, '?')), h('pre', { class: 'ag-ask-sql' }, highlighted(a.sql, app.dialectOf(a.type || conn?.type) || 'pg')),
        a.danger ? h('div', { class: 'ag-warn' }, icon('warning'), a.danger) : null, guard,
        h('div', { class: 'ag-ask-b' }, btn('Run it', 'once', a.danger ? 'danger' : 'primary'), a.danger || conn?.guard ? null : btn('Run, and don’t ask again in this chat', 'chat'), btn('No', 'deny', 'ghost')));
    }
    (this.answer?.body || this.list).append(card);
    this.asks.set(a.id, (d) => {
      this.asks.delete(a.id);
      const yes = !['deny', 'timeout'].includes(d);
      card.replaceWith(h('div', { class: 'ag-said ' + (yes ? 'yes' : 'no') }, icon(yes ? 'check' : 'x'),
        a.kind === 'access' ? (yes ? `You gave ${d === 'write' ? 'read & write' : 'read'} access to ${a.connection}` : `You did not share ${a.connection}`) : yes ? 'You approved the change' : d === 'timeout' ? 'Nobody answered, so nothing was changed' : 'You declined the change'));
    });
    this.follow = true;
    this.bottom();
    app.emit('agent-asks');
  }
  async clearAll() { if (await confirmBox({ title: 'Delete all chats?', message: 'Every agent chat on this Mac will be deleted.', ok: 'Delete', danger: true })) { for (const c of await api.agent.list()) await api.agent.remove(c.id); this.newChat(); } }
}
