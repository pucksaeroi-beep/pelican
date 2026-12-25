// SQL editor tab (MongoDB shell for MongoDB connections): run the statement under the cursor or the whole
// script, explain it, and look at results with the same grid, filters, editing and record panel as the Data tab.
import { h, icon, clear, uid, fmtNum, fmtMs, ago, debounce, dragger } from '../ui/h.js';
import { Grid } from '../ui/grid.js';
import { RowEditor } from '../ui/rowedit.js';
import { contextMenu, confirmBox, modal, toast } from '../ui/overlay.js';
import { createEditor } from '../ui/code.js';
import { splitStatements, statementAt, dangerOf, findParams, fillParams, firstWord } from '../lib/sqlsplit.js';
import { sqlCompletion, mongoCompletion } from '../lib/catalog.js';
import { app, api } from '../app.js';
import { engineBadge } from './sidebar.js';
import { saveQuery } from './history.js';
import { statsText, EVERY } from './table.js';

const LIMITS = [100, 500, 1000, 5000, 20000, 100000];
const PARAMS = 'pelican.params';
const READS = /^(select|with|show|explain|describe|desc|values|table|pragma)$/;

export class EditorView {
  constructor({ id, connId, db, schema, text = '', title, run, savedId } = {}) {
    this.id = id || uid('s');
    this.session = this.id;
    this.connId = connId || app.state.connections[0]?.id || null;
    this.db = db ?? null;
    this.schema = schema ?? null;
    this.title = title && title !== 'Script' ? title : '';
    this.savedId = savedId || null;
    this.iconName = 'code';
    this.results = [];
    this.active = null;
    this.log = [];
    this.maxRows = app.state.settings.editorMaxRows || 1000;

    this.connSel = h('select', { class: 'input sm sel-conn', title: 'Connection', onchange: () => this.setConn(this.connSel.value) });
    this.dbSel = h('select', { class: 'input sm', title: 'Database', onchange: () => { this.db = this.dbSel.value; this.schema = null; this.loadSchemas(); this.changed(); } });
    this.schemaSel = h('select', { class: 'input sm', title: 'Schema for unqualified names', onchange: () => { this.schema = this.schemaSel.value; this.changed(); } });
    this.limitSel = h('select', { class: 'input sm', title: 'Maximum rows to fetch', onchange: () => { this.maxRows = +this.limitSel.value; } }, LIMITS.map((n) => h('option', { value: n, selected: n === this.maxRows }, fmtNum(n) + ' rows')));
    this.runBtn = h('button', { class: 'btn sm primary run-btn', title: 'Run statement at cursor (⌘↵)', onclick: () => this.run() }, icon('play'), 'Run');
    this.cancelBtn = h('button', { class: 'btn sm danger', style: { display: 'none' }, title: 'Cancel (⌘.)', onclick: () => this.cancel() }, icon('stop'), 'Cancel');

    const host = h('div', { class: 'ed-host' });
    this.resTabs = h('div', { class: 'res-tabs' });
    this.resBody = h('div', { class: 'res-body' });
    this.resFoot = h('div', { class: 'res-foot' });
    this.resultsEl = h('div', { class: 'ed-results' }, this.resTabs, this.resBody, this.resFoot);
    const splitter = h('div', { class: 'hsplit', title: 'Drag to resize' });
    this.top = h('div', { class: 'ed-top' }, host);
    this.el = h('div', { class: 'view editor-view' },
      h('div', { class: 'view-head ed-bar' },
        this.connBadge = h('span', {}), this.connSel, this.dbSel, this.schemaSel,
        h('span', { class: 'tb-sep' }),
        this.runBtn, this.cancelBtn,
        h('button', { class: 'btn sm', title: 'Run every statement (⇧⌘↵)', onclick: () => this.runScript() }, icon('playAll'), 'Run script'),
        h('button', { class: 'btn sm', title: 'Explain plan (⌘E)', onclick: () => this.explain(false) }, icon('plan'), 'Explain'),
        h('button', { class: 'btn sm ghost', title: 'Explain analyze — runs the statement (⇧⌘E)', onclick: () => this.explain(true) }, 'Analyze'),
        h('span', { class: 'grow' }),
        h('button', { class: 'icon-btn', title: 'Format SQL (⇧⌥F)', onclick: () => this.format() }, icon('wand')),
        h('button', { class: 'icon-btn', title: 'Save query (⌘S)', onclick: () => this.save() }, icon('star')),
        h('button', { class: 'icon-btn', title: 'Ask the agent about this (⌘I)', onclick: () => app.emit('cmd', 'ask-agent') }, icon('sparkles')),
        this.limitSel),
      h('div', { class: 'ed-split' }, this.top, splitter, this.resultsEl));
    const saved = app.state.layout?.editorTop;
    if (saved) this.top.style.height = saved + 'px';
    dragger(splitter, { axis: 'y', onStart: () => this.top.offsetHeight, onMove: (d, h0) => { this.top.style.height = Math.max(80, Math.min(this.el.offsetHeight - 140, h0 + d)) + 'px'; }, onEnd: () => { app.state.layout.editorTop = this.top.offsetHeight; api.layout.set({ editorTop: this.top.offsetHeight }); } });

    const where = () => ({ connId: this.connId, db: this.db, schema: this.schema, dialect: this.lang });
    const sqlSource = sqlCompletion(where); const mongoSource = mongoCompletion(where);
    const store = debounce((doc) => { if (!this.gone) api.scripts.save({ id: this.id, text: doc.toString() }); }, 400);
    this.ed = createEditor({
      parent: host, doc: text, lang: this.lang, fontSize: app.state.settings.fontSize, complete: (ctx) => (this.lang === 'mongo' ? mongoSource(ctx) : sqlSource(ctx)),
      onChange: (doc) => { if (this.marked) { this.marked = false; queueMicrotask(() => this.ed.markError(null)); } store(doc); },
      keys: [
        { key: 'Mod-Enter', run: () => { this.run(); return true; } },
        { key: 'Shift-Mod-Enter', run: () => { this.runScript(); return true; } },
        { key: 'Mod-e', run: () => { this.explain(false); return true; } },
        { key: 'Shift-Mod-e', run: () => { this.explain(true); return true; } },
        { key: 'Mod-i', run: () => { app.emit('cmd', 'ask-agent'); return true; } }, // CodeMirror's own ⌘I selects syntax
      ],
    });
    this.fillConns();
    const ready = this.setConn(this.connId, true);
    this.drawResults();
    this.offConns = app.on('connections', () => this.fillConns());
    if (run) ready.then(() => { if (!this.gone) this.run(); });
  }

