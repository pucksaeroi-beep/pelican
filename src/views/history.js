// The bottom panel: Query Manager (every statement Pelican ran: you, table views, AI) and saved queries.
import { h, icon, clear, fmtNum, fmtMs, timeOf, debounce } from '../ui/h.js';
import { contextMenu, confirmBox, promptBox, toast } from '../ui/overlay.js';
import { VList } from '../ui/vlist.js';
import { app, api } from '../app.js';
import { engineBadge } from './sidebar.js';

const KINDS = [['all', 'All'], ['user', 'Editor'], ['table', 'Table views'], ['ai', 'AI'], ['err', 'Errors']];
const TAGS = { user: 'SQL', table: 'Table', mcp: 'AI', agent: 'Agent' };
const one = (s) => (s || '').slice(0, 600).replace(/\s+/g, ' ');

export class HistoryPanel {
  constructor() {
    this.items = null; // read from disk the first time the panel is open
    this.fresh = []; // what ran before that
    this.shown = [];
    this.saved = [];
    this.mode = 'history';
    this.kind = 'all';
    this.q = '';
    this.search = h('input', { class: 'input sm', placeholder: 'Search', spellcheck: false, oninput: debounce(() => { this.q = this.search.value.toLowerCase(); this.render(); }, 100) });
    this.tabs = h('div', { class: 'dock-tabs' });
    this.kindsEl = h('div', { class: 'seg' });
    this.head = h('div', { class: 'qm-head' });
    this.scroller = h('div', { class: 'qm-list' });
    this.empty = h('div', { class: 'muted qm-empty' });
    this.count = h('span', { class: 'muted' });
    this.clearBtn = h('button', { class: 'icon-btn', title: 'Clear history', onclick: async () => { if (await confirmBox({ title: 'Clear the query history?', message: 'Every entry in the Query Manager will be deleted. Saved queries stay.', ok: 'Clear', danger: true })) { await api.history.clear(); this.items = []; this.render(); } } }, icon('trash'));
    this.el = h('div', { class: 'dock' },
      h('div', { class: 'dock-head' }, this.tabs, this.kindsEl, h('div', { class: 'qm-search' }, icon('search'), this.search), this.count, h('span', { class: 'grow' }), this.clearBtn,
        h('button', { class: 'icon-btn', title: 'Hide (⌘J)', onclick: () => app.emit('cmd', 'toggle-history') }, icon('x'))),
      this.head, this.scroller, this.empty);
    this.list = new VList({ scroller: this.scroller, height: 23, render: (i) => (this.mode === 'saved' ? this.savedRow(this.shown[i], i) : this.row(this.shown[i], i)) });
    this.scroller.addEventListener('dblclick', (e) => { const x = this.shown[this.list.indexOf(e)]; if (x) this.open(x); });
    this.scroller.addEventListener('contextmenu', (e) => { const x = this.shown[this.list.indexOf(e)]; if (x) contextMenu(e, this.menu(x)); });
    api.on.history((e) => { const l = this.items || this.fresh; l.push(e); if (l.length > 5000) l.shift(); if (this.visible && this.mode === 'history') this.scheduleRender(); });
    app.on('saved', () => this.loadSaved());
  }
  /** The panel does nothing while it is closed. */
  async show(on, mode) {
    this.visible = on;
    if (mode) this.mode = mode;
    if (!on) return;
    if (!this.items) { const list = await api.history.list(); const known = new Set(list.slice(-200).map((e) => e.id)); this.items = [...list, ...this.fresh.filter((e) => !known.has(e.id))]; this.fresh = []; }
    await this.loadSaved();
  }
  async loadSaved() { this.saved = await api.saved.list(); if (this.visible) this.render(); }
  scheduleRender() { this.t ||= setTimeout(() => { this.t = null; this.render(); }, 150); }
  render() {
    if (!this.visible || !this.items) return;
    const saved = this.mode === 'saved';
    clear(this.tabs).append([['history', 'history', 'Query Manager'], ['saved', 'star', `Saved queries${this.saved.length ? ` (${this.saved.length})` : ''}`]].map(([k, ic, l]) => h('button', { class: 'dock-title' + (this.mode === k ? ' on' : ''), onclick: () => { this.mode = k; this.scroller.scrollTop = 0; this.render(); } }, icon(ic), l)));
    this.kindsEl.style.display = this.clearBtn.style.display = saved ? 'none' : '';
    clear(this.kindsEl).append(KINDS.map(([k, l]) => h('button', { class: this.kind === k ? 'on' : '', onclick: () => { this.kind = k; this.render(); } }, l)));
    const { q } = this;
    if (saved) {
      clear(this.head).append(h('span', { class: 'sv-name' }, 'Name'), h('span', { class: 'qm-text' }, 'Query'), h('span', { class: 'qm-conn' }, 'Connection'), h('span', { class: 'qm-time' }, 'Changed'));
      this.shown = this.saved.filter((s) => !q || s.name.toLowerCase().includes(q) || s.sql.toLowerCase().includes(q)).sort((a, b) => a.name.localeCompare(b.name));
      this.count.textContent = '';
      this.empty.textContent = this.saved.length ? 'Nothing matches' : 'Save a query with ⌘S in the SQL editor, or with a right-click in the Query Manager.';
    } else {
      clear(this.head).append(h('span', { class: 'qm-time' }, 'Time'), h('span', { class: 'qm-type' }, 'Type'), h('span', { class: 'qm-text' }, 'Text'), h('span', { class: 'qm-num' }, 'Duration'), h('span', { class: 'qm-num' }, 'Rows'), h('span', { class: 'qm-res' }, 'Result'), h('span', { class: 'qm-conn' }, 'Connection'));
      const k = this.kind;
      this.shown = [];
      for (let i = this.items.length - 1; i >= 0; i--) {
        const e = this.items[i];
        if (k === 'err' ? e.result === 'ok' : k === 'ai' ? e.type !== 'mcp' && e.type !== 'agent' : k !== 'all' && e.type !== k) continue;
        if (q && !(e.sql || '').toLowerCase().includes(q) && !(e.connName || '').toLowerCase().includes(q)) continue;
        this.shown.push(e);
      }
      this.count.textContent = `${fmtNum(this.shown.length)} entries`;
      this.empty.textContent = this.items.length ? 'Nothing matches' : 'Queries you run appear here';
    }
    this.empty.style.display = this.shown.length ? 'none' : '';
    this.list.set(this.shown.length);
  }
  row(e, i) {
    const ok = e.result === 'ok';
    return h('div', { class: 'qm-row' + (ok ? '' : ' err') + (i % 2 ? '' : ' odd'), title: (e.sql || '').slice(0, 2000) },
      h('span', { class: 'qm-time' }, timeOf(e.time)),
      h('span', { class: 'qm-type' }, h('span', { class: 'tag ' + (e.type === 'agent' ? 'mcp' : e.type) }, TAGS[e.type] || e.type)),
      h('span', { class: 'qm-text mono' }, one(e.sql)),
      h('span', { class: 'qm-num' }, fmtMs(e.ms)),
      h('span', { class: 'qm-num' }, e.rows != null ? fmtNum(e.rows) : ''),
      h('span', { class: 'qm-res' + (ok ? ' ok' : '') }, ok ? 'Success' : e.result),
      h('span', { class: 'qm-conn' }, e.connType ? engineBadge(e.connType, 'xs') : null, e.connName || ''));
  }
  savedRow(s, i) {
    const c = app.conn(s.connId);
    return h('div', { class: 'qm-row' + (i % 2 ? '' : ' odd'), title: s.sql.slice(0, 2000) }, h('span', { class: 'sv-name' }, icon('star'), s.name), h('span', { class: 'qm-text mono' }, one(s.sql)),
      h('span', { class: 'qm-conn' }, c ? [engineBadge(c.type, 'xs'), c.name] : h('span', { class: 'muted' }, 'any')), h('span', { class: 'qm-time' }, timeOf(s.updated)));
  }
  open(e, run) { app.emit('open-editor', { connId: app.conn(e.connId) ? e.connId : undefined, db: e.db, schema: e.schema, text: e.sql, run, title: e.name, savedId: this.mode === 'saved' ? e.id : undefined }); }
  menu(e) {
    const base = [
      { label: 'Open in new editor', icon: 'code', onClick: () => this.open(e) },
      { label: 'Run in new editor', icon: 'play', onClick: () => this.open(e, true) },
      { label: 'Insert into current editor', onClick: () => app.emit('insert-text', e.sql) },
      '-',
      { label: 'Copy query', icon: 'copy', onClick: () => api.clipboard.write(e.sql || '') },
    ];
    if (this.mode === 'saved') {
      return [...base, '-', { label: 'Rename…', icon: 'edit', onClick: async () => { const name = await promptBox({ title: 'Rename query', label: 'Name', value: e.name, ok: 'Rename' }); if (name?.trim()) { await api.saved.save({ ...e, name }); app.emit('saved'); } } },
        { label: 'Delete', icon: 'trash', danger: true, onClick: async () => { await api.saved.delete(e.id); app.emit('saved'); } }];
    }
    return [...base, e.result !== 'ok' ? { label: 'Copy error', onClick: () => api.clipboard.write(e.result || '') } : null,
      e.result !== 'ok' ? { label: 'Ask the agent to fix it', icon: 'sparkles', onClick: () => app.emit('ask-agent', { at: { connId: e.connId, db: e.db, schema: e.schema }, send: true, text: `Fix this query.\n\n\`\`\`sql\n${e.sql}\n\`\`\`\n\nError: ${e.result}` }) } : null,
      '-', { label: 'Save query…', icon: 'star', onClick: () => saveQuery(e) }];
  }
}

/** Ask for a name and keep the query. Returns the saved entry, or null. */
export async function saveQuery({ id, name, sql, connId, db, schema }) {
  if (!sql?.trim()) { toast('There is nothing to save yet.', 'info', 1800); return null; }
  const n = await promptBox({ title: 'Save query', label: 'Name', value: name || one(sql).slice(0, 40), ok: 'Save' });
  if (n == null) return null;
  const s = await api.saved.save({ id, name: n, sql, connId, db, schema });
  app.emit('saved');
  toast(`Saved “${s.name}”. Find it with ⌘P or in the bottom panel (⌘J).`, 'ok', 2600);
  return s;
}
