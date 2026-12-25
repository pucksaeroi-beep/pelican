'use strict';
// Everything Pelican keeps on disk lives in the app's userData folder:
//   config.json       settings, window, MCP settings and per-connection AI access
//   connections.json  connections (passwords in plain text, as asked: this is a local tool)
//   history.jsonl     the Query Manager log
//   activity.jsonl    what AI clients and the agent did
//   saved.json        saved queries
//   tabs.json         open table tabs and the order of all tabs
//   scripts/          SQL editor tabs
//   agent/            agent chats
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { DEFAULT_NO_PROXY } = require('./proxy.cjs');

// proxy: the app-wide route for database connections; each connection can override it (proxyMode / proxyUrl).
const DEFAULT_SETTINGS = {
  cache: true, cacheTtlMin: 30, editorMaxRows: 1000, pageSize: 200, showSystem: false, theme: 'system', fontSize: 13, confirmDangerous: true, restoreTabs: true,
  proxy: { mode: 'none', url: '', noProxy: DEFAULT_NO_PROXY, user: '', pass: '' },
  agent: { model: '', instructions: '', apiKey: '', cli: '', context: true },
};

/** An append-only JSON-lines log. It is read from disk the first time someone looks at it, not at launch. */
class Log {
  constructor(file, keep) { this.file = file; this.keep = keep; this.items = null; this.fresh = []; this.tail = Promise.resolve(); }
  add(e) {
    const list = this.items || this.fresh;
    list.push(e);
    if (list.length > this.keep) list.splice(0, list.length - this.keep);
    this.tail = this.tail.then(() => fs.promises.appendFile(this.file, JSON.stringify(e) + '\n')).catch(() => {});
    return e;
  }
  list() {
    if (this.items) return this.items;
    let lines = [];
    try { lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean); } catch { /* first run */ }
    const items = lines.slice(-this.keep).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    // entries added since launch may still be on their way to the file
    const known = new Set(items.slice(-this.fresh.length - 50).map((e) => e.id));
    for (const e of this.fresh) if (!known.has(e.id)) items.push(e);
    this.items = items.slice(-this.keep);
    this.fresh = [];
    if (lines.length > this.keep * 1.6) {
      const text = this.items.map((h) => JSON.stringify(h)).join('\n') + '\n';
      this.tail = this.tail.then(() => fs.promises.writeFile(this.file, text)).catch(() => {});
    }
    return this.items;
  }
  clear() { this.items = []; this.fresh = []; this.tail = this.tail.then(() => fs.promises.writeFile(this.file, '')).catch(() => {}); }
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    this.config = this.read('config.json', {});
    const s = this.config.settings || {};
    this.config.settings = { ...DEFAULT_SETTINGS, ...s, agent: { ...DEFAULT_SETTINGS.agent, ...(s.agent || {}) } };
    this.config.mcp = { enabled: false, port: 7429, requireToken: true, policies: {}, ...(this.config.mcp || {}) };
    if (!this.config.mcp.token) this.config.mcp.token = crypto.randomBytes(18).toString('base64url');
    this.connections = this.read('connections.json', []);
    this.historyLog = new Log(path.join(dir, 'history.jsonl'), 5000);
    this.activityLog = new Log(path.join(dir, 'activity.jsonl'), 1000);
  }
  read(name, fallback) {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8')); } catch { return fallback; }
  }
  write(name, value) {
    const f = path.join(this.dir, name);
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, f);
  }
  /** Settings change in bursts (dragging the window, a splitter): write once they settle. flush() writes now. */
  saveConfig() {
    if (this.saveT) return;
    this.saveT = setTimeout(() => this.flush(), 400);
  }
  flush() {
    if (!this.saveT) return;
    clearTimeout(this.saveT);
    this.saveT = null;
    this.write('config.json', this.config);
  }
  saveConnections() { this.write('connections.json', this.connections); }

  upsertConnection(c) {
    const i = this.connections.findIndex((x) => x.id === c.id);
    if (!c.id) c.id = 'c' + crypto.randomBytes(5).toString('hex');
    if (i >= 0) this.connections[i] = c; else this.connections.push(c);
    this.saveConnections();
    return c;
  }
  removeConnection(id) {
    this.connections = this.connections.filter((c) => c.id !== id);
    delete this.config.mcp.policies[id];
    this.saveConnections();
    this.saveConfig();
  }

  // ---------- logs ----------
  get history() { return this.historyLog.list(); }
  addHistory(h) {
    const e = { id: newId(), time: new Date().toISOString(), ...h };
    if (e.sql && e.sql.length > 20000) e.sql = e.sql.slice(0, 20000) + '…';
    return this.historyLog.add(e);
  }
  clearHistory() { this.historyLog.clear(); }
  addActivity(a) {
    const e = { id: newId(), ...a };
    if (e.sql && e.sql.length > 4000) e.sql = e.sql.slice(0, 4000) + '…';
    return this.activityLog.add(e);
  }

  // ---------- saved queries ----------
  get saved() { return (this._saved ||= this.read('saved.json', [])); }
  saveQuery(q) {
    const list = this.saved;
    const e = { id: q.id || 'q' + newId(), name: String(q.name || '').trim() || 'Untitled', sql: String(q.sql || ''), connId: q.connId || null, db: q.db ?? null, schema: q.schema ?? null, updated: new Date().toISOString() };
    const i = list.findIndex((x) => x.id === e.id);
    if (i >= 0) list[i] = e; else list.push(e);
    this.write('saved.json', list);
    return e;
  }
  deleteQuery(id) { this._saved = this.saved.filter((x) => x.id !== id); this.write('saved.json', this._saved); }

  // ---------- tabs: SQL editors and table tabs survive restarts ----------
  scriptFile(id) { return path.join(this.dir, 'scripts', String(id).replace(/[^\w-]/g, '') + '.sql'); }
  loadScripts() { return this.read('scripts/tabs.json', []); }
  scriptText(id) { try { return fs.readFileSync(this.scriptFile(id), 'utf8'); } catch { return ''; } }
  saveScript(s) { fs.writeFileSync(this.scriptFile(s.id), s.text || ''); }
  saveScriptTabs(list) { this.write('scripts/tabs.json', list.map(({ text, ...m }) => m)); }
  deleteScript(id) { try { fs.unlinkSync(this.scriptFile(id)); } catch { /* gone */ } }
  loadTabs() { return this.read('tabs.json', null); }
  saveTabs(t) { this.write('tabs.json', t); }
}

