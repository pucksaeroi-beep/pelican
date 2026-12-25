// Compare two schemas, for example development and production: what is missing, what is extra, what differs, and the
// statements that make B look like A.
import { h, icon, clear, fmtNum, debounce } from '../ui/h.js';
import { createEditor } from '../ui/code.js';
import { PlacePicker } from '../ui/place.js';
import { app, api } from '../app.js';

const STATUS = { 'only-a': ['Missing in B', 'add'], 'only-b': ['Only in B', 'del'], changed: ['Different', 'mod'], same: ['Same', 'same'] };

export class CompareView {
  constructor({ a = {}, b = {} } = {}) {
    this.title = 'Compare schemas';
    this.iconName = 'compare';
    this.show = 'diff'; this.picked = new Set(); this.q = '';
    const sql = (c) => c.type !== 'mongo';
    const other = app.state.connections.find((c) => sql(c) && c.id !== a.connId && c.type === app.conn(a.connId)?.type);
    this.a = new PlacePicker({ at: a, filter: sql }); this.b = new PlacePicker({ at: b.connId ? b : { connId: other?.id || a.connId }, filter: sql });
    this.goBtn = h('button', { class: 'btn primary', onclick: () => this.run() }, icon('compare'), 'Compare');
    this.search = h('input', { class: 'input sm', placeholder: 'Filter tables', spellcheck: false, oninput: debounce(() => { this.q = this.search.value.toLowerCase(); this.draw(); }, 100) });
    this.tools = h('div', { class: 'cmp-tools' });
    this.list = h('div', { class: 'cmp-list' });
    this.sqlHost = h('div', { class: 'cmp-sql' });
    this.el = h('div', { class: 'view cmp' },
      h('div', { class: 'cmp-top' }, h('div', { class: 'cmp-side' }, h('b', {}, 'A · how it should be'), this.a.el), h('button', { class: 'icon-btn cmp-swap', title: 'Swap A and B', onclick: () => this.swap() }, icon('transfer')), h('div', { class: 'cmp-side' }, h('b', {}, 'B · to be changed'), this.b.el), this.goBtn),
      this.tools, h('div', { class: 'cmp-split' }, this.list, this.sqlHost));
    this.list.append(h('div', { class: 'muted pad' }, 'Pick two schemas and press Compare. Nothing is changed: you get a list of differences and a script to look at.'));
  }
  spec() { return { a: this.a.at, b: this.b.at }; }
  key() { return 'compare'; }
  static keyFor() { return 'compare'; }
  context() { const c = this.b.conn; return { connId: c?.id, db: this.b.at.db, schema: this.b.at.schema, tab: 'schema comparison' }; }
  async swap() { const [a, b] = [{ ...this.a.at }, { ...this.b.at }]; for (const [p, at] of [[this.a, b], [this.b, a]]) { p.at = at; p.connSel.value = at.connId; await p.load('connId'); } if (this.result) this.run(); }
  async run() {
    if (this.a.at.connId === this.b.at.connId && this.a.at.db === this.b.at.db && this.a.at.schema === this.b.at.schema) { clear(this.list).append(h('div', { class: 'muted pad' }, 'A and B are the same schema.')); return; }
    this.goBtn.disabled = true;
    const n = h('span', {}, 'Reading both schemas…');
    clear(this.list).append(h('div', { class: 'muted pad' }, h('span', { class: 'spin' }), ' ', n)); clear(this.tools);
    const off = api.on.compareProgress((e) => { n.textContent = `Reading both schemas… ${fmtNum(e.done)} tables`; });
    try { this.result = await api.compare.run({ a: this.a.at, b: this.b.at }); this.picked = new Set(this.result.tables.filter((t) => t.sql.some((s) => !/^--/.test(s)) || t.after).map((t) => t.name)); this.draw(); this.script(); } catch (e) { clear(this.list).append(h('div', { class: 'err-text pad' }, icon('warning'), e.message)); } finally { off(); this.goBtn.disabled = false; }
  }
  draw() {
    const r = this.result;
    if (!r) return;
    const s = r.summary; const diff = s.changed + s.onlyA + s.onlyB;
    const seg = h('div', { class: 'seg sm' }, [['diff', `Differences (${diff})`], ['all', `All (${r.tables.length})`]].map(([v, l]) => h('button', { class: this.show === v ? 'on' : '', onclick: () => { this.show = v; this.draw(); } }, l)));
    clear(this.tools).append(seg, this.search, h('span', { class: 'muted' }, diff ? [s.onlyA && `${s.onlyA} missing in B`, s.changed && `${s.changed} different`, s.onlyB && `${s.onlyB} only in B`].filter(Boolean).join(' · ') : 'The two schemas have the same structure.'), h('span', { class: 'grow' }),
      r.engine ? h('button', { class: 'btn sm', onclick: () => app.emit('open-editor', { ...this.b.at, text: this.sql || '' }) }, icon('code'), 'Open the script in an editor on B') : h('span', { class: 'muted sm' }, 'Different kinds of databases: types are compared loosely, and there is no script.'));
    clear(this.list);
    const rows = r.tables.filter((t) => (this.show === 'all' || t.status !== 'same') && (!this.q || t.name.toLowerCase().includes(this.q)));
    for (const t of rows) {
      const [label, cls] = STATUS[t.status];
      const can = r.engine && (t.sql.length || t.after);
      const box = can ? h('input', { type: 'checkbox', checked: this.picked.has(t.name), title: 'Put it in the script' }) : h('span', { class: 'cmp-nobox' });
      box.addEventListener?.('change', () => { if (box.checked) this.picked.add(t.name); else this.picked.delete(t.name); this.script(); });
      this.list.append(h('div', { class: 'cmp-t ' + cls }, h('div', { class: 'cmp-h' }, box, icon(t.kind === 'view' ? 'view' : 'table'), h('b', {}, t.name), h('span', { class: 'cmp-s' }, label)), t.changes.length ? h('ul', {}, t.changes.map((c) => h('li', { class: /^\+|missing/i.test(c.text) ? 'plus' : /^−|only in B/.test(c.text) ? 'minus' : '' }, c.text))) : null));
    }
    if (!rows.length) this.list.append(h('div', { class: 'muted pad' }, diff ? 'Nothing matches' : 'No differences.'));
  }
  async script() {
    const r = this.result;
    if (!r?.engine) { this.sqlHost.style.display = 'none'; return; }
    this.sqlHost.style.display = '';
    const body = await api.compare.script(r, [...this.picked]);
    this.sql = `-- Makes ${this.b.conn.name}${this.b.at.schema ? '.' + this.b.at.schema : ''} (B) look like ${this.a.conn.name}${this.a.at.schema ? '.' + this.a.at.schema : ''} (A).\n-- Read it before you run it. Statements that remove something are commented out.\n\n${body.trim() || '-- nothing to change'}\n`;
    if (!this.ed) this.ed = createEditor({ parent: this.sqlHost, doc: this.sql, lang: app.dialectOf(this.b.conn.type), readOnly: true, fontSize: 12 });
    else { this.ed.setLang(app.dialectOf(this.b.conn.type)); this.ed.text = this.sql; }
  }
  command(cmd) { if (cmd === 'refresh') { this.run(); return true; } if (cmd === 'find') { this.search.focus(); return true; } return false; }
  destroy() { this.ed?.destroy(); }
}
