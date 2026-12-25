import './styles/app.css';
import { h, icon, clear, uid, dragger, debounce, $ } from './ui/h.js';
import { contextMenu, toast, closeMenus } from './ui/overlay.js';
import { app, api } from './app.js';
import { Sidebar, engineBadge } from './views/sidebar.js';
import { TableView } from './views/table.js';
import { EditorView } from './views/editor.js';
import { HistoryPanel } from './views/history.js';
import { forgetCatalog } from './lib/catalog.js';
import { ENGINES } from './ui/icons.js';

// Dialogs and the less common views load when they are first opened.
const later = {
  connection: () => import('./dialogs/connection.js').then((m) => m.connectionDialog), dump: () => import('./dialogs/dump.js').then((m) => m.dumpDialog), transfer: () => import('./dialogs/transfer.js').then((m) => m.transferDialog),
  mcp: () => import('./dialogs/mcp.js').then((m) => m.mcpDialog), settings: () => import('./dialogs/settings.js').then((m) => m.settingsDialog), import: () => import('./dialogs/import.js').then((m) => m.importDialog), export: () => import('./dialogs/export.js').then((m) => m.exportDialog),
};
const dialog = (name, arg) => later[name]().then((f) => f(arg)).catch((e) => toast(e.message, 'error'));

/** Kinds of tabs. A tab that was open last time stays a title until someone looks at it. */
const KINDS = {
  editor: { icon: () => 'code', title: (s) => s.title || '', key: (s) => 'editor:' + s.id, make: (s) => (s.text != null ? new EditorView(s) : api.scripts.text(s.id).then((text) => new EditorView({ ...s, text }))) },
  table: { icon: (s) => TableView.iconFor(s.addr), title: (s) => s.addr.table, key: (s) => TableView.keyFor(s.addr), make: (s) => new TableView(s.addr, s.state) },
  diagram: { icon: () => 'plan', title: (s) => `${s.schema || 'main'} diagram`, key: (s) => `diagram:${s.connId}:${s.db ?? null}:${s.schema}`, make: (s) => import('./views/diagram.js').then((m) => new m.DiagramView(s)) },
  activity: { icon: () => 'pulse', title: (s) => `Activity · ${app.conn(s.connId)?.name || ''}`, key: (s) => `activity:${s.connId}`, make: (s) => import('./views/activity.js').then((m) => new m.ActivityView(s)) },
  compare: { icon: () => 'compare', title: () => 'Compare schemas', key: () => 'compare', make: (s) => import('./views/compare.js').then((m) => new m.CompareView(s)) },
};
class Tab {
  constructor(kind, spec) { Object.assign(this, { id: uid('t'), kind, saved: spec, view: null }); }
  get spec() { return this.view ? (this.kind === 'editor' ? this.view.meta() : this.view.spec()) : this.saved; }
  get key() { return KINDS[this.kind].key(this.saved); }
  get connId() { return this.view?.addr?.connId || this.view?.connId || this.saved.addr?.connId || this.saved.connId; }
  title() { return KINDS[this.kind].title(this.spec) || app.conn(this.connId)?.name || 'Script'; }
  icon() { return KINDS[this.kind].icon(this.saved); }
  /** Create the view (now, or once its code or text has loaded). */
  build() {
    if (this.view) return this.view;
    if (this.building) return this.building;
    const done = (v) => { this.view = v; this.building = null; v.el.style.display = 'none'; if (tabs.includes(this)) content.append(v.el); else v.destroy?.(); return v; };
    const v = KINDS[this.kind].make(this.saved);
    if (v instanceof Promise) return (this.building = v.then(done));
    return done(v);
  }
}

const tabs = [];
const closed = []; // recently closed, newest last
let active = null;
let sidebar; let history; let tabbar; let content; let dock; let status; let shell; let agent = null; let agentWrap;