  get conn() { return app.conn(this.connId); }
  get lang() { const c = this.conn; return c ? app.dialectOf(c.type) : 'pg'; }
  changed() { app.emit('tab-changed'); }
  meta() { return { id: this.id, connId: this.connId, db: this.db, schema: this.schema, title: this.title, savedId: this.savedId || undefined }; }
  target_() { return { connId: this.connId, db: this.db, schema: this.schema }; }

  fillConns() {
    clear(this.connSel);
    if (!app.state.connections.length) this.connSel.append(h('option', { value: '' }, 'No connections'));
    for (const c of app.state.connections) this.connSel.append(h('option', { value: c.id, selected: c.id === this.connId }, c.name));
  }
  async setConn(id, initial) {
    if (!initial && this.connId && this.connId !== id) api.data.endSession(this.connId, this.session).catch(() => {});
    this.connId = id;
    if (!initial) { this.db = null; this.schema = null; }
    const c = this.conn;
    clear(this.connBadge).append(c ? engineBadge(c.type, 'sm') : '');
    this.ed.setLang(this.lang);
    this.dbSel.style.display = c?.type === 'postgres' && c.showAllDatabases ? '' : 'none';
    if (!initial) this.changed();
    if (!c) return;
    try {
      await app.connect(c.id);
      if (c.type === 'postgres') {
        const dbs = await api.meta.databases(c.id);
        this.db = this.db || c.database || dbs[0];
        clear(this.dbSel).append(dbs.map((d) => h('option', { value: d, selected: d === this.db }, d)));
      }
      await this.loadSchemas();
    } catch (e) { this.logLine('error', e.message); this.drawResults(); }
  }
  async loadSchemas() {
    const c = this.conn;
    clear(this.schemaSel);
    if (c.type === 'sqlite') { this.schemaSel.style.display = 'none'; return; }
    this.schemaSel.style.display = '';
    const list = await api.meta.schemas(c.id, this.db);
    if (!this.schema || !list.includes(this.schema)) this.schema = list[0] || null;
    clear(this.schemaSel).append(list.map((s) => h('option', { value: s, selected: s === this.schema }, s)));
    this.changed();
  }

