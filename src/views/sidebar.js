// Connection tree: connection → (database) → schema → tables / views → columns.
// The open part of the tree is flattened into a list of rows and only the rows on screen are drawn, so a schema with
// thousands of tables opens and filters at once.
import { h, icon, clear, fmtNum, fmtBytes, debounce } from '../ui/h.js';
import { ENGINES } from '../ui/icons.js';
import { contextMenu, confirmBox, toast } from '../ui/overlay.js';
import { VList } from '../ui/vlist.js';
import { app, api } from '../app.js';

const LS = 'pelican.tree.open';
let open = new Set();
try { open = new Set(JSON.parse(localStorage.getItem(LS) || '[]')); } catch { /* fresh */ }
const saveOpen = debounce(() => { try { localStorage.setItem(LS, JSON.stringify([...open].slice(-400))); } catch { /* private */ } }, 400);

export function engineBadge(type, cls = '') {
  const e = ENGINES[type] || { short: '?', color: '#888' };
  return h('span', { class: 'engine ' + cls, style: { '--ec': e.color }, title: e.name }, e.short);
}
const isDb = (type) => type === 'mysql' || type === 'mongo';

export class Sidebar {
  constructor() {
    this.filter = '';
    this.busy = new Set();
    this.cache = new Map(); // node key → { value } | { error } | { promise }
    this.rows = [];
    this.tree = h('div', { class: 'tree', role: 'tree', tabindex: '0' });
    this.empty = h('div', { class: 'tree-empty' }, h('div', { class: 'muted' }, 'No connections yet'),
      h('button', { class: 'btn primary sm', onclick: () => app.emit('cmd', 'new-connection') }, icon('plus'), 'New connection'));
    this.list = new VList({ scroller: this.tree, height: (i) => this.rows[i].h || 24, render: (i) => this.draw(this.rows[i]) });
    this.search = h('input', { class: 'input sm tree-search', placeholder: 'Filter tables', spellcheck: false, oninput: debounce(() => { this.filter = this.search.value.trim().toLowerCase(); this.render(); this.tree.scrollTop = 0; }, 100) });
    this.search.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); this.tree.focus(); this.move(1); } if (e.key === 'Escape') { this.search.value = ''; this.filter = ''; this.render(); } });
    this.el = h('aside', { class: 'sidebar' },
      h('div', { class: 'sb-top drag' },
        h('span', { class: 'grow' }),
        h('button', { class: 'icon-btn', title: 'New connection (⌘N)', onclick: () => app.emit('cmd', 'new-connection') }, icon('plus')),
        h('button', { class: 'icon-btn', title: 'New SQL editor (⌘T)', onclick: () => app.emit('cmd', 'new-editor') }, icon('code')),
        h('button', { class: 'icon-btn', title: 'Open quickly (⌘P)', onclick: () => app.emit('cmd', 'palette') }, icon('search')),
        h('button', { class: 'icon-btn', title: 'Tools', onclick: (e) => this.toolsMenu(e) }, icon('more'))),
      h('div', { class: 'sb-search' }, icon('search'), this.search),
      this.tree);
    this.tree.addEventListener('click', (e) => this.click(e));
    this.tree.addEventListener('dblclick', (e) => { const r = this.rows[this.list.indexOf(e)]; if (!r || e.target.closest('button')) return; if (r.onOpen) r.onOpen(); else if (r.expandable) this.toggle(r.key); });
    this.tree.addEventListener('contextmenu', (e) => { const r = this.rows[this.list.indexOf(e)]; if (!r?.menu) return; this.select(r.key); contextMenu(e, r.menu()); });
    this.tree.addEventListener('keydown', (e) => this.key(e));
    for (const evt of ['conn-state', 'connections', 'mcp', 'settings']) app.on(evt, () => this.render());
    app.on('conn-busy', (id, b) => { if (b) this.busy.add(id); else this.busy.delete(id); this.render(); });
    this.render();
  }
  toolsMenu(e) {
    const cmd = (c) => () => app.emit('cmd', c);
    contextMenu({ anchor: e.currentTarget }, [
      { label: 'Import file…', icon: 'upload', kbd: '⇧⌘I', onClick: cmd('import') }, { label: 'Dump…', icon: 'download', kbd: '⇧⌘D', onClick: cmd('dump') }, { label: 'Transfer…', icon: 'transfer', kbd: '⇧⌘T', onClick: cmd('transfer') }, '-',
      { label: 'ER diagram', icon: 'plan', onClick: cmd('diagram') }, { label: 'Compare schemas…', icon: 'compare', onClick: cmd('compare') }, { label: 'Server activity', icon: 'pulse', onClick: cmd('activity') }, '-',
      { label: 'Agent', icon: 'sparkles', kbd: '⇧⌘A', onClick: cmd('agent') }, { label: 'AI access…', icon: 'shield', kbd: '⇧⌘M', onClick: cmd('mcp') }, { label: 'Settings…', icon: 'settings', kbd: '⌘,', onClick: cmd('settings') },
    ]);
  }

  // ---------- state ----------
  toggle(key, force) {
    const want = force ?? !open.has(key);
    if (want) open.add(key); else open.delete(key);
    saveOpen();
    this.render();
  }
  /** Close the connection and fold its node, so the tree does not open it again straight away. */
  async disconnect(c) {
    open.delete(c.id);
    saveOpen();
    this.forget(c.id);
    app.state.errors.delete(c.id);
    try { await api.conn.disconnect(c.id); } catch (e) { toast(e.message, 'error'); }
    app.state.live.delete(c.id);
    app.emit('conn-state', c.id);
    toast(`Disconnected from ${c.name}`, 'info', 1600);
  }
  forget(prefix) { for (const k of [...this.cache.keys()]) if (k.startsWith(prefix)) this.cache.delete(k); }
  refresh(prefix) { this.forget(prefix); this.render(); }
  /** Children that load in the background: the value once it is there, else null (a “Loading…” or error row is added). */
  load(key, depth, fn) {
    const e = this.cache.get(key);
    if (e?.value) return e.value;
    if (e?.error) { this.message(e.error, depth, () => this.refresh(key)); return null; }
    if (!e) {
      const promise = fn().then((value) => { if (this.cache.get(key)?.promise === promise) { this.cache.set(key, { value: value || [], fn }); this.render(); } },
        (error) => { if (this.cache.get(key)?.promise === promise) { this.cache.set(key, { error }); this.render(); } });
      this.cache.set(key, { promise, fn });
    }
    this.message('Loading…', depth);
    return null;
  }
  /** Something changed on the server: ask again, but keep showing what is there until the answer comes. */
  revalidate(prefix) {
    for (const [key, e] of this.cache) if (key.startsWith(prefix) && e.value && e.fn) e.fn().then((value) => { if (this.cache.get(key) === e) { this.cache.set(key, { value: value || [], fn: e.fn }); this.render(); } }, () => { if (this.cache.get(key) === e) this.cache.delete(key); });
  }
  /** What the tree already knows about a schema's objects (for other views), or null. */
  known(connId, db, schema) { return this.cache.get(`${connId}/db/${db}/s/${schema}/objects`)?.value || null; }

  // ---------- drawing ----------
  /** Several changes often come together (connect: busy, state, busy); draw them once. */
  render() {
    if (!this.first) { this.first = true; this.renderNow(); return; }
    this.raf ||= requestAnimationFrame(() => { this.raf = 0; this.renderNow(); });
  }
  renderNow() {
    const conns = app.state.connections;
    this.empty.remove();
    this.rows = [];
    for (const c of conns) this.conn(c);
    this.list.set(this.rows.length);
    if (!conns.length) this.tree.append(this.empty);
  }
  push(r) { this.rows.push(r); return r; }
  message(m, depth, retry) {
    const err = m instanceof Error;
    const text = err ? m.message.replace(/^(\[[^\]]*\])+\s*/, '') : m;
    const lines = err ? Math.min(3, Math.ceil(text.length / 34)) : 1;
    this.push({ key: null, msg: text, err, depth, retry, h: err ? 8 + lines * 17 : 24 });
  }
  draw(r) {
    if (r.key === null) {
      return h('div', { class: 'tn tn-msg' + (r.err ? ' err' : ''), style: { '--d': r.depth, height: (r.h || 24) + 'px' } }, h('span', { class: 'tn-tw' }), r.err ? icon('warning') : h('span', { class: 'spin' }), h('span', { class: 'tn-label', title: r.err ? r.msg : null }, r.msg),
        r.err && r.retry ? h('button', { class: 'link', onclick: r.retry }, 'Retry') : null);
    }
    const label = this.filter && r.hit ? mark(r.label, this.filter) : r.label;
    return h('div', { class: 'tn ' + (r.cls || '') + (this.selected === r.key ? ' sel' : ''), style: { '--d': r.depth }, title: r.title ? (typeof r.title === 'function' ? r.title() : r.title) : null, role: 'treeitem' },
      h('span', { class: 'tn-tw' }, r.expandable ? icon(r.open ? 'chevronDown' : 'chevronRight') : null),
      r.iconEl(), h('span', { class: 'tn-label' }, label), r.sub != null && r.sub !== '' ? h('span', { class: 'tn-sub' }, r.sub) : null, r.extra?.());
  }
  select(key) {
    this.selected = key;
    for (const el of this.list.body.children) el.classList.toggle('sel', !!key && this.rows[el.vi]?.key === key);
  }
  click(e) {
    const r = this.rows[this.list.indexOf(e)];
    if (!r || r.key === null || e.target.closest('button')) return;
    this.select(r.key);
    if (r.expandable && (e.target.closest('.tn-tw') || !r.onOpen)) this.toggle(r.key);
  }
  move(d) {
    let i = this.rows.findIndex((r) => r.key === this.selected);
    do i += d; while (this.rows[i] && this.rows[i].key === null);
    if (!this.rows[i]) return;
    this.list.reveal(i); this.list.draw(false);
    this.select(this.rows[i].key);
  }
  key(e) {
    if (e.target !== this.tree || e.metaKey || e.ctrlKey) return;
    const i = this.rows.findIndex((r) => r.key === this.selected);
    const r = this.rows[i];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); this.move(e.key === 'ArrowDown' ? 1 : -1); return; }
    if (e.key.length === 1 && /\S/.test(e.key)) { this.search.focus(); return; } // typing goes to the filter
    if (!r) return;
    if (e.key === 'ArrowRight' && r.expandable && !r.open) this.toggle(r.key, true);
    else if (e.key === 'ArrowLeft') {
      if (r.expandable && r.open) this.toggle(r.key, false);
      else for (let k = i - 1; k >= 0; k--) if (this.rows[k].depth < r.depth && this.rows[k].key) { this.select(this.rows[k].key); this.list.reveal(k); break; }
    } else if (e.key === 'Enter') { if (r.onOpen) r.onOpen(); else if (r.expandable) this.toggle(r.key); } else return;
    e.preventDefault();
  }

  // ---------- nodes ----------
  conn(c) {
    const key = c.id;
    const isLive = app.isLive(c.id);
    const err = app.state.errors.get(c.id);
    const pol = app.state.mcp.policies?.[c.id];
    const where = c.type === 'sqlite' ? (c.file || '').split('/').pop() : `${c.host || 'localhost'}:${c.port || ''}${c.database ? '/' + c.database : ''}`;
    this.push({
      key, depth: 0, h: 28, label: c.name, sub: where, cls: 'tn-conn', open: open.has(key), expandable: true, title: err || `${c.name}\n${where}${c.sshOn ? `\nthrough SSH ${c.sshHost}` : ''}${c.readOnly ? '\nread-only' : ''}${isLive ? '\n' + app.state.live.get(c.id) : ''}`,
      iconEl: () => h('span', { class: 'tn-ic' }, engineBadge(c.type), h('span', { class: 'dot ' + (this.busy.has(c.id) ? 'busy' : isLive ? 'on' : err ? 'err' : '') })),
      extra: () => [c.readOnly ? h('span', { class: 'tn-lock', title: 'Opened read-only' }, icon('lock')) : null,
        pol && pol.access && pol.access !== 'off' && app.state.mcp.enabled ? h('span', { class: 'tn-ai ' + pol.access, title: `AI clients: ${pol.access === 'write' ? 'read & write' : 'read only'}${pol.scope === 'custom' ? ' (some tables)' : ''}` }, icon('sparkles')) : null,
        c.color ? h('span', { class: 'tn-color', style: { background: c.color } }) : null,
        isLive ? h('button', { class: 'tn-act', title: 'Disconnect', onclick: () => this.disconnect(c) }, icon('disconnect')) : null],
      onOpen: () => this.toggle(key),
      menu: () => [
        isLive ? { label: 'Disconnect', icon: 'disconnect', onClick: () => this.disconnect(c) } : { label: 'Connect', icon: 'plug', onClick: () => { app.state.errors.delete(c.id); this.toggle(key, true); } },
        { label: 'New SQL editor', icon: 'code', kbd: '⌘T', onClick: () => app.emit('open-editor', { connId: c.id }) },
        { label: 'Refresh', icon: 'refresh', onClick: () => { this.forget(c.id); api.cache.clear(c.id); app.emit('refresh-meta', c.id); this.render(); } },
        '-',
        { label: 'Import file…', icon: 'upload', onClick: () => app.emit('import', { connId: c.id }) },
        { label: 'Dump…', icon: 'download', onClick: () => app.emit('dump', { connId: c.id }) },
        { label: 'Transfer to another database…', icon: 'transfer', onClick: () => app.emit('transfer', { connId: c.id }) },
        { label: 'Compare schemas…', icon: 'compare', onClick: () => app.emit('compare', { connId: c.id }) },
        !['sqlite', 'db2'].includes(c.type) ? { label: 'Server activity', icon: 'pulse', onClick: () => app.emit('activity', { connId: c.id }) } : null,
        { label: 'AI access…', icon: 'sparkles', onClick: () => app.emit('mcp', { connId: c.id }) },
        '-',
        { label: 'Edit connection…', icon: 'edit', onClick: () => app.emit('edit-connection', c) },
        { label: 'Duplicate', icon: 'copy', onClick: () => app.emit('edit-connection', { ...c, id: undefined, name: c.name + ' copy' }) },
        { label: 'Delete', icon: 'trash', danger: true, onClick: async () => { if (await confirmBox({ title: 'Delete connection?', message: `“${c.name}” will be removed from Pelican. The database itself is not touched.`, ok: 'Delete', danger: true })) app.emit('delete-connection', c.id); } },
      ],
    });
    if (!open.has(key)) return;
    if (!isLive) {
      if (err) { this.message(new Error(err), 1, () => { app.state.errors.delete(c.id); this.render(); }); return; }
      this.message('Connecting…', 1);
      if (!this.busy.has(c.id)) app.connect(c.id).catch(() => {}); // conn-state draws the result
      return;
    }
    if (c.type === 'postgres' && c.showAllDatabases) for (const db of this.load(c.id + '/dbs', 1, () => api.meta.databases(c.id)) || []) this.db(c, db);
    else this.schemas(c, c.type === 'postgres' ? (c.database || 'postgres') : null, 1);
  }
  db(c, db) {
    const key = `${c.id}/db/${db}`;
    this.push({ key, depth: 1, label: db, iconEl: () => icon('database', 'tn-ic2'), expandable: true, open: open.has(key),
      menu: () => [
        { label: 'New SQL editor', icon: 'code', onClick: () => app.emit('open-editor', { connId: c.id, db }) },
        { label: 'Dump database…', icon: 'download', onClick: () => app.emit('dump', { connId: c.id, db }) },
        { label: 'Transfer database…', icon: 'transfer', onClick: () => app.emit('transfer', { connId: c.id, db }) },
        { label: 'Refresh', icon: 'refresh', onClick: () => this.refresh(key) }] });
    if (open.has(key)) this.schemas(c, db, 2);
  }
  schemas(c, db, depth) {
    const list = this.load(`${c.id}/db/${db}/schemas`, depth, () => api.meta.schemas(c.id, db));
    if (!list) return;
    if (!list.length) this.message(new Error('No schemas'), depth);
    if (list.length === 1 && c.type === 'sqlite') { this.objects(c, db, list[0], depth); return; }
    for (const s of list) this.schema(c, db, s, depth);
  }
  schema(c, db, schema, depth) {
    const key = `${c.id}/db/${db}/s/${schema}`;
    const what = isDb(c.type) ? 'database' : 'schema';
    const at = { connId: c.id, db, schema };
    this.push({ key, depth, label: schema, iconEl: () => icon(what, 'tn-ic2'), expandable: true, open: open.has(key),
      menu: () => [
        { label: 'New SQL editor here', icon: 'code', onClick: () => app.emit('open-editor', at) },
        c.type !== 'mongo' ? { label: 'ER diagram', icon: 'plan', onClick: () => app.emit('diagram', at) } : null,
        { label: 'Ask the agent…', icon: 'sparkles', onClick: () => app.emit('ask-agent', { at, text: '' }) },
        '-',
        { label: `Import file into this ${what}…`, icon: 'upload', onClick: () => app.emit('import', at) },
        { label: `Dump ${what}…`, icon: 'download', onClick: () => app.emit('dump', at) },
        { label: `Transfer ${what}…`, icon: 'transfer', onClick: () => app.emit('transfer', at) },
        c.type !== 'mongo' ? { label: 'Compare with another schema…', icon: 'compare', onClick: () => app.emit('compare', at) } : null,
        '-',
        { label: 'Copy name', icon: 'copy', onClick: () => api.clipboard.write(schema) },
        { label: 'Refresh', icon: 'refresh', onClick: () => { this.refresh(key); app.emit('refresh-meta', c.id); } }] });
    if (open.has(key) || this.filter) this.objects(c, db, schema, depth + 1);
  }
  objects(c, db, schema, depth) {
    const key = `${c.id}/db/${db}/s/${schema}/objects`;
    const objs = this.load(key, depth, () => api.meta.objects(c.id, db, schema).then((list) => {
      // sizes are slow to measure on big schemas, and only the tooltips use them: fill them in later
      if (c.type === 'postgres' && list.length) api.meta.sizes(c.id, db, schema).then((m) => { for (const o of list) o.size = m[o.name] ?? null; }).catch(() => {});
      return list;
    }));
    if (!objs) return;
    const f = this.filter;
    const shown = f ? objs.filter((o) => o.name.toLowerCase().includes(f)) : objs;
    const groups = c.type === 'mongo' ? [['Collections', 'collection'], ['Views', 'view']] : [['Tables', 'table'], ['Views', 'view']];
    for (const [label, ic] of groups) {
      const list = shown.filter((o) => (o.kind === 'view') === (label === 'Views'));
      if (!list.length && (label === 'Views' || f)) continue;
      const gk = `${key}/${label}`;
      const isOpen = open.has(gk) || !!f;
      this.push({ key: gk, depth, label, sub: fmtNum(list.length), iconEl: () => icon('folder', 'tn-ic2 folder'), expandable: true, open: isOpen, cls: 'tn-folder' });
      if (isOpen) for (const o of list) this.object(c, db, schema, o, depth + 1, ic);
    }
  }
  object(c, db, schema, o, depth, ic) {
    const key = `${c.id}/db/${db}/s/${schema}/o/${o.name}`;
    const addr = { connId: c.id, db, schema, table: o.name, kind: o.kind };
    const isOpen = open.has(key);
    this.push({ key, depth, label: o.name, hit: true, sub: o.rows != null ? fmtNum(o.rows) : '', iconEl: () => icon(ic, 'tn-ic2 ' + ic), expandable: true, open: isOpen, cls: 'tn-obj',
      title: () => `${schema}.${o.name}${o.sub ? ' · ' + o.sub : ''}${o.partitionKey ? `\nPARTITION BY ${o.partitionKey} · ${o.partitions} partitions` : ''}${o.rows != null ? '\n≈ ' + fmtNum(o.rows) + ' rows' : ''}${o.size ? '\n' + fmtBytes(o.size) : ''}${o.comment ? '\n' + o.comment : ''}`,
      extra: o.partitionKey ? () => h('span', { class: 'tn-part', title: `Partitioned: ${o.partitionKey}` }, icon('layers')) : null,
      onOpen: () => app.emit('open-table', addr),
      menu: () => {
        const scope = app.state.mcp.policies?.[c.id];
        return [
          { label: 'Open data', icon: 'table', onClick: () => app.emit('open-table', addr) },
          { label: 'Open structure', icon: 'column', onClick: () => app.emit('open-table', { ...addr, tab: 'columns' }) },
          { label: c.type === 'mongo' ? 'Query in editor' : 'SELECT in editor', icon: 'code', onClick: () => app.emit('open-editor', { connId: c.id, db, schema, text: c.type === 'mongo' ? `db.getCollection(${JSON.stringify(o.name)}).find({}).limit(100)` : `SELECT * FROM ${app.qualified(c, schema, o.name)}${c.type === 'db2' ? ' FETCH FIRST 100 ROWS ONLY' : ' LIMIT 100'};`, run: true }) },
          { label: 'Show DDL', icon: 'file', onClick: () => app.emit('open-table', { ...addr, tab: 'ddl' }) },
          c.type !== 'mongo' && o.kind !== 'view' ? { label: 'Show in ER diagram', icon: 'plan', onClick: () => app.emit('diagram', { connId: c.id, db, schema, table: o.name }) } : null,
          { label: 'Ask the agent about it…', icon: 'sparkles', onClick: () => app.emit('ask-agent', { at: addr, text: `About ${schema}.${o.name}: ` }) },
          '-',
          { label: 'Export rows…', icon: 'export', onClick: () => app.emit('export', { ...addr }) },
          o.kind !== 'view' ? { label: 'Import file into it…', icon: 'upload', onClick: () => app.emit('import', addr) } : null,
          { label: 'Dump table…', icon: 'download', onClick: () => app.emit('dump', { connId: c.id, db, schema, tables: [o.name] }) },
          o.kind !== 'view' ? { label: `Transfer ${c.type === 'mongo' ? 'collection' : 'table'}…`, icon: 'transfer', onClick: () => app.emit('transfer', { connId: c.id, db, schema, tables: [o.name] }) } : null,
          '-',
          { label: 'Copy name', icon: 'copy', onClick: () => api.clipboard.write(o.name) },
          { label: 'Copy qualified name', onClick: () => api.clipboard.write(app.qualified(c, schema, o.name)) },
          scope && (scope.access || 'off') !== 'off' && scope.scope === 'custom' ? { label: 'Shared with AI clients?', icon: 'shield', onClick: () => app.emit('mcp', { connId: c.id }) } : null,
        ];
      } });
    if (!isOpen) return;
    for (const col of this.load(`${key}/cols`, depth + 1, () => api.meta.columns(c.id, db, schema, o.name)) || []) {
      this.push({ key: `${key}/col/${col.name}`, depth: depth + 1, h: 21, label: col.name, sub: col.type, cls: 'tn-col', iconEl: () => icon(col.pk ? 'key' : 'column', 'tn-ic2 ' + (col.pk ? 'pk' : 'col')),
        title: `${col.name} ${col.type}${col.nullable ? '' : ' NOT NULL'}${col.default != null ? ' DEFAULT ' + col.default : ''}${col.comment ? '\n' + col.comment : ''}`,
        menu: () => [{ label: 'Copy name', icon: 'copy', onClick: () => api.clipboard.write(col.name) }, { label: 'Insert into the editor', icon: 'code', onClick: () => app.emit('insert-text', col.name) }] });
    }
    if (o.partitionKey) this.partitions(c, db, schema, o, depth + 1);
  }
  /** A partitioned table's partitions (sub-partitions indented under theirs); each opens like a table. */
  partitions(c, db, schema, o, depth) {
    const key = `${c.id}/db/${db}/s/${schema}/o/${o.name}/parts`;
    this.push({ key, depth, label: 'Partitions', sub: String(o.partitions ?? ''), iconEl: () => icon('folder', 'tn-ic2 folder'), expandable: true, open: open.has(key), cls: 'tn-folder', title: `PARTITION BY ${o.partitionKey}` });
    if (!open.has(key)) return;
    for (const p of this.load(key + '/list', depth + 1, () => api.meta.partitions(c.id, db, schema, o.name).then((x) => x?.partitions || [])) || []) {
      const addr = { connId: c.id, db, schema: p.schema, table: p.name, kind: 'table' };
      this.push({ key: `${key}/${p.schema}.${p.name}`, depth: depth + p.level, label: p.name, sub: p.rows != null ? fmtNum(p.rows) : '', iconEl: () => icon(p.partitioned ? 'layers' : 'table', 'tn-ic2 table'), cls: 'tn-obj tn-partition',
        title: `${p.schema}.${p.name}\n${p.bound}${p.key ? '\nPARTITION BY ' + p.key : ''}${p.rows != null ? '\n≈ ' + fmtNum(p.rows) + ' rows' : ''}${p.size ? '\n' + fmtBytes(p.size) : ''}`,
        onOpen: () => app.emit('open-table', addr),
        menu: () => [
          { label: 'Open data', icon: 'table', onClick: () => app.emit('open-table', addr) },
          { label: 'Show DDL', icon: 'file', onClick: () => app.emit('open-table', { ...addr, tab: 'ddl' }) },
          { label: 'SELECT in editor', icon: 'code', onClick: () => app.emit('open-editor', { connId: c.id, db, schema, text: `SELECT * FROM ${app.qualified(c, p.schema, p.name)} LIMIT 100;`, run: true }) },
          '-',
          { label: 'Copy name', icon: 'copy', onClick: () => api.clipboard.write(p.name) },
          { label: 'Copy bound', onClick: () => api.clipboard.write(p.bound) },
        ] });
    }
  }
}

function mark(text, q) {
  const i = text.toLowerCase().indexOf(q);
  return i < 0 ? text : [text.slice(0, i), h('mark', {}, text.slice(i, i + q.length)), text.slice(i + q.length)];
}

export function connectionSubtitle(c) {
  return c.type === 'sqlite' ? c.file : `${c.user ? c.user + '@' : ''}${c.host || 'localhost'}:${c.port || ''}${c.database ? '/' + c.database : ''}`;
}
export { toast, clear };
