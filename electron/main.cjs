'use strict';
const { app, BrowserWindow, ipcMain, protocol, net, session, dialog, shell, Menu, nativeTheme, clipboard } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');
const { Store, ResultCache } = require('./store.cjs');
const { TYPES, makeDriver, detectLocal, parseUrl } = require('./drivers/index.cjs');
const { normalize: normalizeProxy, parseProxy } = require('./proxy.cjs');
const { buildSelect, buildCount, buildDistinct, buildDistinctWrapped, wrapQuery, buildEdits, editsText } = require('./drivers/sqlbuild.cjs');
const { statementKind, cacheable, firstWord } = require('./lib/sqltext.cjs');
// loaded when first used, so they don't slow the launch down
const load = (f) => { let m; return () => (m ||= f()); };
const M = {
  dump: load(() => require('./dump.cjs')), transfer: load(() => require('./transfer.cjs')), exporter: load(() => require('./export.cjs')), importer: load(() => require('./import.cjs')),
  compare: load(() => require('./compare.cjs')), route: load(() => require('./netroute.cjs')), mcp: load(() => require('./mcp.cjs')), agent: load(() => require('./agent.cjs')),
};

process.removeAllListeners('warning'); // node:sqlite's "experimental" notice
app.setName('Pelican');
// Test hooks: a throwaway data dir and a scripted run (screenshots, smoke tests). Ignored in normal use.
if (process.env.PELICAN_USER_DATA) app.setPath('userData', process.env.PELICAN_USER_DATA);
const DEV_URL = process.env.VITE_DEV_SERVER_URL;
const DIST = path.join(__dirname, '..', 'dist');