  // ---------- running ----------
  target() {
    const sel = this.ed.selection();
    const text = this.ed.text;
    if (sel.text.trim()) return { sql: sel.text.trim(), from: sel.from + (sel.text.length - sel.text.trimStart().length), to: sel.to };
    if (this.lang === 'mongo') { // the block of lines around the cursor (blank lines separate blocks)
      const lines = text.split('\n');
      let pos = 0; let at = 0;
      for (let i = 0; i < lines.length; i++) { if (sel.head <= pos + lines[i].length) { at = i; break; } pos += lines[i].length + 1; at = i; }
      let a = at; let b = at;
      while (a > 0 && lines[a - 1].trim()) a--;
      while (b < lines.length - 1 && lines[b + 1].trim()) b++;
      const from = lines.slice(0, a).join('\n').length + (a ? 1 : 0);
      const block = lines.slice(a, b + 1).join('\n');
      return block.trim() ? { sql: block.trim(), from, to: from + block.length } : null;
    }
    const s = statementAt(text, sel.head, this.lang);
    return s ? { sql: s.sql.replace(/;\s*$/, ''), from: s.start, to: s.end } : null;
  }
  busy(on) {
    this.running = on;
    this.runBtn.style.display = on ? 'none' : '';
    this.cancelBtn.style.display = on ? '' : 'none';
    this.el.classList.toggle('running', on);
  }
  /** Values for the :names in the statements, asked once and remembered. Returns the filled statements, or null. */
  async fill(list) {
    const names = [...new Set(list.flatMap((s) => findParams(s, this.lang)))];
    if (!names.length) return list;
    let known = {};
    try { known = JSON.parse(localStorage.getItem(PARAMS) || '{}'); } catch { /* none */ }
    const values = await askParams(names, known);
    if (!values) return null;
    try { localStorage.setItem(PARAMS, JSON.stringify({ ...known, ...values })); } catch { /* private */ }
    return list.map((s) => fillParams(s, values, this.lang));
  }
  /** Ask before statements that wipe data, and before any change on a connection marked as production. */
  async safe(list) {
    const { conn, lang } = this;
    const risky = app.state.settings.confirmDangerous === false ? [] : list.map((s) => [s, dangerOf(s, lang)]).filter(([, d]) => d);
    const writes = conn.guard ? list.filter((s) => (lang === 'mongo' ? /\.(insert|update|delete|replace|drop|remove|create|rename|bulkWrite|findOneAnd)/.test(s) : !READS.test(firstWord(s, lang)))) : [];
    if (!risky.length && !writes.length) return true;
    const show = risky[0]?.[0] || writes[0];
    return confirmBox({ title: conn.guard ? `Run this on ${conn.name}?` : 'Run this statement?', danger: true, ok: 'Run', width: 560,
      message: [h('p', {}, risky.length ? risky[0][1] : 'This connection is marked as production, and this statement changes it.', list.length > 1 ? ` (${Math.max(risky.length, writes.length)} such statement${Math.max(risky.length, writes.length) > 1 ? 's' : ''} in this script)` : ''), h('pre', { class: 'confirm-sql mono' }, show.length > 600 ? show.slice(0, 600) + '…' : show)] });
  }
  async run(refresh) {
    if (this.running) return;
    const t = this.target();
    if (!t) { toast('Nothing to run', 'info', 1500); return; }
    if (!this.conn) { app.emit('cmd', 'new-connection'); return; }
    const filled = await this.fill([t.sql]);
    if (!filled || !(await this.safe(filled))) return;
    this.ed.markError(null);
    this.ed.mark(t.from, t.to);
    this.busy(true);
    const moved = filled[0] !== t.sql; // positions in an error no longer fit the text
    try { await this.exec(filled[0], { refresh, replace: true, at: moved ? null : t.from }); } finally { this.busy(false); setTimeout(() => { if (!this.gone) this.ed.mark(null); }, 900); }
  }
  async runScript() {
    if (this.running || !this.conn) return;
    const sel = this.ed.selection();
    const part = sel.text.trim() ? sel : { text: this.ed.text, from: 0 };
    const stmts = this.lang === 'mongo' ? part.text.split(/\n\s*\n/).map((s) => ({ sql: s.trim() })).filter((s) => s.sql) : splitStatements(part.text, this.lang);
    if (!stmts.length) return;
    const list = await this.fill(stmts.map((s) => s.sql));
    if (!list || !(await this.safe(list))) return;
    this.ed.markError(null);
    this.busy(true);
    this.results = [];
    let ok = 0;
    const t0 = performance.now();
    try {
      for (const [i, sql] of list.entries()) {
        if (this.stopScript) break;
        const r = await this.exec(sql, { quietGrid: true, at: sql === stmts[i].sql && stmts[i].start != null ? part.from + stmts[i].start : null });
        if (!r) break; // stop at the first error
        ok++;
      }
    } finally {
      this.busy(false);
      this.stopScript = false;
      this.logLine('info', `Script: ${ok} of ${list.length} statements ran in ${fmtMs(Math.round(performance.now() - t0))}`);
      if (!this.results.length || ok < list.length) this.showTab('log'); else this.showTab(this.results[this.results.length - 1].id);
      this.drawResults();
    }
  }
  async exec(sql, { refresh, replace, quietGrid, wrap, at } = {}) {
    this.runId = uid('r');
    const r = await api.data.query({ ...this.target_(), sql, session: this.session, runId: this.runId, maxRows: this.maxRows, refresh, wrap }).catch((e) => ({ error: { message: e.message } }));
    if (this.gone) return null;
    if (r.error) {
      const e = r.error;
      this.lastError = { sql, message: e.message };
      if (at != null) { const span = errorSpan(sql, e); if (span) { this.ed.markError({ from: at + span.from, to: at + span.to }); this.marked = true; } }
      this.logLine('error', [e.message, e.detail, e.hint && `Hint: ${e.hint}`].filter(Boolean).join('\n'), sql);
      this.showTab('log');
      this.drawResults();
      return null;
    }
    this.lastError = null;
    const res = r.result;
    if (res.columns.length) {
      const entry = this.resultFor(sql, r, replace && !quietGrid);
      if (!quietGrid) { this.showTab(entry.id); this.drawResults(); }
    } else {
      this.logLine('ok', `${res.command || 'OK'}${res.affected != null ? ` · ${fmtNum(res.affected)} row${res.affected === 1 ? '' : 's'} affected` : ''} · ${fmtMs(r.ms)}`, sql);
      if (!quietGrid) { this.showTab('log'); this.drawResults(); }
    }
    if (r.kind === 'write') app.emit('data-changed', { id: this.connId, ddl: r.ddl, from: this });
    return r;
  }
  resultFor(sql, r, replace) {
    // re-running the same statement updates its tab; otherwise the active result tab is reused
    let entry = this.results.find((x) => x.sql === sql);
    if (!entry && replace && this.results.length) entry = this.results.find((x) => x.id === this.active && !x.grid?.dirty());
    if (!entry) {
      entry = { id: uid('res'), n: (this.counter = (this.counter || 0) + 1) };
      this.results.push(entry);
      if (this.results.length > 12) this.results.splice(this.results.findIndex((x) => !x.grid?.dirty()), 1);
    }
    const local = !r.result.truncated || this.lang === 'mongo';
    if (entry.sql !== sql) { entry.where = ''; entry.filters = entry.order = null; entry.chart = null; entry.view = 'grid'; clearInterval(entry.everyT); entry.every = 0; }
    entry.sql = sql;
    entry.r = r;
    entry.at = { ...this.target_() };
    if (!entry.grid || entry.local !== local) {
      entry.local = local;
      const edit = entry.edit = new RowEditor({ conn: this.conn, target: {}, why: () => entry.why, reload: () => this.exec(entry.sql, { refresh: true, replace: true }), onState: () => this.changed() });
      entry.grid = edit.grid = new Grid({
        mode: local ? 'local' : 'server', dialect: this.lang, edit: edit.config,
        onQuery: ({ order, filters }) => this.refilter(entry, { order, filters }),
        loadDistinct: (col, filters) => api.data.distinct({ ...entry.at, sql: entry.sql, col, where: entry.where, filters }),
        onSelect: (s) => { entry.stats = s; if (this.statEl && this.active === entry.id) this.statEl.textContent = statsText(s); },
      });
      entry.grid.onLocalFilter = () => this.drawFoot();
    }
    entry.edit.docs = r.result.docs || [];
    entry.grid.setData(r.result, { keepState: true });
    entry.edit.draw();
    entry.title = guessTitle(sql);
    this.findSource(entry);
    return entry;
  }
  /** Rows of one table can be edited right here: find out which table, and load its key. */
  async findSource(entry) {
    const { edit, r } = entry;
    entry.why = null; edit.meta = null; edit.conn = this.conn;
    if (!this.conn || !r.result.rows.length || (this.lang !== 'mongo' && !r.result.columns.some((c) => c.src))) { entry.why = 'These rows do not come straight from a table.'; return; }
    entry.why = 'Checking where these rows come from…';
    try {
      const s = await api.data.source({ ...entry.at, sql: entry.sql, columns: r.result.columns });
      if (entry.r !== r) return;
      if (!s || s.why) { entry.why = s?.why || 'Rows from this database can only be edited in a table tab.'; return; }
      edit.target = { connId: entry.at.connId, db: entry.at.db, schema: s.schema, table: s.table };
      edit.names = this.lang === 'mongo' ? null : s.columns;
      entry.grid.tableName = app.qualified(this.conn, s.schema, s.table);
      edit.setMeta(await api.meta.columns(entry.at.connId, entry.at.db, s.schema, s.table));
      entry.why = null;
      if (entry.r === r && this.active === entry.id) this.drawFoot();
    } catch (e) { entry.why = e.message; }
  }
  async refilter(entry, { order, filters, where }) {
    if (!(await entry.edit.okToDiscard())) return;
    if (where != null) entry.where = where;
    entry.order = order ?? entry.order ?? [];
    entry.filters = filters ?? entry.filters ?? [];
    this.busy(true);
    const r = await api.data.query({ ...entry.at, sql: entry.sql, session: this.session, maxRows: this.maxRows, wrap: { where: entry.where, filters: entry.filters, order: entry.order } }).catch((e) => ({ error: { message: e.message } }));
    if (r.error) entry.error = r.error.message;
    else {
      entry.r = r; entry.error = null; entry.edit.docs = r.result.docs || [];
      entry.grid.order = entry.order; entry.grid.filters = entry.filters;
      entry.grid.setData(r.result, { keepState: true });
      this.findSource(entry);
      if (entry.view === 'chart') this.drawResults();
    }
    this.busy(false);
    this.drawFoot();
  }
  async explain(analyze) {
    if (this.running || !this.conn) return;
    const t = this.target();
    if (!t) return;
    const filled = await this.fill([t.sql]);
    if (!filled || (analyze && !(await this.safe(filled)))) return;
    this.ed.mark(t.from, t.to);
    this.busy(true);
    try {
      const res = await api.data.explain({ ...this.target_(), sql: filled[0], analyze });
      this.plan = { sql: filled[0], res };
      this.showTab('plan');
    } catch (e) { this.lastError = { sql: filled[0], message: e.message }; this.logLine('error', e.message, filled[0]); this.showTab('log'); }
    finally { this.busy(false); this.drawResults(); setTimeout(() => { if (!this.gone) this.ed.mark(null); }, 900); }
  }
  async cancel() {
    this.stopScript = true;
    await api.data.cancel(this.connId, this.runId).catch(() => {});
  }
  logLine(kind, text, sql) {
    this.log.unshift({ kind, text, sql, at: new Date() });
    if (this.log.length > 300) this.log.pop();
  }