async function boot() {
  const s = await api.app.state();
  Object.assign(app.state, { connections: s.connections, settings: s.settings, mcp: s.mcp, types: s.types, version: s.version, layout: s.layout || {}, home: s.home, dumpDir: s.downloads });
  for (const l of s.live) app.state.live.set(l.id, l.version);
  applyTheme();

  sidebar = new Sidebar();
  history = new HistoryPanel();
  tabbar = h('div', { class: 'tabbar drag' });
  content = h('div', { class: 'content' });
  status = h('footer', { class: 'statusbar' });
  dock = h('div', { class: 'dock-wrap' }, h('div', { class: 'vsplit' }), history.el);
  const sbResize = h('div', { class: 'sb-resize' });
  agentWrap = h('div', { class: 'agent-wrap' }, h('div', { class: 'ag-resize' }));
  const main = h('main', { class: 'main' }, tabbar, content, dock, status);
  const { layout } = app.state;
  shell = h('div', { class: 'app' + (layout.sidebarHidden ? ' no-sidebar' : '') + (layout.dockOpen ? '' : ' no-dock') + ' no-agent' }, sidebar.el, sbResize, main, agentWrap);
  document.body.append(shell);
  const css = document.documentElement.style;
  css.setProperty('--sb-w', (layout.sidebarW || 280) + 'px');
  css.setProperty('--dock-h', (layout.dockH || 220) + 'px');
  css.setProperty('--ag-w', (layout.agentW || 400) + 'px');
  dragger(sbResize, { onStart: () => sidebar.el.offsetWidth, onMove: (d, w0) => css.setProperty('--sb-w', Math.max(200, Math.min(560, w0 + d)) + 'px'), onEnd: () => api.layout.set({ sidebarW: sidebar.el.offsetWidth }) });
  dragger(dock.firstChild, { axis: 'y', onStart: () => dock.offsetHeight, onMove: (d, h0) => css.setProperty('--dock-h', Math.max(100, Math.min(window.innerHeight - 220, h0 - d)) + 'px'), onEnd: () => api.layout.set({ dockH: dock.offsetHeight }) });
  dragger(agentWrap.firstChild, { onStart: () => agentWrap.offsetWidth, onMove: (d, w0) => css.setProperty('--ag-w', Math.max(300, Math.min(window.innerWidth - 560, w0 - d)) + 'px'), onEnd: () => api.layout.set({ agentW: agentWrap.offsetWidth }) });

  // tabs come back where they were; only the one in front is loaded
  const scripts = new Map((s.scripts || []).map((x) => [x.id, x]));
  for (const t of s.tabs?.list || []) {
    if (t.kind === 'editor') { const m = scripts.get(t.id); if (m) { tabs.push(new Tab('editor', m)); scripts.delete(t.id); } }
    else if (KINDS[t.kind] && t.kind !== 'compare' && app.conn(t.spec?.addr?.connId || t.spec?.connId)) tabs.push(new Tab(t.kind, t.spec));
  }
  for (const m of scripts.values()) if (!m.connId || app.conn(m.connId)) tabs.push(new Tab('editor', m));
  wire();
  if (tabs.length) activate(tabs[Math.min(s.tabs?.active ?? tabs.length - 1, tabs.length - 1)] || tabs[0]); else { drawTabs(); showWelcome(); }
  drawStatus();
  if (layout.dockOpen) history.show(true);
  if (layout.agentOpen) openAgent(false);
  requestAnimationFrame(() => document.body.classList.add('ready'));
}

function applyTheme() {
  const t = app.state.settings.theme;
  document.documentElement.dataset.theme = t === 'light' || t === 'dark' ? t : '';
  document.documentElement.style.setProperty('--code-size', (app.state.settings.fontSize || 13) + 'px');
}