protocol.registerSchemesAsPrivileged([{ scheme: 'pelican', privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);

let store;
const cache = new ResultCache();
const meta = new Map(); // metadata cache: key → promise of the value
let win = null;

// ---------------- connections ----------------
const live = new Map(); // id → { cfg, driver, version, opening }
const cfgOf = (id) => {
  const c = store.connections.find((x) => x.id === id);
  if (!c) throw new Error('Connection not found');
  return c;
};
async function open(id) {
  let l = live.get(id);
  if (l?.driver && l.ready) return l;
  if (l?.opening) return l.opening;
  const cfg = cfgOf(id);
  l = { cfg, driver: null, route: null };
  live.set(id, l);
  l.opening = (async () => {
    try {
      l.route = await routeTo(cfg);
      l.driver = makeDriver(l.route.cfg);
      const info = await l.driver.connect().catch((e) => { throw l.route.error(e); });
      l.version = info.version;
      l.ready = true;
      l.route.onDown?.((e) => { if (live.get(id) === l) { closeConn(id); notify('conn:state', { id, state: 'error', error: e.message }); } }); // the SSH tunnel dropped
      notify('conn:state', { id, state: 'connected', version: l.version, via: l.route.via });
      return l;
    } catch (e) {
      live.delete(id);
      await l.driver?.close().catch(() => {});
      await l.route?.close();
      notify('conn:state', { id, state: 'error', error: e.message });
      throw e;
    } finally { l.opening = null; }
  })();
  return l.opening;
}
/** Direct, or through the connection's / the app's proxy (see netroute.cjs). */
function routeTo(cfg) {
  return M.route().routeConnection(cfg, store.config.settings.proxy, (u) => session.defaultSession.resolveProxy(u), TYPES[cfg.type]?.port);
}
async function closeConn(id) {
  const l = live.get(id);
  live.delete(id);
  forgetMeta(id);
  cache.invalidate(id);
  if (l) { await l.driver?.close().catch(() => {}); await l.route?.close(); }
  notify('conn:state', { id, state: 'closed' });
}
function notify(ch, payload) { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); }

/** Catalog answers are kept per connection. Views that ask for the same thing at the same time share one query. */
async function cachedMeta(id, parts, refresh, fn) {
  const key = [id, ...parts].join('\u0000');
  if (!refresh && meta.has(key)) return meta.get(key);
  const p = open(id).then((l) => fn(l.driver));
  meta.set(key, p);
  p.catch(() => { if (meta.get(key) === p) meta.delete(key); });
  return p;
}
function forgetMeta(id, part = '') { const pre = `${id}\u0000${part}`; for (const k of [...meta.keys()]) if (k.startsWith(pre)) meta.delete(k); }
/** Something was changed on this connection: cached reads are stale, and after DDL the catalog is too. */
function changed(id, sql, dialect) {
  cache.invalidate(id);
  const ddl = dialect === 'mongo' || ['create', 'drop', 'alter', 'rename', 'truncate', 'comment'].includes(firstWord(sql || '', dialect)) || /\binto\b/i.test(sql || '');
  forgetMeta(id, ddl ? '' : 'objects');
  return ddl;
}
const dialectOf = (id) => live.get(id)?.driver?.dialect;
const ttl = () => (store.config.settings.cacheTtlMin > 0 ? store.config.settings.cacheTtlMin * 60000 : 0);
const useCache = (refresh) => store.config.settings.cache && !refresh;

function logHistory(h) {
  const c = store.connections.find((x) => x.id === h.connId);
  const e = store.addHistory({ ...h, connName: c?.name || '', connType: c?.type || '' });
  notify('history:add', e);
}

// ---------------- AI: MCP server for other apps, and the agent panel ----------------
let mcp;
let agent;
/** Log what an AI did, and tell the window when it changed something. */
function aiLog(h) {
  logHistory({ ...h, type: h.agent ? 'agent' : 'mcp', result: h.ok ? 'ok' : h.error });
  if (h.write && h.ok) notify('data:changed', { id: h.connId, ddl: changed(h.connId, h.sql, dialectOf(h.connId)) });
}
function aiActivity(e) {
  const a = store.addActivity(e);
  notify('mcp:activity', a);
  if (!e.ok) logHistory({ connId: store.connections.find((c) => c.name === e.connection)?.id, sql: e.sql || e.tool, type: e.agent ? 'agent' : 'mcp', result: e.error, ms: e.ms });
}
async function startMcp() {
  if (mcp?.running) await mcp.stop();
  if (!store.config.mcp.enabled) return;
  mcp = new (M.mcp().McpServer)({
    config: () => ({ mcp: store.config.mcp, connections: store.connections }),
    open, log: aiLog, activity: aiActivity,
    confirm: async ({ connection, sql }) => {
      if (win?.isMinimized()) win.restore();
      win?.show();
      const r = await dialog.showMessageBox(win, {
        type: 'warning', buttons: ['Allow', 'Deny'], defaultId: 1, cancelId: 1,
        message: `An AI client wants to change data on “${connection}”`,
        detail: sql.length > 1500 ? sql.slice(0, 1500) + '…' : sql,
      });
      return r.response === 0;
    },
  });
  try { await mcp.start(); } catch (e) { store.config.mcp.enabled = false; store.saveConfig(); notify('mcp:error', e.code === 'EADDRINUSE' ? `Port ${store.config.mcp.port} is in use. Pick another port.` : e.message); }
}

// The PATH a Terminal has, so `claude` is found the same way (apps opened from Finder get a much shorter one).
const loginPath = load(() => new Promise((resolve) => {
  execFile(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "__P__%s__P__" "$PATH"'], { timeout: 6000 }, (_e, out) => resolve(/__P__(.*)__P__/.exec(out || '')?.[1] || process.env.PATH));
}));
const uiWait = new Map(); // questions the agent has for the window (what is open, open this tab…)
function askWindow(q) {
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const t = setTimeout(() => { uiWait.delete(id); reject(new Error('Pelican’s window did not answer.')); }, 15000);
    uiWait.set(id, (r) => { clearTimeout(t); uiWait.delete(id); if (r.error) reject(new Error(r.error)); else resolve(r.value); });
    notify('agent:ui', { id, ...q });
  });
}
async function getAgent() {
  if (agent) return agent;
  const PATH = await loginPath();
  agent ||= new (M.agent().Agent)({
    dir: path.join(app.getPath('userData'), 'agent'), home: os.homedir(), path: () => PATH, settings: () => store.config.settings.agent,
    connections: () => store.connections, policies: () => store.config.mcp.policies,
    setAccess: (id, level) => { store.config.mcp.policies[id] = { ...(store.config.mcp.policies[id] || {}), agent: level }; store.saveConfig(); notify('mcp:changed', mcpState()); },
    open, log: aiLog, activity: aiActivity, emit: (e) => notify('agent:event', e), ui: askWindow,
  });
  return agent;
}
function mcpState() {
  const m = store.config.mcp;
  return { ...m, running: !!mcp?.running && m.enabled, url: `http://127.0.0.1:${m.port}/mcp` };
}

// ---------------- data helpers ----------------
function filterDocMongo(driver, where, filters) {
  const and = [];
  const f = driver.parseFilter(where);
  if (Object.keys(f).length) and.push(f);
  and.push(...driver.filterDoc(filters));
  return and.length ? { $and: and } : {};
}