  // ---------- results panel ----------
  showTab(id) { this.active = id; }
  current() { return this.results.find((r) => r.id === this.active); }
  async closeResult(r) {
    if (!(await r.edit.okToDiscard())) return;
    clearInterval(r.everyT);
    this.results = this.results.filter((x) => x !== r);
    if (this.active === r.id) this.active = this.results[this.results.length - 1]?.id || 'log';
    this.drawResults();
  }
  drawResults() {
    clear(this.resTabs);
    for (const r of this.results) {
      this.resTabs.append(h('button', { class: 'res-tab' + (this.active === r.id ? ' on' : ''), title: r.sql.slice(0, 1000), onclick: () => { this.showTab(r.id); this.drawResults(); } },
        icon(r.view === 'chart' ? 'chart' : 'table'), h('span', {}, r.title || `Result ${r.n}`), h('span', { class: 'res-n' }, fmtNum(r.r.result.rows.length)),
        h('span', { class: 'res-x', title: 'Close', onclick: (e) => { e.stopPropagation(); this.closeResult(r); } }, icon('x'))));
    }
    if (this.plan) this.resTabs.append(h('button', { class: 'res-tab' + (this.active === 'plan' ? ' on' : ''), onclick: () => { this.showTab('plan'); this.drawResults(); } }, icon('plan'), 'Plan'));
    const errs = this.log.filter((l) => l.kind === 'error').length;
    this.resTabs.append(h('button', { class: 'res-tab' + (this.active === 'log' || !this.active ? ' on' : ''), onclick: () => { this.showTab('log'); this.drawResults(); } }, icon('terminal'), 'Output', errs && this.log[0]?.kind === 'error' ? h('span', { class: 'res-err' }, '!') : null));
    clear(this.resBody);
    const cur = this.current();
    if (cur) this.drawGrid(cur);
    else if (this.active === 'plan' && this.plan) {
      const host = h('div', { class: 'plan' });
      this.resBody.append(host);
      const { plan } = this;
      import('../ui/plan.js').then(({ planView }) => { if (this.plan === plan) host.replaceWith(planView(plan.res, { onRerun: (an) => this.explainAgain(an), onAsk: () => app.emit('ask-agent', { send: true, text: `Explain this ${plan.res.analyzed ? 'EXPLAIN ANALYZE' : 'execution'} plan and say what would make the query faster.\n\n\`\`\`sql\n${plan.sql}\n\`\`\`\n\nPlan:\n${planText(plan.res)}` }) })); });
    } else this.drawLog();
    this.drawFoot();
  }
  drawGrid(cur) {
    const sql = this.lang !== 'mongo';
    const where = h('input', { class: 'input mono filter-input', value: cur.where || '', spellcheck: false, placeholder: 'Enter a SQL expression to filter these results — Enter to apply', onkeydown: (e) => { if (e.key === 'Enter') this.refilter(cur, { where: where.value.trim() }); } });
    this.whereIn = where;
    const mode = (v, ic, title) => h('button', { class: (cur.view || 'grid') === v ? 'on' : '', title, onclick: () => { cur.view = v; this.drawResults(); } }, icon(ic));
    this.resBody.append(h('div', { class: 'filter-bar' },
      sql ? [h('span', { class: 'filter-lbl' }, 'WHERE'), where,
        h('button', { class: 'icon-btn', title: 'Apply', onclick: () => this.refilter(cur, { where: where.value.trim() }) }, icon('play')),
        h('button', { class: 'icon-btn', title: 'Clear filters', onclick: () => { where.value = ''; cur.grid.filters = []; this.refilter(cur, { where: '', filters: [] }); } }, icon('x'))] : h('span', { class: 'grow' }),
      h('span', { class: 'tb-sep' }),
      h('div', { class: 'seg sm' }, mode('grid', 'table', 'Rows'), mode('chart', 'chart', 'Chart')),
      cur.refreshBtn = h('button', { class: 'icon-btn' + (cur.every ? ' on' : ''), title: 'Run it again (⌘R). Right-click: by itself', onclick: () => this.rerun(cur), oncontextmenu: (e) => this.everyMenu(e, cur) }, icon('refresh')),
      h('button', { class: 'icon-btn', title: 'Find in these rows (⌘F)', onclick: () => { cur.view = 'grid'; this.drawResults(); cur.grid.openFind(); } }, icon('search')),
      h('button', { class: 'icon-btn', title: 'Record panel (Space)', onclick: () => cur.grid.toggleRecord() }, icon('rows')),
      h('button', { class: 'icon-btn', title: 'Export… (⇧⌘X)', onclick: () => this.export(cur) }, icon('export'))));
    if (cur.view === 'chart') {
      const host = h('div', { class: 'chart-pane' });
      this.resBody.append(host);
      import('../ui/chart.js').then(({ chartPane }) => { if (host.isConnected) chartPane(host, { columns: cur.r.result.columns, rows: cur.grid.view.map((i) => cur.r.result.rows[i]), spec: cur.chart, onSpec: (s) => { cur.chart = s; }, title: cur.title }); });
    } else { this.resBody.append(cur.grid.el, cur.edit.bar); cur.grid.schedule(); }
  }
  drawLog() {
    const box = h('div', { class: 'log' });
    if (!this.log.length) box.append(h('div', { class: 'muted log-empty' }, 'Run a statement with ⌘↵ — or the whole script with ⇧⌘↵.'));
    for (const l of this.log.slice(0, 100)) {
      box.append(h('div', { class: 'log-line ' + l.kind }, h('span', { class: 'log-t' }, l.at.toLocaleTimeString('en-GB')), icon(l.kind === 'error' ? 'warning' : l.kind === 'ok' ? 'check' : 'info'),
        h('div', { class: 'log-m' }, h('div', { class: 'log-text' }, l.text), l.sql ? h('div', { class: 'log-sql mono' }, l.sql.length > 300 ? l.sql.slice(0, 300) + '…' : l.sql) : null),
        l.kind === 'error' && l.sql ? h('button', { class: 'btn sm', title: 'Send the query and the error to the agent', onclick: () => app.emit('ask-agent', { send: true, text: `Fix this query.\n\n\`\`\`sql\n${l.sql}\n\`\`\`\n\nError: ${l.text}` }) }, icon('sparkles'), 'Fix with the agent') : null));
    }
    this.resBody.append(box);
  }
  async explainAgain(analyze) {
    if (!this.plan) return;
    this.busy(true);
    try { this.plan.res = await api.data.explain({ ...this.target_(), sql: this.plan.sql, analyze }); } catch (e) { toast(e.message, 'error'); }
    this.busy(false);
    this.drawResults();
  }
  drawFoot() {
    clear(this.resFoot);
    this.statEl = null;
    const cur = this.current();
    if (!cur) return;
    if (cur.error) { this.resFoot.append(h('span', { class: 'err-text ell' }, icon('warning'), cur.error)); return; }
    const { r } = cur;
    const shown = cur.grid.view.length;
    const total = r.result.rows.length;
    const editable = !cur.why && cur.edit.meta && !cur.edit.readOnlyReason();
    this.resFoot.append(
      h('span', {}, h('b', {}, fmtNum(shown)), shown !== total ? ` of ${fmtNum(total)}` : '', ` row${shown === 1 ? '' : 's'}`),
      r.result.truncated ? h('span', { class: 'chip warn', title: 'Raise the row limit in the toolbar to fetch more, or export to get all of them' }, `first ${fmtNum(this.maxRows)} rows`) : null,
      h('span', { class: 'muted' }, r.cached ? '' : fmtMs(r.ms)),
      r.cached ? h('button', { class: 'chip cache-chip', title: 'Served from Pelican\'s cache — click to run it again (⌘R)', onclick: () => this.rerun(cur) }, icon('zap'), `cached ${ago(r.cached.at)}`, icon('refresh')) : null,
      editable ? h('span', { class: 'chip ok', title: `Double-click a cell to change ${cur.edit.target.table}` }, icon('edit'), 'editable') : null,
      h('span', { class: 'grow' }),
      this.statEl = h('span', { class: 'sel-stats' }, statsText(cur.stats)),
      h('span', { class: 'muted mono sql-peek', title: cur.sql.slice(0, 2000) }, cur.sql.slice(0, 300).replace(/\s+/g, ' ')));
  }
  async rerun(cur) {
    if (this.running || !(await cur.edit.okToDiscard())) return;
    if (cur.where || cur.filters?.length) { await this.refilterFresh(cur); return; }
    this.busy(true);
    try { await this.exec(cur.sql, { refresh: true, replace: true }); } finally { this.busy(false); }
  }
  async refilterFresh(cur) { await api.cache.clear(cur.at.connId); await this.refilter(cur, {}); }
  everyMenu(e, cur) {
    contextMenu(e, [{ header: 'Run again by itself' }, ...EVERY.map(([s, label]) => ({ label, checked: (cur.every || 0) === s, onClick: () => {
      cur.every = s;
      clearInterval(cur.everyT);
      cur.refreshBtn.classList.toggle('on', !!s);
      if (s && !READS.test(firstWord(cur.sql, this.lang)) && this.lang !== 'mongo') { toast('Only queries that read can repeat.', 'info'); cur.every = 0; return; }
      if (s) cur.everyT = setInterval(() => { if (!document.hidden && this.el.offsetParent && !this.running && this.active === cur.id && !cur.grid.dirty() && !cur.grid.editing) this.rerun(cur); }, s * 1000);
    } }))]);
  }
  export(cur = this.current()) {
    if (!cur) { toast('Run a query first, then export its result.', 'info'); return; }
    app.emit('export', { ...cur.at, sql: cur.sql, where: cur.where, filters: cur.filters || (cur.local ? null : []), order: cur.order, grid: cur.grid, name: cur.title || 'result' });
  }

