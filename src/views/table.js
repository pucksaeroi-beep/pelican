// A table (or collection) tab: Data, Columns, Indexes & keys, DDL, Partitions.
import { h, icon, clear, fmtNum, fmtMs, ago, fmtBytes } from '../ui/h.js';
import { Grid, display } from '../ui/grid.js';
import { contextMenu, toast } from '../ui/overlay.js';
import { createEditor, createLineEditor } from '../ui/code.js';
import { RowEditor } from '../ui/rowedit.js';
import { app, api } from '../app.js';
import { engineBadge } from './sidebar.js';

const FILTER_HISTORY = 'pelican.filters';
export const EVERY = [[0, 'Off'], [5, 'Every 5 seconds'], [15, 'Every 15 seconds'], [60, 'Every minute'], [300, 'Every 5 minutes']];

/** Count · Sum · Avg · Min · Max of the selected cells, for a footer. */
export function statsText(s) {
  if (!s) return '';
  const n = (x) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format(x);
  return `${fmtNum(s.cells)} cells` + (s.nums > 1 ? ` · Sum ${n(s.sum)} · Avg ${n(s.avg)} · Min ${n(s.min)} · Max ${n(s.max)}` : '');
}

export class TableView {
  constructor(addr, state = {}) {
    this.addr = addr; // { connId, db, schema, table, kind }
    this.conn = app.conn(addr.connId);
    this.mongo = this.conn.type === 'mongo';
    this.dialect = app.dialectOf(this.conn.type);
    this.title = addr.table;
    this.iconName = TableView.iconFor(addr);
    this.pageSize = app.state.settings.pageSize || 200;
    this.state = { where: state.where || '', filters: state.filters || [], order: state.order || [], offset: 0 };
    this.sub = addr.tab || 'data';
    this.keys = { out: [], in: [] };

    this.edit = new RowEditor({ conn: this.conn, target: this.base(), why: () => (addr.kind === 'view' ? 'Views are read-only here — open the table it reads from to edit.' : null),
      reload: () => this.load({ refresh: true, discard: true, keepScroll: true }), onState: () => app.emit('tab-changed') });
    this.grid = new Grid({
      mode: 'server', dialect: this.dialect, tableName: app.qualified(this.conn, addr.schema, addr.table),
      onQuery: async ({ order, filters }) => {
        if (!(await this.okToDiscard())) { this.grid.setState({ order: this.state.order, filters: this.state.filters }); return; }
        this.state.order = order; this.state.filters = filters; this.load({ discard: true }); app.emit('tab-changed');
      },
      loadDistinct: (col, filters) => api.data.distinct({ ...this.base(), col, where: this.state.where, filters }),
      onEnd: () => { if (this.hasMore && !this.loading) this.load({ more: true }); },
      onSelect: (s) => { this.stats = s; if (this.statEl) this.statEl.textContent = statsText(s); },
      onFollow: (fk, ri) => this.follow(fk, ri),
      extraMenu: (ri, c) => this.keyMenu(ri, c),
      edit: this.edit.config,
    });
    this.edit.grid = this.grid;
    const host = h('div', { class: 'input mono filter-input' });
    this.filterInput = createLineEditor({
      parent: host, doc: this.state.where, lang: this.mongo ? 'mongo' : this.dialect, fontSize: 12.5,
      placeholder: this.mongo ? '{ status: "paid", total: { $gt: 100 } }   — MongoDB filter, Enter to apply' : 'Enter a SQL expression to filter results, e.g.  total > 100 AND status = \'paid\'   — Enter to apply',
      recent: () => this.recentFilters(),
      onEnter: () => this.applyWhere(),
      onEscape: () => { if (this.filterInput.value) { this.filterInput.value = ''; this.applyWhere(); } else this.grid.el.focus(); },
    });
    this.chips = h('div', { class: 'chips' });
    this.foot = h('div', { class: 'res-foot' });
    this.dataPane = h('div', { class: 'pane data-pane' },
      h('div', { class: 'filter-bar' },
        h('span', { class: 'filter-lbl' }, this.mongo ? icon('braces') : 'WHERE'),
        host,
        h('button', { class: 'icon-btn', title: 'Recent filters', onclick: (e) => this.recentMenu(e) }, icon('history')),
        h('button', { class: 'icon-btn', title: 'Apply filter (Enter)', onclick: () => this.applyWhere() }, icon('play')),
        h('button', { class: 'icon-btn', title: 'Clear all filters', onclick: () => { this.filterInput.value = ''; this.state.filters = []; this.grid.setState({ filters: [] }); this.applyWhere(); } }, icon('x')),
        h('span', { class: 'tb-sep' }),
        this.addBtn = h('button', { class: 'icon-btn', title: 'Add a row', onclick: () => this.edit.addRow() }, icon('plus')),
        this.refreshBtn = h('button', { class: 'icon-btn', title: 'Refresh from the database (⌘R). Right-click: refresh by itself', onclick: () => this.load({ refresh: true }), oncontextmenu: (e) => this.everyMenu(e) }, icon('refresh')),
        h('button', { class: 'icon-btn', title: 'Find in the loaded rows (⌘F)', onclick: () => this.grid.openFind() }, icon('search')),
        h('button', { class: 'icon-btn', title: 'Record panel (Space)', onclick: () => this.grid.toggleRecord() }, icon('rows')),
        h('button', { class: 'icon-btn', title: 'Export… (⇧⌘X)', onclick: () => this.export() }, icon('export'))),
      this.chips, this.grid.el, this.edit.bar, this.foot);

    this.panes = { data: this.dataPane, columns: h('div', { class: 'pane pad' }), indexes: h('div', { class: 'pane pad' }), ddl: h('div', { class: 'pane ddl-pane' }), partitions: h('div', { class: 'pane pad' }) };
    this.tabsEl = h('div', { class: 'subtabs' });
    this.el = h('div', { class: 'view table-view' },
      h('div', { class: 'view-head' }, this.tabsEl, h('span', { class: 'grow' }), this.crumbs()),
      h('div', { class: 'view-body' }, Object.values(this.panes)));
    this.show(this.sub);
    this.load();
    this.loadColumns();
  }
  static iconFor(addr) { return app.conn(addr.connId)?.type === 'mongo' ? 'collection' : addr.kind === 'view' ? 'view' : 'table'; }
  static keyFor(addr) { return `table:${addr.connId}:${addr.db}:${addr.schema}:${addr.table}`; }
  base() { return { connId: this.addr.connId, db: this.addr.db, schema: this.addr.schema, table: this.addr.table }; }
  args() { return [this.addr.connId, this.addr.db, this.addr.schema, this.addr.table]; }