async function tableData(o) {
  const l = await open(o.connId);
  const d = l.driver;
  const key = cache.key(['table', o.connId, o.db, o.schema, o.table, o.where || '', o.filters || [], o.order || [], o.limit, o.offset || 0]);
  if (useCache(o.refresh)) {
    const hit = cache.get(key, ttl());
    if (hit) return { ...hit.value, cached: { at: hit.at } };
  }
  const t0 = performance.now();
  let result; let sql;
  try {
    if (d.dialect === 'mongo') {
      const filter = filterDocMongo(d, o.where, o.filters);
      const sort = Object.fromEntries((o.order || []).map((s) => [s.col, s.dir === 'desc' ? -1 : 1]));
      sql = `db.getCollection(${JSON.stringify(o.table)}).find(${JSON.stringify(filter)})${Object.keys(sort).length ? `.sort(${JSON.stringify(sort)})` : ''}.skip(${o.offset || 0}).limit(${o.limit})`;
      result = await d.find(o.schema, o.table, { filter, sort, limit: o.limit, offset: o.offset || 0 });
    } else {
      const q = buildSelect({ dialect: d.dialect, schema: o.schema, table: o.table, where: o.where, filters: o.filters, order: o.order, limit: o.limit + 1, offset: o.offset });
      sql = q.sql;
      result = await d.query(o.db, q.sql, q.params, { maxRows: o.limit });
    }
  } catch (e) {
    logHistory({ connId: o.connId, sql: sql || o.table, type: 'table', result: e.message, ms: Math.round(performance.now() - t0) });
    throw e;
  }
  const ms = Math.round(performance.now() - t0);
  logHistory({ connId: o.connId, sql, type: 'table', result: 'ok', rows: result.rows.length, ms });
  const value = { result, ms, sql };
  if (store.config.settings.cache) cache.set(key, o.connId, value);
  return { ...value, cached: null };
}

async function runQuery(o) {
  const l = await open(o.connId);
  const d = l.driver;
  const s = store.config.settings;
  const maxRows = o.maxRows || s.editorMaxRows || 1000;
  let sql = o.sql;
  let params = [];
  if (o.wrap && d.dialect !== 'mongo' && (o.wrap.where || o.wrap.filters?.length || o.wrap.order?.length)) {
    const w = wrapQuery({ dialect: d.dialect, sql: o.sql, where: o.wrap.where, filters: o.wrap.filters, order: o.wrap.order, limit: maxRows + 1 });
    sql = w.sql; params = w.params;
  }
  const kind = d.dialect === 'mongo' ? (d.inspect(o.sql, o.schema || d.defaultDb()).writes ? 'write' : 'read') : statementKind(sql, d.dialect);
  if (kind === 'write' && l.cfg.readOnly && !/^(set|begin|start|commit|rollback|end|savepoint|release|reset|use|pragma)$/.test(firstWord(sql, d.dialect))) throw new Error('This connection is opened read-only (Edit connection to change it).');
  const keep = kind === 'read' && cacheable(sql, d.dialect);
  const key = cache.key(['query', o.connId, o.db, o.schema, sql, params, maxRows]);
  if (keep && useCache(o.refresh)) {
    const hit = cache.get(key, ttl());
    if (hit) return { ...hit.value, cached: { at: hit.at } };
  }
  const t0 = performance.now();
  let result;
  try {
    result = await d.query(o.db, sql, params, { maxRows, session: o.session, runId: o.runId, schema: o.schema });
  } catch (e) {
    logHistory({ connId: o.connId, sql: o.sql, type: 'user', result: e.message, ms: Math.round(performance.now() - t0), db: o.db, schema: o.schema });
    throw e;
  }
  const ms = Math.round(performance.now() - t0);
  logHistory({ connId: o.connId, sql: o.sql, type: 'user', result: 'ok', rows: result.affected ?? result.rows.length, ms, db: o.db, schema: o.schema });
  const value = { result, ms, sql };
  if (keep && s.cache) cache.set(key, o.connId, value);
  return { ...value, cached: null, kind, ddl: kind === 'write' ? changed(o.connId, o.sql, d.dialect) : undefined };
}

/** What to export: the open connection plus, for MongoDB, the filter and sort as documents. */
async function exportJob(o) {
  const l = await open(o.connId);
  const d = l.driver;
  if (d.dialect !== 'mongo' || o.sql) return { l, o };
  return { l, o: { ...o, filterDoc: filterDocMongo(d, o.where, o.filters), sortDoc: Object.fromEntries((o.order || []).map((s) => [s.col, s.dir === 'desc' ? -1 : 1])) } };
}
/** One long job of a kind at a time, with progress events and a way to stop it. */
const jobs = new Map();
async function job(name, busy, fn) {
  if (jobs.has(name)) throw new Error(busy);
  const ac = new AbortController();
  jobs.set(name, ac);
  try { return await fn(ac.signal, (e) => notify(`${name}:progress`, e)); } finally { jobs.delete(name); }
}