  async format() {
    if (this.lang === 'mongo') { toast('Formatting works for SQL.', 'info', 1800); return; }
    const { formatSql } = await import('../lib/format.js');
    const sel = this.ed.selection();
    const part = sel.text.trim() ? { from: sel.from, to: sel.to, text: sel.text } : { from: 0, to: this.ed.text.length, text: this.ed.text };
    if (!part.text.trim()) return;
    try { const out = formatSql(part.text, this.lang); if (out !== part.text) { this.ed.replace(part.from, part.to, out); if (!sel.text.trim()) this.ed.view.dispatch({ selection: { anchor: Math.min(sel.head, out.length) } }); } } catch (e) { toast('This SQL could not be formatted: ' + e.message.split('\n')[0], 'info', 3500); }
  }
  async save() {
    const sel = this.ed.selection();
    const s = await saveQuery({ id: this.savedId, name: this.title, sql: sel.text.trim() ? sel.text : this.ed.text, ...this.target_() });
    if (s) { this.savedId = s.id; this.title = s.name; this.changed(); }
  }
  dirty() { return this.results.some((r) => r.grid.dirty()); }
  async okToDiscard() { for (const r of this.results) if (!(await r.edit.okToDiscard())) return false; return true; }

  command(cmd) {
    const cur = this.current();
    const inGrid = cur && cur.grid.el.contains(document.activeElement);
    if (cmd === 'run') { this.run(); return true; }
    if (cmd === 'run-script') { this.runScript(); return true; }
    if (cmd === 'explain') { this.explain(false); return true; }
    if (cmd === 'explain-analyze') { this.explain(true); return true; }
    if (cmd === 'cancel') { this.cancel(); return true; }
    if (cmd === 'format') { this.format(); return true; }
    if (cmd === 'save') { if (cur?.grid.dirty()) cur.edit.save(); else this.save(); return true; }
    if (cmd === 'find') { if (inGrid) cur.grid.openFind(); else this.ed.openSearch(); return true; }
    if (cmd === 'filter') { if (cur) this.whereIn?.focus(); return true; }
    if (cmd === 'export') { this.export(); return true; }
    if (cmd === 'refresh') { if (cur) this.rerun(cur); else this.run(true); return true; }
    return false;
  }
  focus() { this.ed.focus(); }
  shown() { this.current()?.grid.schedule(); }
  insert(text) { this.ed.insert(text); }
  setFontSize(n) { this.ed.setFontSize(n); }
  destroy() { this.gone = true; this.offConns(); for (const r of this.results) clearInterval(r.everyT); if (this.connId) api.data.endSession(this.connId, this.session).catch(() => {}); this.ed.destroy(); }
  key() { return 'editor:' + this.id; }