  async loadColumns(refresh) {
    const later = (p, fn) => p.then((v) => { if (!this.gone) fn(v); }, () => {});
    try {
      this.edit.setMeta(await api.meta.columns(...this.args(), refresh));
      this.edit.metaError = null;
      if (this.gone) return;
      this.filterInput.setColumns(this.edit.meta);
      this.addBtn.disabled = !!this.edit.readOnlyReason();
      this.addBtn.title = this.edit.readOnlyReason() || 'Add a row';
    } catch (e) { this.edit.metaError = e.message; }
    if (!this.mongo) later(api.meta.relations(...this.args(), refresh), (list) => {
      const me = (s, t) => s === this.addr.schema && t === this.addr.table;
      this.keys = { out: list.filter((k) => me(k.schema, k.table)), in: list.filter((k) => me(k.ref_schema, k.ref_table)) };
      if (this.keys.out.length) this.grid.setLinks(this.keys.out);
    });
    if (this.conn.type === 'postgres') later(api.meta.partitions(...this.args(), refresh), (p) => { this.parts = p; if (p) { this.drawTabs(); this.drawPartitions(); } });
  }

  // ---------- foreign keys ----------
  value(ri, name) { return this.grid.value(ri, this.grid.columns.findIndex((c) => c.name === name)); }
  /** Open the row a foreign key points at. */
  follow(fk, ri) {
    app.emit('open-table', { connId: this.addr.connId, db: this.addr.db, schema: fk.ref_schema, table: fk.ref_table, kind: 'table',
      state: { filters: fk.columns.map((c, i) => ({ col: fk.ref_columns[i], op: 'eq', values: [this.value(ri, c)] })) } });
  }
  keyMenu(ri, c) {
    const name = this.grid.columns[c]?.name;
    const out = [];
    const short = (v) => { const s = String(display(v) ?? 'NULL'); return s.length > 18 ? s.slice(0, 18) + '…' : s; };
    for (const k of this.keys.out) if (k.columns.includes(name) && this.value(ri, k.columns[0]) != null) out.push({ label: `Open ${k.ref_table} where ${k.ref_columns[0]} = ${short(this.value(ri, k.columns[0]))}`, icon: 'link', kbd: '⌘-click', onClick: () => this.follow(k, ri) });
    if (this.keys.in.length) {
      const items = this.keys.in.slice(0, 12).map((k) => ({ label: `${k.table} (${k.columns.join(', ')})`, icon: 'table', onClick: () => app.emit('open-table', { connId: this.addr.connId, db: this.addr.db, schema: k.schema, table: k.table, kind: 'table',
        state: { filters: k.columns.map((col, i) => ({ col, op: 'eq', values: [this.value(ri, k.ref_columns[i])] })) } }) }));
      out.push({ header: 'Rows that reference this one' }, ...items);
    }
    return out;
  }
  /** Show other rows of the same table (a link into a tab that is open already). */
  async go(state) {
    if (!(await this.okToDiscard())) return;
    this.state = { where: state.where || '', filters: state.filters || [], order: state.order || [], offset: 0 };
    this.filterInput.value = this.state.where;
    this.grid.setState({ filters: this.state.filters, order: this.state.order });
    this.show('data');
    this.load({ discard: true });
  }