// ---------------- IPC ----------------
function handle(ch, fn) {
  ipcMain.handle(ch, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; } catch (e) { return { ok: false, error: e.message || String(e) }; }
  });
}
function registerIpc() {
  handle('app:state', () => ({
    connections: store.connections, settings: store.config.settings, mcp: mcpState(), types: Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [k, { label: v.label, port: v.port, user: v.user, database: v.database }])),
    live: [...live].filter(([, l]) => l.ready).map(([id, l]) => ({ id, version: l.version })), version: app.getVersion(), layout: store.config.layout || {},
    scripts: store.loadScripts(), tabs: store.config.settings.restoreTabs === false ? null : store.loadTabs(), home: app.getPath('home'), downloads: store.config.lastDumpDir || app.getPath('downloads'),
  }));
  handle('settings:set', (patch) => {
    if ('proxy' in patch) {
      const proxy = normalizeProxy(patch.proxy);
      if (proxy.mode === 'custom') parseProxy(proxy.url); // readable error for a bad address
      patch = { ...patch, proxy };
    }
    Object.assign(store.config.settings, patch);
    if ('cache' in patch && !patch.cache) cache.invalidate();
    if (patch.theme) nativeTheme.themeSource = patch.theme;
    store.saveConfig();
    return store.config.settings;
  });
  handle('agent:settings', (patch) => { Object.assign(store.config.settings.agent, patch); store.saveConfig(); return store.config.settings; });
  handle('layout:set', (patch) => { store.config.layout = { ...(store.config.layout || {}), ...patch }; store.saveConfig(); });

  handle('conn:save', async (c) => {
    if (c.proxyMode === 'custom') parseProxy(c.proxyUrl);
    if (!['none', 'custom'].includes(c.proxyMode)) { delete c.proxyMode; delete c.proxyUrl; }
    if (!c.sshOn) for (const k of ['sshOn', 'sshHost', 'sshPort', 'sshUser', 'sshKey']) delete c[k];
    else if (!c.sshHost) throw new Error('Enter the SSH host, or turn the SSH tunnel off.');
    const saved = store.upsertConnection(c);
    if (live.has(saved.id)) await closeConn(saved.id);
    return saved;
  });
  handle('conn:remove', async (id) => { await closeConn(id); store.removeConnection(id); });
  handle('conn:test', async (cfg) => {
    const t0 = performance.now();
    const route = await routeTo(cfg);
    const d = makeDriver(route.cfg);
    try {
      const info = await d.connect().catch((e) => { throw route.error(e); });
      return { version: info.version, ms: Math.round(performance.now() - t0), via: route.via };
    } finally { await d.close().catch(() => {}); await route.close(); }
  });
  handle('conn:connect', async (id) => { const l = await open(id); return { version: l.version }; });
  handle('conn:disconnect', (id) => closeConn(id));
  handle('conn:detect', () => detectLocal());
  handle('conn:parseUrl', (t) => parseUrl(t));
  handle('conn:pickFile', async ({ create } = {}) => {
    const r = create
      ? await dialog.showSaveDialog(win, { title: 'New SQLite database', defaultPath: 'database.sqlite', filters: [{ name: 'SQLite', extensions: ['sqlite', 'db', 'sqlite3'] }] })
      : await dialog.showOpenDialog(win, { title: 'Open SQLite database', properties: ['openFile'], filters: [{ name: 'SQLite', extensions: ['sqlite', 'db', 'sqlite3', 'db3'] }, { name: 'All files', extensions: ['*'] }] });
    return r.canceled ? null : r.filePath || r.filePaths[0];
  });

  handle('meta:databases', (id, refresh) => cachedMeta(id, ['dbs'], refresh, (d) => d.databases()));
  handle('meta:schemas', (id, db, refresh) => cachedMeta(id, ['schemas', db, store.config.settings.showSystem], refresh, (d) => d.schemas(db, { system: store.config.settings.showSystem })));
  handle('meta:objects', (id, db, schema, refresh) => cachedMeta(id, ['objects', db, schema], refresh, (d) => d.objects(db, schema)));
  handle('meta:columns', (id, db, schema, table, refresh) => cachedMeta(id, ['columns', db, schema, table], refresh, (d) => d.columns(db, schema, table)));
  handle('meta:table', (id, db, schema, table, refresh) => cachedMeta(id, ['table', db, schema, table], refresh, async (d) => {
    const [columns, indexes, fks, ddl, relations] = await Promise.all([d.columns(db, schema, table), d.indexes(db, schema, table).catch(() => []), d.foreignKeys(db, schema, table).catch(() => []), d.ddl(db, schema, table).catch((e) => `-- ${e.message}`), d.relations ? d.relations(db, schema, table).catch(() => []) : []]);
    return { columns, indexes, fks, ddl, incoming: relations.filter((k) => k.ref_schema === schema && k.ref_table === table) };
  }));
  handle('meta:partitions', (id, db, schema, table, refresh) => cachedMeta(id, ['partitions', db, schema, table], refresh, (d) => (d.partitions ? d.partitions(db, schema, table) : null)));
  handle('meta:allColumns', (id, db, schema, refresh) => cachedMeta(id, ['allcols', db, schema], refresh, (d) => (d.allColumns ? d.allColumns(db, schema) : {})));
  handle('meta:relations', (id, db, schema, table, refresh) => cachedMeta(id, ['rels', db, schema, table], refresh, (d) => (d.relations ? d.relations(db, schema, table) : [])));
  handle('meta:sizes', (id, db, schema) => cachedMeta(id, ['sizes', db, schema], false, (d) => (d.sizes ? d.sizes(db, schema) : {})));
  handle('meta:info', (id) => { const l = live.get(id); return l?.driver ? { version: l.version, dialect: l.driver.dialect, via: l.route?.via || null } : null; });

  handle('data:table', (o) => tableData(o));
  handle('data:count', async (o) => {
    const d = (await open(o.connId)).driver;
    if (d.dialect === 'mongo') return d.count(o.schema, o.table, filterDocMongo(d, o.where, o.filters));
    const q = buildCount({ dialect: d.dialect, ...o });
    const r = await d.query(o.db, q.sql, q.params, { maxRows: 1 });
    return +r.rows[0][0];
  });
  handle('data:distinct', async (o) => {
    const d = (await open(o.connId)).driver;
    if (d.dialect === 'mongo') return d.distinctCounts(o.schema, o.table, o.col, filterDocMongo(d, o.where, (o.filters || []).filter((f) => f.col !== o.col)));
    const q = o.sql ? buildDistinctWrapped({ dialect: d.dialect, ...o }) : buildDistinct({ dialect: d.dialect, ...o });
    const r = await d.query(o.db, q.sql, q.params, { maxRows: 300, schema: o.sql ? o.schema : undefined });
    return r.rows.map(([v, n]) => ({ v, n: +n }));
  });
  // errors come back as a value, because the position and hint would be lost on the way
  handle('data:query', (o) => runQuery(o).catch((e) => ({ error: { message: e.message, position: +e.position || null, detail: e.detail || null, hint: e.hint || null } })));
  // Can the rows of this query result be edited? Yes when they come from one table and its key columns are all there.
  handle('data:source', async (o) => {
    const d = (await open(o.connId)).driver;
    if (!d.describeSource) return null;
    const src = await d.describeSource(o.db, o.columns, { schema: o.schema, sql: o.sql });
    const from = [...new Set(src.filter(Boolean).map((s) => `${s.schema}\u0000${s.table}`))];
    if (from.length !== 1) return { why: from.length ? 'These rows come from more than one table.' : 'These rows do not come straight from a table.' };
    const { schema, table, kind } = src.find(Boolean);
    if (kind === 'view') return { why: 'These rows come from a view.' };
    if (/\b(group\s+by|distinct|union|intersect|except)\b/i.test(o.sql)) return { why: 'Rows of a query with GROUP BY, DISTINCT or UNION cannot be edited.' };
    const names = src.map((s) => s?.column || null);
    if (names.some((n, i) => n && names.indexOf(n) !== i)) return { why: 'The same column appears more than once.' };
    return { schema, table, columns: names };
  });
  handle('data:explain', async (o) => {
    const d = (await open(o.connId)).driver;
    const t0 = performance.now();
    const r = await d.explain(o.db, o.sql, { analyze: !!o.analyze, schema: o.schema });
    logHistory({ connId: o.connId, sql: (o.analyze ? 'EXPLAIN ANALYZE ' : 'EXPLAIN ') + o.sql, type: 'user', result: 'ok', ms: Math.round(performance.now() - t0) });
    return r;
  });
  handle('data:previewEdits', async (o) => {
    const d = (await open(o.connId)).driver;
    return d.dialect === 'mongo' ? d.editsText(o.table, o.changes) : editsText({ dialect: d.dialect, schema: o.schema, table: o.table, changes: o.changes });
  });
  handle('data:applyEdits', async (o) => {
    const l = await open(o.connId);
    const d = l.driver;
    if (l.cfg.readOnly) throw new Error('This connection is read-only.');
    const t0 = performance.now();
    const text = d.dialect === 'mongo' ? d.editsText(o.table, o.changes) : editsText({ dialect: d.dialect, schema: o.schema, table: o.table, changes: o.changes });
    try {
      if (d.dialect === 'mongo') await d.applyEdits(o.schema, o.table, o.changes);
      else await d.tx(o.db, buildEdits({ dialect: d.dialect, schema: o.schema, table: o.table, changes: o.changes }));
    } catch (e) {
      logHistory({ connId: o.connId, sql: text, type: 'user', result: e.message, ms: Math.round(performance.now() - t0), db: o.db, schema: o.schema });
      throw e;
    } finally { cache.invalidate(o.connId); }
    logHistory({ connId: o.connId, sql: text, type: 'user', result: 'ok', rows: o.changes.length, ms: Math.round(performance.now() - t0), db: o.db, schema: o.schema });
    forgetMeta(o.connId, 'objects'); // row counts
    return { saved: o.changes.length };
  });
  handle('data:cancel', async (connId, runId) => { const l = live.get(connId); if (l?.driver) await l.driver.cancel?.(runId); });
  handle('data:endSession', (connId, session) => { live.get(connId)?.driver.endSession?.(session); });
  handle('cache:clear', (connId) => { cache.invalidate(connId); return cache.stats(); });
  handle('cache:stats', () => cache.stats());

  handle('history:list', () => store.history);
  handle('history:clear', () => store.clearHistory());

  handle('saved:list', () => store.saved);
  handle('saved:save', (q) => store.saveQuery(q));
  handle('saved:delete', (id) => store.deleteQuery(id));

  handle('tabs:save', (t) => store.saveTabs(t));
  handle('scripts:text', (id) => store.scriptText(id));
  handle('scripts:save', (s) => store.saveScript(s));
  handle('scripts:tabs', (list) => store.saveScriptTabs(list));
  handle('scripts:delete', (id) => store.deleteScript(id));

  handle('dump:tools', () => M.dump().toolsStatus());
  handle('dump:pickOut', async (name) => {
    const r = await dialog.showSaveDialog(win, { title: 'Save dump', defaultPath: path.join(store.config.lastDumpDir || app.getPath('downloads'), name) });
    if (r.canceled) return null;
    store.config.lastDumpDir = path.dirname(r.filePath);
    store.saveConfig();
    return r.filePath;
  });
  handle('dump:run', (o) => job('dump', 'A dump is already running.', async (signal, progress) => {
    const l = await open(o.connId);
    return M.dump().runDump({ cfg: l.route?.cfg || l.cfg, driver: l.driver }, o, progress, signal);
  }));
  handle('dump:cancel', () => jobs.get('dump')?.abort());

  handle('transfer:run', (o) => job('transfer', 'A transfer is already running.', async (signal, progress) => {
    const [s, t] = [await open(o.from), await open(o.to)];
    if (t.cfg.readOnly) throw new Error(`“${t.cfg.name}” is opened read-only.`);
    try {
      return await M.transfer().runTransfer({ src: { id: o.from, ...s }, dst: { id: o.to, ...t }, o, progress, signal });
    } finally { cache.invalidate(o.to); forgetMeta(o.to); }
  }));
  handle('transfer:cancel', () => jobs.get('transfer')?.abort());

  handle('export:pick', async (name) => {
    const ext = path.extname(name).slice(1);
    const r = await dialog.showSaveDialog(win, { title: 'Export to', defaultPath: path.join(store.config.lastDumpDir || app.getPath('downloads'), name), filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }] : [] });
    if (r.canceled) return null;
    store.config.lastDumpDir = path.dirname(r.filePath);
    store.saveConfig();
    return r.filePath;
  });
  handle('export:run', (o) => job('export', 'An export is already running.', async (signal, progress) => {
    const j = await exportJob(o);
    return M.exporter().runExport({ driver: j.l.driver }, j.o, progress, signal);
  }));
  handle('export:cancel', () => jobs.get('export')?.abort());

  handle('import:pick', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import a file', properties: ['openFile'], filters: [{ name: 'Data files', extensions: ['csv', 'tsv', 'txt', 'json', 'jsonl', 'ndjson', 'xlsx', 'gz'] }, { name: 'All files', extensions: ['*'] }] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('import:preview', (file, opts) => M.importer().preview(file, opts));
  handle('import:run', (o) => job('import', 'An import is already running.', async (signal, progress) => {
    const l = await open(o.connId);
    if (l.cfg.readOnly) throw new Error('This connection is opened read-only (Edit connection to change it).');
    const r = await M.importer().runImport({ driver: l.driver }, o, progress, signal);
    cache.invalidate(o.connId); forgetMeta(o.connId);
    logHistory({ connId: o.connId, sql: `-- import ${path.basename(o.file)} → ${o.target.schema ? o.target.schema + '.' : ''}${o.target.table}`, type: 'user', result: 'ok', rows: r.rows, ms: r.ms, db: o.target.db, schema: o.target.schema });
    return r;
  }));
  handle('import:cancel', () => jobs.get('import')?.abort());
  handle('import:type', (type, connType) => M.importer().targetType(type, { postgres: 'pg' }[connType] || connType));

  handle('server:activity', async (id, db) => {
    const d = (await open(id)).driver;
    if (!d.activity) throw new Error(d.dialect === 'sqlite' ? 'SQLite is a file: there is no server with sessions.' : 'Not available for this database.');
    return d.activity(db);
  });
  handle('server:kill', async (id, session, o) => {
    const l = await open(id);
    await l.driver.kill(session, o);
    logHistory({ connId: id, sql: `-- ${o?.end ? 'end session' : 'cancel query of session'} ${session}`, type: 'user', result: 'ok' });
  });

  handle('compare:run', (o) => job('compare', 'A comparison is already running.', async (signal, progress) => {
    const [a, b] = await Promise.all([open(o.a.connId), open(o.b.connId)]);
    return M.compare().compareSchemas({ driver: a.driver, db: o.a.db, schema: o.a.schema }, { driver: b.driver, db: o.b.db, schema: o.b.schema }, progress);
  }));
  handle('compare:script', (result, names) => M.compare().script(result, names));

  // ---------- agent ----------
  handle('agent:status', async () => ({ cli: (await getAgent()).bin(), settings: store.config.settings.agent }));
  handle('agent:list', async () => (await getAgent()).list());
  handle('agent:load', async (id) => (await getAgent()).load(id));
  handle('agent:remove', async (id) => (await getAgent()).remove(id));
  handle('agent:warm', async (id) => (await getAgent()).warm(id));
  handle('agent:send', async (id, text, context) => (await getAgent()).send(id, text, context));
  handle('agent:stop', async (id) => (await getAgent()).stop(id));
  handle('agent:answer', async (askId, decision) => (await getAgent()).answer(askId, decision));
  handle('agent:uiReply', (id, r) => { uiWait.get(id)?.(r); });

  handle('mcp:state', () => mcpState());
  handle('mcp:set', async (patch) => {
    const m = store.config.mcp;
    const restart = ('enabled' in patch && patch.enabled !== m.enabled) || ('port' in patch && +patch.port !== m.port);
    if (patch.policy) { m.policies[patch.policy.id] = { ...(m.policies[patch.policy.id] || {}), ...patch.policy.value }; delete patch.policy; }
    if (patch.regenerateToken) { m.token = require('crypto').randomBytes(18).toString('base64url'); delete patch.regenerateToken; }
    Object.assign(m, patch);
    if ('port' in patch) m.port = Math.max(1024, Math.min(65535, +patch.port || 7429));
    store.saveConfig();
    if (restart) await startMcp();
    return mcpState();
  });
  handle('mcp:activity', () => store.activityLog.list().slice(-200));

  handle('file:save', async ({ name, content, filters }) => {
    const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), name), filters });
    if (r.canceled) return null;
    fs.writeFileSync(r.filePath, content);
    return r.filePath;
  });
  handle('shell:reveal', (p) => shell.showItemInFolder(p));
  handle('shell:open', (url) => { if (/^https?:/.test(url)) shell.openExternal(url); });
  handle('clipboard:write', (t) => clipboard.writeText(String(t)));
  handle('clipboard:png', (dataUrl) => clipboard.writeImage(require('electron').nativeImage.createFromDataURL(dataUrl)));
  handle('file:binary', async ({ name, data }) => {
    const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), name) });
    if (r.canceled) return null;
    fs.writeFileSync(r.filePath, Buffer.from(data));
    return r.filePath;
  });
}