  // ---------- for the agent ----------
  context() {
    const sel = this.ed.selection();
    const cur = this.current();
    return { db: this.db, schema: this.schema, tab: `SQL editor${this.title ? ` “${this.title}”` : ''}${cur ? ` · showing ${cur.grid.view.length}${cur.r.result.truncated ? '+' : ''} rows of: ${cur.sql.slice(0, 300).replace(/\s+/g, ' ')}` : ''}`,
      sql: this.ed.text.trim(), selection: sel.text.trim() || undefined, error: this.lastError ? `${this.lastError.message}\nin: ${this.lastError.sql.slice(0, 1500)}` : cur?.error, columns: cur?.r.result.columns.map((c) => `${c.name} ${c.type || ''}`.trim()) };
  }
  rowsForAgent(max) {
    const cur = this.current();
    return cur ? { ...cur.at, sql: cur.sql, columns: cur.r.result.columns.map((c) => c.name), rows: cur.grid.view.slice(0, max).map((i) => cur.grid.current(i).map((v) => v ?? null)), total: cur.grid.view.length, dirty: cur.grid.dirty() } : null;
  }
}

function guessTitle(sql) {
  const m = /\bfrom\s+([`"[]?[\w.$]+[`"\]]?(?:\.[`"[]?[\w$]+[`"\]]?)?)/i.exec(sql) || /db\.(?:getCollection\(["']([^"']+)["']\)|(\w+))\./.exec(sql);
  if (!m) return null;
  return (m[1] || m[2] || '').replace(/[`"[\]]/g, '').split('.').pop();
}

/** Where in the statement an error points: PostgreSQL gives a position, the others name the text next to it. */
export function errorSpan(sql, e) {
  let at = -1;
  if (e.position) at = e.position - 1;
  else {
    const near = /near (?:'([^'\n]+)|"([^"\n]+)")/.exec(e.message) || /(?:no such (?:column|table)|unknown column|unknown table|Unknown column|doesn't exist).*?['`:]\s*'?([\w.]+)/i.exec(e.message) || /Unknown column '([^']+)'/.exec(e.message);
    const word = near && (near[1] || near[2] || '').trim().split('\n')[0];
    if (word) { at = sql.indexOf(word); if (at < 0 && word.includes('.')) at = sql.indexOf(word.split('.').pop()); }
  }
  if (at < 0 || at > sql.length) return null;
  const len = /^[\w$"`.]+/.exec(sql.slice(at))?.[0].length || 1;
  return at >= sql.length ? { from: Math.max(0, sql.length - 1), to: sql.length } : { from: at, to: at + len };
}
function planText(res) {
  if (res.text) return res.text.slice(0, 8000);
  const out = [];
  const walk = (n, d) => { out.push(`${'  '.repeat(d)}${n.label}${n.detail ? ' · ' + n.detail : ''}${n.rows != null ? ` (est. ${Math.round(n.rows)} rows` : ' ('}${n.actualRows != null ? `, actual ${n.actualRows}` : ''}${n.time != null ? `, ${(+n.time).toFixed(1)} ms` : ''}${n.cost != null ? `, cost ${Math.round(n.cost)}` : ''})`); n.children.forEach((c) => walk(c, d + 1)); };
  if (res.plan) walk(res.plan, 0); else return JSON.stringify(res.table).slice(0, 6000);
  return out.join('\n').slice(0, 8000);
}

/** A form with one field per parameter. */
function askParams(names, known) {
  return new Promise((resolve) => {
    let done = false;
    const inputs = names.map((n) => h('input', { class: 'input mono', value: known[n] ?? '', spellcheck: false, placeholder: 'text, 42, true or NULL' }));
    const finish = (v) => { if (done) return; done = true; m.close(); resolve(v); };
    const ok = () => finish(Object.fromEntries(names.map((n, i) => [n, inputs[i].value])));
    inputs.forEach((x) => x.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ok(); } }));
    const m = modal({ title: 'Values for this query', width: 440, onClose: () => finish(null),
      body: h('div', { class: 'params' }, names.map((n, i) => h('label', { class: 'field' }, h('span', { class: 'mono' }, ':' + n), inputs[i])), h('div', { class: 'muted sm' }, 'Text is quoted for you. Numbers, NULL, TRUE and FALSE go in as they are; to send a number as text, put it in quotes.')),
      foot: [h('span', { class: 'grow' }), h('button', { class: 'btn', onclick: () => finish(null) }, 'Cancel'), h('button', { class: 'btn primary', onclick: ok }, icon('play'), 'Run')] });
    setTimeout(() => { inputs[0].focus(); inputs[0].select(); }, 30);
  });
}