  /** Partitioned table: its key and partitions. Partition: the table it belongs to and its bound. */
  drawPartitions() {
    const p = this.parts;
    const el = clear(this.panes.partitions);
    if (!p) return;
    const open = (schema, table) => app.emit('open-table', { connId: this.addr.connId, db: this.addr.db, schema, table, kind: 'table' });
    if (p.partitionOf) {
      el.append(h('div', { class: 'pane-title' }, 'Partition of'),
        h('p', {}, h('button', { class: 'link', onclick: () => open(p.partitionOf.schema, p.partitionOf.table) }, `${p.partitionOf.schema}.${p.partitionOf.table}`), ' ', h('code', { class: 'part-key' }, p.partitionOf.bound)),
        p.root && p.root.table !== p.partitionOf.table ? h('p', { class: 'muted' }, 'Top-level table: ', h('button', { class: 'link', onclick: () => open(p.root.schema, p.root.table) }, `${p.root.schema}.${p.root.table}`)) : null,
        h('p', { class: 'muted' }, 'Rows of this partition are also rows of the partitioned table. Query the partitioned table with a filter on its partition key and PostgreSQL reads only the partitions that can match.'));
    }
    if (p.key) {
      const g = new Grid({ mode: 'local', onOpenRow: (row) => open(row[0], row[1]) });
      g.setData({ columns: [{ name: 'schema' }, { name: 'partition' }, { name: 'bound' }, { name: 'level', type: 'int' }, { name: 'rows (est.)', type: 'int' }, { name: 'size' }, { name: 'sub-partitioned by' }],
        rows: p.partitions.map((x) => [x.schema, x.name, x.bound.replace(/^FOR VALUES /, ''), x.level, x.rows, x.size != null ? fmtBytes(x.size) : null, x.key ?? null]) });
      el.append(h('div', { class: 'pane-title' }, 'PARTITION BY ', h('code', { class: 'part-key' }, p.key), ` · ${p.partitions.length} partitions — double-click one to open it`), h('div', { class: 'mini-grid' }, g.el));
    }
  }

  dirty() { return this.grid.dirty(); }
  okToDiscard() { return this.edit.okToDiscard(); }
  crumbs() {
    const c = this.conn;
    return h('div', { class: 'crumbs' }, engineBadge(c.type, 'sm'), h('span', {}, c.name), this.addr.db && c.showAllDatabases ? [icon('chevronRight'), h('span', {}, this.addr.db)] : null,
      this.addr.schema && c.type !== 'sqlite' ? [icon('chevronRight'), h('span', {}, this.addr.schema)] : null, icon('chevronRight'), h('b', {}, this.addr.table));
  }
  drawTabs() {
    clear(this.tabsEl);
    const tabs = [['data', 'Data', 'table'], ['columns', this.mongo ? 'Fields' : 'Columns', 'column'], ['indexes', 'Indexes & keys', 'index'], ['ddl', this.mongo ? 'Definition' : 'DDL', 'file']];
    if (this.parts) tabs.splice(3, 0, ['partitions', this.parts.key ? `Partitions (${this.parts.partitions.length})` : 'Partition of', 'layers']);
    for (const [k, label, ic] of tabs) this.tabsEl.append(h('button', { class: 'subtab' + (this.sub === k ? ' on' : ''), onclick: () => this.show(k) }, icon(ic), label));
  }
  show(k) {
    this.sub = k;
    this.drawTabs();
    for (const [name, el] of Object.entries(this.panes)) el.style.display = name === k ? '' : 'none';
    if (k !== 'data' && k !== 'partitions' && !this.metaLoaded) this.loadMeta();
  }