// ---------------- window ----------------
function createWindow() {
  const b = store.config.bounds || {};
  win = new BrowserWindow({
    width: b.width || 1440, height: b.height || 900, x: b.x, y: b.y, minWidth: 980, minHeight: 600,
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 16 },
    ...(process.env.PELICAN_SCRIPT ? { backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f4f4f6' } : { vibrancy: 'sidebar', visualEffectState: 'followWindow', backgroundColor: '#00000000' }),
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.once('ready-to-show', () => win.show());
  const remember = () => { if (!win.isMinimized() && !win.isFullScreen()) { store.config.bounds = win.getBounds(); store.saveConfig(); } };
  win.on('resized', remember);
  win.on('moved', remember);
  win.on('closed', () => { win = null; });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    const ok = DEV_URL ? url.startsWith(DEV_URL) : url.startsWith('pelican://app/');
    if (!ok) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });
  if (DEV_URL) win.loadURL(DEV_URL);
  else win.loadURL('pelican://app/index.html');
  if (process.env.PELICAN_SCRIPT) win.webContents.once('did-finish-load', () => runScript(process.env.PELICAN_SCRIPT));
}

async function runScript(file) {
  const steps = JSON.parse(fs.readFileSync(file, 'utf8'));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  win.webContents.on('console-message', (e) => { console.log('[renderer]', e.level, e.message, e.sourceId ? e.sourceId.split('/').pop() + ':' + e.lineNumber : ''); });
  await wait(1200);
  for (const st of steps) {
    try {
      if (st.size) win.setContentSize(st.size[0], st.size[1]);
      if (st.theme) nativeTheme.themeSource = st.theme;
      if (st.main) { const r = await eval(`(async () => { ${st.main} })()`); if (r !== undefined) console.log('[main]', JSON.stringify(r)); }
      if (st.eval) { const r = await win.webContents.executeJavaScript(st.eval, true); if (r !== undefined) console.log('[eval]', JSON.stringify(r)); }
      if (st.key) { win.webContents.sendInputEvent({ type: 'keyDown', keyCode: st.key, modifiers: st.mods || [] }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: st.key, modifiers: st.mods || [] }); }
      if (st.type) for (const ch of st.type) win.webContents.sendInputEvent({ type: 'char', keyCode: ch });
      await wait(st.wait ?? 400);
      if (st.shot) fs.writeFileSync(st.shot, (await win.webContents.capturePage()).toPNG());
    } catch (e) { console.log('[step error]', e.message); }
  }
  app.exit(0);
}