// ---------------- tabs ----------------
/** Open a tab, or bring the one that shows the same thing to the front. */
function openTab(kind, spec, { front = true } = {}) {
  let t = tabs.find((x) => x.key === KINDS[kind].key(spec));
  if (!t) { t = new Tab(kind, spec); tabs.splice(active ? tabs.indexOf(active) + 1 : tabs.length, 0, t); $('.welcome', content)?.remove(); persist(); }
  if (front) activate(t); else drawTabs();
  return t;
}
function activate(t) {
  if (!t) return null;
  active = t;
  $('.welcome', content)?.remove();
  for (const x of tabs) if (x !== t && x.view) x.view.el.style.display = 'none';
  const show = (v) => {
    if (active !== t) return v;
    v.el.style.display = '';
    v.shown?.();
    drawTabs(); drawStatus();
    app.emit('tab-active');
    setTimeout(() => { if (active === t && !document.activeElement?.closest('.agent, .modal, .pal')) v.focus?.(); }, 0);
    return v;
  };
  const v = t.build();
  persist();
  if (v instanceof Promise) { drawTabs(); return v.then(show, (e) => toast(e.message, 'error')); }
  return show(v);
}
async function closeTab(t, { force = false, keepScript = false } = {}) {
  if (!force && t.view?.dirty?.()) { activate(t); if (!(await t.view.okToDiscard())) return false; }
  const i = tabs.indexOf(t);
  if (i < 0) return true;
  const { spec } = t;
  if (t.kind === 'editor') { spec.text = t.view ? t.view.ed.text : await api.scripts.text(t.saved.id); if (!spec.text.trim()) spec.text = null; }
  if (!force && (t.kind !== 'editor' || spec.text)) { closed.push({ kind: t.kind, spec }); if (closed.length > 20) closed.shift(); }
  tabs.splice(i, 1);
  t.view?.el.remove();
  t.view?.destroy?.();
  if (t.kind === 'editor' && !keepScript) api.scripts.delete(t.saved.id);
  if (active === t) { active = null; const n = tabs[Math.min(i, tabs.length - 1)]; if (n) activate(n); else { drawStatus(); showWelcome(); app.emit('tab-active'); } }
  drawTabs();
  persist();
  return true;
}
function reopenTab() {
  const c = closed.pop();
  if (!c) { toast('No closed tab to reopen.', 'info', 1600); return; }
  if (c.kind === 'editor') api.scripts.save({ id: c.spec.id, text: c.spec.text });
  if (c.kind === 'editor' || app.conn(c.spec.addr?.connId || c.spec.connId) || c.kind === 'compare') openTab(c.kind, c.spec);
}
const persist = debounce(() => {
  api.scripts.tabs(tabs.filter((t) => t.kind === 'editor').map((t) => ({ ...t.spec, text: undefined })));
  api.tabs.save({ active: tabs.indexOf(active), list: tabs.map((t) => (t.kind === 'editor' ? { kind: 'editor', id: t.saved.id } : { kind: t.kind, spec: t.spec })) });
}, 300);
function drawTabs() {
  clear(tabbar);
  const many = new Set(tabs.map((t) => t.connId)).size > 1;
  tabbar.append(h('div', { class: 'tabs-scroll' }, tabs.map((t) => {
    const c = app.conn(t.connId);
    const { spec } = t; const title = t.title();
    const el = h('div', { class: 'tab' + (t === active ? ' on' : '') + (t.view ? '' : ' cold'), title: spec.addr ? `${c?.name} · ${spec.addr.schema || ''}.${spec.addr.table}` : `${title}${c && title !== c.name ? ' · ' + c.name : ''}` },
      c?.color ? h('span', { class: 'tab-color', style: { background: c.color } }) : null,
      icon(t.icon(), 'tab-ic ' + t.icon()), h('span', { class: 'tab-t' }, title), t.kind === 'editor' ? h('span', { class: 'tab-sub' }, spec.schema || '') : t.kind === 'table' && many ? h('span', { class: 'tab-sub' }, c?.name) : null,
      t.view?.dirty?.() ? h('span', { class: 'tab-dirty', title: 'Unsaved changes' }) : null,
      h('button', { class: 'tab-x', title: 'Close (⌘W)', onclick: (e) => { e.stopPropagation(); closeTab(t); } }, icon('x')));
    el.addEventListener('mousedown', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t); } else if (e.button === 0 && !e.target.closest('.tab-x') && t !== active) activate(t); });
    el.addEventListener('contextmenu', (e) => contextMenu(e, [
      { label: 'Close', kbd: '⌘W', onClick: () => closeTab(t) },
      { label: 'Close others', onClick: async () => { for (const x of [...tabs]) if (x !== t) await closeTab(x); } },
      { label: 'Close all', onClick: async () => { for (const x of [...tabs]) await closeTab(x); } },
      closed.length ? { label: 'Reopen closed tab', icon: 'undo', onClick: reopenTab } : null,
    ]));
    return el;
  })), h('button', { class: 'icon-btn tab-new', title: 'New SQL editor (⌘T)', onclick: () => newEditor() }, icon('plus')), h('span', { class: 'grow' }),
  h('button', { class: 'btn sm ghost tab-agent' + (shell.classList.contains('no-agent') ? '' : ' on'), title: app.agentBusy ? 'The agent is working (⇧⌘A)' : 'Agent (⇧⌘A)', onclick: () => toggleAgent() }, app.agentBusy ? h('span', { class: 'spin' }) : icon('sparkles'), 'Agent'));
  tabbar.querySelector('.tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
/** The connection, database and schema of what is on screen. */
function here(connId) {
  const v = active?.view;
  const at = v?.addr ? v.addr : v?.connId ? { connId: v.connId, db: v.db, schema: v.schema } : null;
  if (at && (!connId || at.connId === connId)) return { connId: at.connId, db: at.db ?? null, schema: at.schema ?? null };
  return { connId: connId || app.state.connections[0]?.id, db: null, schema: null };
}
function newEditor(o = {}) {
  const at = here(o.connId);
  const spec = { id: uid('s'), connId: o.connId || at.connId, db: o.db ?? at.db, schema: o.schema ?? at.schema, text: o.text || '', run: o.run, title: o.title, savedId: o.savedId };
  if (o.text) api.scripts.save({ id: spec.id, text: o.text });
  return openTab('editor', spec).view;
}

// ---------------- agent ----------------
async function openAgent(focus = true) {
  shell.classList.remove('no-agent');
  if (!agent) {
    const { AgentPanel } = await import('./views/agent.js');
    agent ||= new AgentPanel({ onClose: () => toggleAgent(false) });
    agentWrap.append(agent.el);
  }
  if (!app.state.layout.agentOpen) { app.state.layout.agentOpen = true; api.layout.set({ agentOpen: true }); }
  drawTabs(); drawStatus();
  if (focus) agent.focus();
  return agent;
}
function toggleAgent(on = shell.classList.contains('no-agent')) {
  if (on) { openAgent(); return; }
  shell.classList.add('no-agent');
  app.state.layout.agentOpen = false;
  api.layout.set({ agentOpen: false });
  drawTabs(); drawStatus();
  active?.view?.focus?.();
}
/** What the agent is told about the screen. */
app.context = () => {
  const v = active?.view;
  if (!v) { const c = app.state.connections.find((x) => app.isLive(x.id)); return c ? { conn: c } : null; }
  const c = v.context?.() || {};
  const conn = app.conn(v.addr?.connId || c.connId || v.connId);
  if (!conn) return null;
  return { ...c, conn, kind: active.kind, icon: active.icon(), label: v.addr ? v.addr.table : active.kind === 'editor' ? (c.selection ? 'the selected SQL' : c.sql ? 'this query' : '') : active.title() };
};
const rowsView = () => (active?.view?.rowsForAgent ? active.view : [...tabs].reverse().find((t) => t.view?.rowsForAgent && t.kind === 'table')?.view);
const agentAsks = {
  rows: (q) => rowsView()?.rowsForAgent(q.max) || null,
  'open-sql': (q) => { newEditor({ connId: q.connId, db: q.db, schema: q.schema, text: q.sql, run: q.run }); return true; },
  'open-table': (q) => { app.emit('open-table', { ...q.addr, state: { where: q.where } }); return true; },
};

// ---------------- welcome ----------------
function showWelcome() {
  if (active || $('.welcome', content)) return;
  const found = h('div', { class: 'w-found' });
  const act = (ic, label, key, cmd) => h('button', { class: 'w-act', onclick: () => command(cmd) }, icon(ic), h('b', {}, label), h('span', { class: 'muted' }, key));
  const el = h('div', { class: 'welcome' },
    h('div', { class: 'w-hero' }, h('img', { src: './logo.svg', class: 'w-logo', alt: '' }), h('div', {}, h('h1', {}, 'Pelican'), h('div', { class: 'muted' }, 'PostgreSQL · MySQL · SQLite · MongoDB · Db2'))),
    h('div', { class: 'w-actions' }, act('plus', 'New connection', '⌘N', 'new-connection'), act('code', 'SQL editor', '⌘T', 'new-editor'), act('search', 'Open quickly', '⌘P', 'palette'), act('sparkles', 'Agent', '⇧⌘A', 'agent'),
      act('upload', 'Import a file', '⇧⌘I', 'import'), act('download', 'Dump', '⇧⌘D', 'dump'), act('transfer', 'Transfer', '⇧⌘T', 'transfer'), act('shield', 'AI access', '⇧⌘M', 'mcp')),
    found,
    h('div', { class: 'w-keys' }, [['⌘↵', 'Run statement'], ['⇧⌘↵', 'Run script'], ['⌘E', 'Explain plan'], ['⌘R', 'Refresh, skip cache'], ['⌘J', 'Query Manager'], ['⌘I', 'Ask the agent']].map(([k, l]) => h('div', {}, h('kbd', {}, k), h('span', {}, l)))));
  content.append(el);
  api.conn.detect().then((list) => {
    const fresh = list.filter((f) => !app.state.connections.some((c) => c.type === f.type && +c.port === f.port));
    if (!fresh.length) return;
    found.append(h('div', { class: 'w-sub' }, 'Found on this Mac'), fresh.map((f) => h('button', { class: 'found-item', onclick: () => dialog('connection', { type: f.type, host: 'localhost', port: f.port, user: app.state.types[f.type]?.user, database: app.state.types[f.type]?.database, name: '' }) },
      engineBadge(f.type), h('span', {}, ENGINES[f.type].name), h('span', { class: 'muted mono' }, `localhost:${f.port}`), h('span', { class: 'grow' }), h('span', { class: 'link' }, 'Connect'))));
  }).catch(() => {});
}

// ---------------- status bar ----------------
function drawStatus() {
  clear(status);
  const c = app.conn(active?.connId);
  const m = app.state.mcp;
  const shared = app.state.connections.filter((x) => (m.policies?.[x.id]?.access || 'off') !== 'off').length;
  status.append(
    c ? h('span', { class: 'sb-item' }, engineBadge(c.type, 'xs'), h('span', {}, c.name), app.state.live.get(c.id) ? h('span', { class: 'muted' }, app.state.live.get(c.id)) : h('span', { class: 'muted' }, 'not connected')) : h('span', { class: 'sb-item muted' }, 'Pelican'),
    c?.guard ? h('span', { class: 'sb-item sb-prod', title: 'Marked as production: Pelican asks before every change' }, icon('shield'), 'Production') : null,
    c?.readOnly ? h('span', { class: 'sb-item', title: 'Opened read-only' }, icon('lock'), 'Read-only') : null,
    h('span', { class: 'grow' }),
    h('button', { class: 'sb-item sb-btn' + (app.state.settings.cache ? ' on' : ''), title: app.state.settings.cache ? 'Cached results are on — reopening a table or re-running a read uses rows already fetched. Click to turn off.' : 'Cache is off — every view fetches from the database. Click to turn on.', onclick: () => toggleCache() }, icon('zap'), app.state.settings.cache ? 'Cache on' : 'Cache off'),
    h('button', { class: 'sb-item sb-btn' + (m.enabled && m.running ? ' on ai' : ''), title: 'What other AI apps may use (MCP)', onclick: () => dialog('mcp') }, icon('shield'), m.enabled && m.running ? `MCP · ${shared} shared` : 'MCP off'),
    h('button', { class: 'sb-item sb-btn' + (shell?.classList.contains('no-dock') ? '' : ' on'), title: 'Query Manager and saved queries (⌘J)', onclick: () => toggleDock() }, icon('history'), 'Query Manager'));
}
async function toggleCache(force) {
  const on = force ?? !app.state.settings.cache;
  await app.setSettings({ cache: on });
  toast(on ? 'Cache on — views reuse rows already fetched (⌘R fetches fresh)' : 'Cache off — every view fetches from the database', 'info', 2200);
}
function toggleDock(mode) {
  const isOpen = !shell.classList.contains('no-dock');
  const open = mode ? true : !isOpen;
  shell.classList.toggle('no-dock', !open);
  api.layout.set({ dockOpen: open });
  history.show(open, mode);
  drawStatus();
}

// ---------------- commands ----------------
function command(cmd, arg) {
  closeMenus();
  const v = active?.view;
  if (v?.command?.(cmd, arg)) return;
  const at = here();
  const pick = v?.addr ? { ...at, tables: [v.addr.table] } : { connId: at.connId };
  const sql = () => { const c = app.conn(at.connId); return c && c.type !== 'mongo' ? c : app.state.connections.find((x) => x.type !== 'mongo'); };
  switch (cmd) {
    case 'new-connection': dialog('connection'); break;
    case 'new-editor': newEditor(); break;
    case 'palette': import('./views/palette.js').then((m) => m.openPalette({ tabs: () => tabs, activate })); break;
    case 'dump': dialog('dump', pick); break;
    case 'transfer': dialog('transfer', pick); break;
    case 'import': dialog('import', at); break;
    case 'export': toast('Open a table or run a query first, then export its rows.', 'info'); break;
    case 'mcp': dialog('mcp', arg); break;
    case 'settings': dialog('settings', arg); break;
    case 'agent': toggleAgent(); break;
    case 'ask-agent': openAgent(); break;
    case 'diagram': { const c = sql(); if (!c) { toast('Add a SQL connection first.', 'info'); break; } diagram(c.id === at.connId ? at : { connId: c.id }); break; }
    case 'compare': openTab('compare', { a: at }); break;
    case 'activity': { const ok = (c) => c && !['sqlite', 'db2'].includes(c.type); const c = ok(app.conn(at.connId)) ? app.conn(at.connId) : app.state.connections.find(ok); if (c) openTab('activity', { connId: c.id }); else toast('Server activity works for PostgreSQL, MySQL and MongoDB.', 'info'); break; }
    case 'close-tab': if (active) closeTab(active); break;
    case 'reopen-tab': reopenTab(); break;
    case 'toggle-sidebar': { const hid = shell.classList.toggle('no-sidebar'); api.layout.set({ sidebarHidden: hid }); break; }
    case 'toggle-history': toggleDock(); break;
    case 'saved': toggleDock('saved'); break;
    case 'cache': toggleCache(arg); break;
    case 'next-tab': case 'prev-tab': if (tabs.length) activate(tabs[(tabs.indexOf(active) + (cmd === 'next-tab' ? 1 : -1) + tabs.length) % tabs.length]); break;
    case 'run': case 'run-script': case 'explain': case 'explain-analyze': if (!active) newEditor(); break;
    default: break;
  }
}
/** The diagram of a schema; without one, of the first schema of the connection. */
async function diagram(at) {
  const c = app.conn(at.connId);
  try {
    await app.connect(c.id);
    const db = at.db ?? (c.type === 'postgres' ? c.database || 'postgres' : null);
    const schema = at.schema || (await api.meta.schemas(c.id, db))[0];
    const t = openTab('diagram', { connId: c.id, db, schema, table: at.table });
    if (at.table && t.view && t.view.focusTable !== at.table) { t.view.focusTable = at.table; t.view.drawBar(); t.view.build(); }
  } catch (e) { toast(e.message, 'error'); }
}

function wire() {
  api.on.menu((cmd, arg) => command(cmd, arg));
  app.on('cmd', (cmd, arg) => command(cmd, arg));
  app.on('open-table', async ({ state, ...addr }) => {
    const had = tabs.find((t) => t.key === TableView.keyFor(addr));
    const t = openTab('table', { addr, state });
    if (!had) return;
    await t.building;
    if (state) t.view.go(state); else if (addr.tab) t.view.show(addr.tab);
  });
  app.on('open-editor', (o) => newEditor(o));
  app.on('insert-text', (t) => { if (active?.kind === 'editor' && active.view) active.view.insert(t); else newEditor({ text: t }); });
  app.on('dump', (o) => dialog('dump', o));
  app.on('transfer', (o) => dialog('transfer', o));
  app.on('import', (o) => dialog('import', o));
  app.on('export', (o) => dialog('export', o));
  app.on('compare', (o) => openTab('compare', { a: o }));
  app.on('activity', (o) => openTab('activity', o));
  app.on('diagram', (o) => diagram(o));
  app.on('ask-agent', async ({ at, text, send }) => {
    if (at?.connId && at.connId !== active?.connId && !at.table) app.connect(at.connId).catch(() => {});
    const a = await openAgent();
    a.ask(text, send);
  });
  app.on('agent-busy', (on) => { app.agentBusy = on; drawTabs(); });
  app.on('meta-stale', (id) => { forgetCatalog(id); sidebar.revalidate(id); });
  app.on('refresh-meta', (id) => forgetCatalog(id));
  app.on('reveal-connection', (id) => { sidebar.toggle(id, true); sidebar.select(id); if (shell.classList.contains('no-sidebar')) command('toggle-sidebar'); });
  app.on('mcp', (o) => { if (o && o.connId) dialog('mcp', o); else drawStatus(); });
  app.on('edit-connection', (c) => dialog('connection', c));
  const redraw = debounce(() => { drawTabs(); drawStatus(); persist(); }, 30);
  app.on('tab-changed', redraw);
  app.on('conn-state', () => drawStatus());
  app.on('settings', () => { applyTheme(); drawStatus(); for (const t of tabs) t.view?.setFontSize?.(app.state.settings.fontSize); if (sidebar.system !== app.state.settings.showSystem) { sidebar.system = app.state.settings.showSystem; for (const c of app.state.connections) sidebar.forget(c.id); sidebar.render(); } });
  sidebar.system = app.state.settings.showSystem;
  // rows or structure changed: by an editor tab, an import, an AI
  const changed = ({ id, ddl, from }) => {
    for (const t of tabs) if (t.view && t.view !== from && t.view.changedOutside && t.connId === id) t.view.changedOutside();
    if (ddl) { forgetCatalog(id); sidebar.revalidate(id); }
  };
  app.on('data-changed', changed);
  api.on.dataChanged(changed);
  api.on.agentUi(async (q) => { try { api.agent.uiReply(q.id, { value: await agentAsks[q.type](q) }); } catch (e) { api.agent.uiReply(q.id, { error: e.message }); } });
  app.on('delete-connection', async (id) => {
    for (const t of [...tabs]) if (t.connId === id) await closeTab(t, { force: true });
    await api.conn.remove(id);
    app.state.connections = app.state.connections.filter((c) => c.id !== id);
    app.state.live.delete(id);
    sidebar.forget(id); forgetCatalog(id);
    app.emit('connections');
    drawStatus();
  });
  app.on('connection-saved', async (c, connect) => {
    const i = app.state.connections.findIndex((x) => x.id === c.id);
    if (i >= 0) app.state.connections[i] = c; else app.state.connections.push(c);
    app.state.live.delete(c.id);
    app.state.errors.delete(c.id);
    sidebar.forget(c.id); forgetCatalog(c.id);
    for (const t of tabs) if (t.connId === c.id && t.view?.conn && t.kind === 'table') { t.view.conn = c; t.view.edit.conn = c; }
    if (connect) sidebar.toggle(c.id, true);
    app.emit('connections');
    drawTabs(); drawStatus();
  });
  api.on.connState((e) => {
    if (e.state === 'connected') app.state.live.set(e.id, e.version);
    else { app.state.live.delete(e.id); if (e.error && !sidebar.busy.has(e.id)) { app.state.errors.set(e.id, e.error); toast(`${app.conn(e.id)?.name}: ${e.error}`, 'error', 6000); app.emit('conn-state', e.id); } } // it dropped by itself
    drawStatus();
  });
  api.on.mcpError((msg) => { toast(msg, 'error', 6000); api.mcp.state().then((m) => { app.state.mcp = m; app.emit('mcp', m); drawStatus(); }); });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());
  document.addEventListener('keydown', (e) => {
    // ⌘R / ⌘W etc. come from the menu; these are the ones without menu items
    if ((e.metaKey || e.ctrlKey) && /^[1-9]$/.test(e.key)) { const t = tabs[+e.key - 1]; if (t) { e.preventDefault(); activate(t); } }
  });
  // files dropped anywhere: data goes to Import, scripts to an editor, SQLite files to a new connection
  document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', async (e) => {
    const f = e.dataTransfer?.files[0];
    if (!f) return;
    e.preventDefault();
    const path = window.pelican.pathOf(f);
    if (/\.sql$/i.test(f.name)) newEditor({ text: await f.text(), title: f.name });
    else if (/\.(sqlite3?|db3?)$/i.test(f.name)) dialog('connection', { type: 'sqlite', file: path, name: f.name });
    else if (/\.(csv|tsv|txt|json|jsonl|ndjson|xlsx)(\.gz)?$/i.test(f.name)) dialog('import', { ...here(), file: path });
    else toast('Pelican imports CSV, TSV, Excel, JSON and JSON Lines, and opens .sql and SQLite files.', 'info', 4000);
  });
}

window.addEventListener('error', (e) => console.error(e.message));
boot();
// test hook for scripted screenshots
window.__pelican = { app, sidebar: () => sidebar, tabs: () => tabs, activate: (i) => activate(tabs[i]), command, openTab, newEditor, openAgent, agent: () => agent, expand: (keys) => keys.forEach((k) => sidebar.toggle(k, true)) };