  async applyWhere() {
    if (!(await this.okToDiscard())) return;
    const w = this.filterInput.value.trim();
    this.state.where = w;
    if (w) {
      try {
        const all = JSON.parse(localStorage.getItem(FILTER_HISTORY) || '{}');
        all[this.histKey()] = [w, ...(all[this.histKey()] || []).filter((x) => x !== w)].slice(0, 30);
        localStorage.setItem(FILTER_HISTORY, JSON.stringify(all));
      } catch { /* private mode */ }
    }
    this.load({ discard: true });
    app.emit('tab-changed');
  }
  histKey() { return `${this.addr.connId}\u0000${this.addr.db || ''}\u0000${this.addr.schema}\u0000${this.addr.table}`; }
  recentFilters() { try { return JSON.parse(localStorage.getItem(FILTER_HISTORY) || '{}')[this.histKey()] || []; } catch { return []; } }
  recentMenu(e) {
    const list = this.recentFilters();
    contextMenu({ anchor: e.currentTarget }, list.length ? [{ header: 'Recent filters' }, ...list.slice(0, 20).map((v) => ({ label: v.length > 90 ? v.slice(0, 90) + '…' : v, onClick: () => { this.filterInput.value = v; this.applyWhere(); } }))] : [{ header: 'No recent filters yet' }]);
  }
  everyMenu(e) {
    contextMenu(e, [{ header: 'Refresh by itself' }, ...EVERY.map(([s, label]) => ({ label, checked: (this.every || 0) === s, onClick: () => {
      this.every = s;
      clearInterval(this.everyT);
      this.refreshBtn.classList.toggle('on', !!s);
      // only while someone is looking, and never over unsaved changes
      if (s) this.everyT = setInterval(() => { if (!document.hidden && this.el.offsetParent && !this.loading && !this.grid.dirty() && !this.grid.editing) this.load({ refresh: true, discard: true, keepScroll: true }); }, s * 1000);
    } }))]);
  }