/** About how much memory a result takes, from a sample of its rows. */
function resultBytes(value) {
  const r = value.result || value;
  const rows = r.rows || [];
  if (!rows.length) return 200;
  const step = Math.max(1, Math.floor(rows.length / 40));
  let n = 0; let bytes = 0;
  for (let i = 0; i < rows.length; i += step) {
    n++;
    for (const v of rows[i]) bytes += typeof v === 'string' ? 24 + v.length * 1.5 : 12;
  }
  return Math.round((bytes / n) * rows.length * (r.docs ? 2.5 : 1)) + 200;
}

/** Results of reads, so reopening a table or re-running a query does not hit the database again. */
class ResultCache {
  constructor(maxEntries = 300, maxBytes = 160 * 1048576) { this.map = new Map(); this.maxEntries = maxEntries; this.maxBytes = maxBytes; this.rows = 0; this.bytes = 0; }
  key(parts) { return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex'); }
  get(key, ttlMs) {
    const e = this.map.get(key);
    if (!e) return null;
    if (ttlMs && Date.now() - e.at > ttlMs) { this.drop(key); return null; }
    this.map.delete(key); this.map.set(key, e); // most recently used goes last
    return e;
  }
  set(key, connId, value) {
    this.drop(key);
    const e = { at: Date.now(), connId, value, n: (value.result || value).rows?.length || 0, bytes: resultBytes(value) };
    if (e.bytes > this.maxBytes / 2) return e; // one huge result would push everything else out
    this.map.set(key, e);
    this.rows += e.n; this.bytes += e.bytes;
    while ((this.map.size > this.maxEntries || this.bytes > this.maxBytes) && this.map.size > 1) this.drop(this.map.keys().next().value);
    return e;
  }
  drop(key) { const e = this.map.get(key); if (e) { this.rows -= e.n; this.bytes -= e.bytes; this.map.delete(key); } }
  invalidate(connId) { for (const [k, e] of this.map) if (!connId || e.connId === connId) this.drop(k); }
  stats() { return { entries: this.map.size, rows: this.rows, bytes: this.bytes }; }
}

module.exports = { Store, ResultCache, Log, DEFAULT_SETTINGS };