function send(cmd, arg) { win?.webContents.send('menu', cmd, arg); }
function buildMenu() {
  const t = [
    { label: 'Pelican', submenu: [
      { role: 'about' }, { type: 'separator' },
      { label: 'Settings…', accelerator: 'Cmd+,', click: () => send('settings') },
      { label: 'AI Access…', accelerator: 'Cmd+Shift+M', click: () => send('mcp') },
      { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] },
    { label: 'File', submenu: [
      { label: 'New Connection…', accelerator: 'Cmd+N', click: () => send('new-connection') },
      { label: 'New SQL Editor', accelerator: 'Cmd+T', click: () => send('new-editor') },
      { label: 'Open Quickly…', accelerator: 'Cmd+P', click: () => send('palette') },
      { type: 'separator' },
      { label: 'Import File…', accelerator: 'Cmd+Shift+I', click: () => send('import') },
      { label: 'Export Rows…', accelerator: 'Cmd+Shift+X', click: () => send('export') },
      { label: 'Dump…', accelerator: 'Cmd+Shift+D', click: () => send('dump') },
      { label: 'Transfer to Another Database…', accelerator: 'Cmd+Shift+T', click: () => send('transfer') },
      { type: 'separator' },
      { label: 'Save', accelerator: 'Cmd+S', click: () => send('save') },
      { label: 'Close Tab', accelerator: 'Cmd+W', click: () => send('close-tab') }] },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }, { type: 'separator' }, { label: 'Find…', accelerator: 'Cmd+F', click: () => send('find') }, { label: 'Filter Rows (WHERE)', accelerator: 'Cmd+Shift+F', click: () => send('filter') }] },
    { label: 'Query', submenu: [
      { label: 'Run Statement', accelerator: 'Cmd+Enter', click: () => send('run') },
      { label: 'Run Script', accelerator: 'Cmd+Shift+Enter', click: () => send('run-script') },
      { label: 'Explain Plan', accelerator: 'Cmd+E', click: () => send('explain') },
      { label: 'Explain Analyze', accelerator: 'Cmd+Shift+E', click: () => send('explain-analyze') },
      { label: 'Cancel', accelerator: 'Cmd+.', click: () => send('cancel') },
      { type: 'separator' },
      { label: 'Format SQL', accelerator: 'Shift+Alt+F', click: () => send('format') },
      { label: 'Ask the Agent About This', accelerator: 'Cmd+I', click: () => send('ask-agent') },
      { type: 'separator' },
      { label: 'Refresh (skip cache)', accelerator: 'Cmd+R', click: () => send('refresh') },
      { label: 'Use Cached Results', type: 'checkbox', checked: !!store.config.settings.cache, click: (m) => send('cache', m.checked) }] },
    { label: 'Tools', submenu: [
      { label: 'ER Diagram', click: () => send('diagram') },
      { label: 'Compare Schemas…', click: () => send('compare') },
      { label: 'Server Activity', click: () => send('activity') }] },
    { label: 'View', submenu: [
      { label: 'Agent', accelerator: 'Cmd+Shift+A', click: () => send('agent') },
      { label: 'Toggle Sidebar', accelerator: 'Cmd+B', click: () => send('toggle-sidebar') },
      { label: 'Query Manager', accelerator: 'Cmd+J', click: () => send('toggle-history') },
      { type: 'separator' },
      { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: () => send('next-tab') },
      { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: () => send('prev-tab') },
      { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
      { label: 'Developer Tools', accelerator: 'Alt+Cmd+I', click: () => win?.webContents.toggleDevTools() }] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Pelican on GitHub', click: () => shell.openExternal('https://github.com/pucksaeroi-beep/pelican') }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(t));
}

app.whenReady().then(async () => {
  store = new Store(app.getPath('userData'));
  if (store.config.settings.theme && store.config.settings.theme !== 'system') nativeTheme.themeSource = store.config.settings.theme;
  protocol.handle('pelican', (req) => {
    const u = new URL(req.url);
    const p = path.normalize(path.join(DIST, decodeURIComponent(u.pathname)));
    if (!p.startsWith(DIST)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(p).toString());
  });
  registerIpc();
  buildMenu();
  createWindow();
  await startMcp();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { store?.flush(); mcp?.stop(); agent?.closeAll(); for (const l of live.values()) { l.driver?.close().catch(() => {}); l.route?.close(); } });