  async load({ refresh = false, more = false, discard = false, keepScroll = false } = {}) {
    if (!discard && !more && !(await this.okToDiscard())) return;
    const { scroller } = this.grid;
    const scroll = keepScroll ? [scroller.scrollTop, scroller.scrollLeft] : null;
    const offset = more ? this.state.offset + this.pageSize : 0;
    const seq = (this.seq = (this.seq || 0) + 1);
    this.loading = true;
    this.stale = false;
    if (!keepScroll) { this.setFoot('loading'); this.drawChips(); }
    try {
      const r = await api.data.table({ ...this.base(), where: this.state.where, filters: this.state.filters, order: this.state.order, limit: this.pageSize, offset, refresh });
      if (seq !== this.seq || this.gone) return;
      this.state.offset = offset;
      if (more) { this.grid.appendRows(r.result.rows); this.edit.docs.push(...(r.result.docs || [])); }
      else {
        this.edit.docs = r.result.docs || [];
        this.grid.order = this.state.order; this.grid.filters = this.state.filters;
        this.grid.setData(r.result, { keepState: true });
        scroller.scrollTop = scroll ? scroll[0] : 0;
        if (scroll) scroller.scrollLeft = scroll[1];
      }
      this.edit.draw();
      this.last = r;
      this.hasMore = r.result.truncated;
      this.error = null;
    } catch (e) {
      if (seq !== this.seq) return;
      this.error = e.message;
    } finally { if (seq === this.seq) { this.loading = false; this.setFoot(); } }
  }
  drawChips() {
    clear(this.chips);
    const opText = { in: 'in', nin: 'not in', eq: '=', ne: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', contains: 'contains', starts: 'starts with', null: 'is NULL', notnull: 'is not NULL' };
    for (const f of this.state.filters) {
      const vals = (f.values || []).map((v) => (v === null ? 'NULL' : typeof v === 'object' ? v.$oid || v.$date || JSON.stringify(v) : String(v)));
      const text = ['null', 'notnull'].includes(f.op) ? '' : vals.length > 3 ? `${vals.slice(0, 3).join(', ')} +${vals.length - 3}` : vals.join(', ');
      this.chips.append(h('span', { class: 'chip filter-chip' }, icon('filterOn'), h('b', {}, f.col), ` ${opText[f.op]} `, text,
        h('button', { class: 'chip-x', title: 'Remove', onclick: () => { this.state.filters = this.state.filters.filter((x) => x !== f); this.grid.setState({ filters: this.state.filters }); this.load(); } }, icon('x'))));
    }
    this.chips.style.display = this.state.filters.length ? '' : 'none';
  }
  setFoot(state) {
    clear(this.foot);
    if (state === 'loading') { this.foot.append(h('span', { class: 'spin' }), h('span', { class: 'muted' }, 'Loading…')); return; }
    if (this.error) {
      this.foot.append(h('span', { class: 'err-text ell' }, icon('warning'), this.error), h('span', { class: 'grow' }),
        h('button', { class: 'btn sm ghost', onclick: () => app.emit('ask-agent', { send: true, text: 'Why does this filter fail, and what should it be?' }) }, icon('sparkles'), 'Ask the agent'));
      return;
    }
    const r = this.last;
    if (!r) return;
    const n = this.grid.rows.length;
    this.foot.append(
      h('span', {}, h('b', {}, fmtNum(n)), ` row${n === 1 ? '' : 's'}${this.hasMore ? '+' : ''}`),
      h('span', { class: 'muted' }, r.cached ? '' : fmtMs(r.ms)),
      r.cached ? h('button', { class: 'chip cache-chip', title: 'Served from Pelican\'s cache — click to fetch fresh rows (⌘R)', onclick: () => this.load({ refresh: true }) }, icon('zap'), `cached ${ago(r.cached.at)}`, icon('refresh')) : null,
      this.hasMore ? h('button', { class: 'btn sm', title: 'Scrolling to the end does this too', onclick: () => this.load({ more: true }) }, `Load ${this.pageSize} more`) : null,
      h('span', { class: 'grow' }),
      this.statEl = h('span', { class: 'sel-stats' }, statsText(this.stats)),
      this.countEl = h('button', { class: 'btn sm ghost', title: 'Count all matching rows', onclick: () => this.count() }, icon('count'), 'Count'),
      h('span', { class: 'muted mono sql-peek', title: r.sql }, r.sql));
  }
  async count() {
    this.countEl.disabled = true;
    try {
      const n = await api.data.count({ ...this.base(), where: this.state.where, filters: this.state.filters });
      clear(this.countEl).append(icon('count'), `${fmtNum(n)} total`);
    } catch (e) { toast(e.message, 'error'); } finally { this.countEl.disabled = false; }
  }
  export() { app.emit('export', { ...this.addr, where: this.state.where, filters: this.state.filters, order: this.state.order, grid: this.grid }); }

  async loadMeta(refresh) {
    this.metaLoaded = true;
    for (const k of ['columns', 'indexes', 'ddl']) clear(this.panes[k]).append(h('div', { class: 'muted pad' }, h('span', { class: 'spin' }), ' Loading…'));
    try {
      const m = await api.meta.table(...this.args(), refresh);
      if (this.gone) return;
      const cols = new Grid({ mode: 'local' });
      cols.setData({ columns: [{ name: '#', type: 'int' }, { name: 'name' }, { name: 'type' }, { name: 'nullable', type: 'bool' }, { name: 'default' }, { name: 'key' }, { name: 'comment' }],
        rows: m.columns.map((c, i) => [i + 1, c.name, c.type, c.nullable, c.default ?? null, c.pk ? 'PK' : m.fks.some((f) => f.columns?.includes?.(c.name)) || this.keys.out.some((f) => f.columns.includes(c.name)) ? 'FK' : '', c.comment ?? null]) });
      clear(this.panes.columns).append(h('div', { class: 'pane-title' }, `${m.columns.length} ${this.mongo ? 'fields (sampled from 200 documents)' : 'columns'}`), cols.el);
      const mini = (title, columns, rows, onOpenRow) => { const g = new Grid({ mode: 'local', onOpenRow }); g.setData({ columns, rows }); return [h('div', { class: 'pane-title' }, title), h('div', { class: 'mini-grid', style: { height: Math.min(260, 60 + Math.max(2, rows.length) * 26) + 'px' } }, g.el)]; };
      const open = (schema, table) => app.emit('open-table', { connId: this.addr.connId, db: this.addr.db, schema, table, kind: 'table' });
      clear(this.panes.indexes).append(
        ...mini(`Indexes (${m.indexes.length})`, [{ name: 'name' }, { name: 'columns' }, { name: 'unique', type: 'bool' }, { name: 'primary', type: 'bool' }, { name: 'definition' }], m.indexes.map((i) => [i.name, i.columns, i.unique, i.primary, i.def])),
        ...(this.mongo ? [] : [...mini(`Foreign keys (${m.fks.length})`, [{ name: 'name' }, { name: 'references' }, { name: 'definition' }], m.fks.map((f) => [f.name, `${f.ref_schema}.${f.ref_table}`, f.def]), (row) => { const f = m.fks.find((x) => x.name === row[0]); open(f.ref_schema, f.ref_table); }),
          ...mini(`Referenced by (${m.incoming.length})`, [{ name: 'table' }, { name: 'columns' }, { name: 'references' }, { name: 'on delete' }], m.incoming.map((k) => [`${k.schema}.${k.table}`, k.columns.join(', '), k.ref_columns.join(', '), k.on_delete || 'NO ACTION']), (row) => { const [s, ...t] = row[0].split('.'); open(s, t.join('.')); })]));
      clear(this.panes.ddl);
      const bar = h('div', { class: 'ddl-bar' }, h('span', { class: 'muted' }, this.mongo ? 'mongosh' : 'Generated from the catalog'), h('span', { class: 'grow' }),
        h('button', { class: 'btn sm', onclick: () => { api.clipboard.write(m.ddl); toast('DDL copied', 'ok', 1400); } }, icon('copy'), 'Copy'),
        h('button', { class: 'btn sm', onclick: () => app.emit('open-editor', { connId: this.addr.connId, db: this.addr.db, schema: this.addr.schema, text: m.ddl }) }, icon('code'), 'Open in editor'));
      const host = h('div', { class: 'ddl-code' });
      this.panes.ddl.append(bar, host);
      this.ddlEd?.destroy();
      this.ddlEd = createEditor({ parent: host, doc: m.ddl, lang: this.mongo ? 'mongo' : this.dialect, readOnly: true, fontSize: app.state.settings.fontSize });
    } catch (e) {
      for (const k of ['columns', 'indexes', 'ddl']) clear(this.panes[k]).append(h('div', { class: 'err-text pad' }, icon('warning'), e.message));
      this.metaLoaded = false;
    }
  }
  /** Someone else (an editor tab, the agent) changed data on this connection. */
  changedOutside() { if (this.grid.dirty() || this.grid.editing) return; if (this.el.offsetParent) this.load({ refresh: true, discard: true, keepScroll: true }); else this.stale = true; }
  shown() { if (this.stale) this.load({ refresh: true, discard: true, keepScroll: true }); else this.grid.schedule(); }

  command(cmd) {
    if (cmd === 'refresh') { this.load({ refresh: true }); if (this.metaLoaded) this.loadMeta(true); this.loadColumns(true); return true; }
    if (cmd === 'save') { this.edit.save(); return true; }
    if (cmd === 'filter') { this.show('data'); this.filterInput.focus(); return true; }
    if (cmd === 'find') { if (this.sub === 'data') this.grid.openFind(); else if (this.sub === 'ddl') this.ddlEd?.openSearch(); return true; }
    if (cmd === 'export') { this.export(); return true; }
    return false;
  }
  focus() { if (this.sub === 'data') this.grid.el.focus({ preventScroll: true }); }
  destroy() { this.gone = true; clearInterval(this.everyT); this.ddlEd?.destroy(); this.filterInput.destroy(); }
  key() { return TableView.keyFor(this.addr); }
  spec() { return { addr: { ...this.addr, tab: undefined, state: undefined }, state: { where: this.state.where, filters: this.state.filters, order: this.state.order } }; }

  // ---------- for the agent ----------
  context() {
    const { where, filters, order } = this.state;
    const f = [where, ...filters.map((x) => `${x.col} ${x.op}${x.values?.length ? ' ' + x.values.map((v) => String(display(v))).join(', ').slice(0, 100) : ''}`)].filter(Boolean).join(' AND ');
    return { db: this.addr.db, schema: this.addr.schema, tab: `table ${this.addr.schema}.${this.addr.table}${f ? ` · filter: ${f}` : ''}${order.length ? ` · sorted by ${order.map((o) => `${o.col} ${o.dir}`).join(', ')}` : ''} · ${this.grid.rows.length}${this.hasMore ? '+' : ''} rows loaded`,
      columns: this.grid.columns.map((c) => `${c.name} ${c.type || ''}`.trim()), error: this.error || undefined };
  }
  rowsForAgent(max) { return { ...this.base(), columns: this.grid.columns.map((c) => c.name), rows: this.grid.view.slice(0, max).map((i) => this.grid.current(i).map((v) => v ?? null)), total: this.grid.view.length, dirty: this.grid.dirty() }; }
}
