'use strict';
const path = require('path');
const fs = require('fs');
const { Worker } = require('worker_threads');
const { cell } = require('./base.cjs');
const { byTable, groupKeys } = require('./catalog.cjs');
const { statementKind, quoteIdent, qualified } = require('../lib/sqltext.cjs');

/** One worker thread with its own database handle. Calls run in order. */
class Lane {
  constructor(cfg) { this.cfg = cfg; this.seq = 0; this.waiting = new Map(); }
  start() {
    const { file } = this.cfg;
    if (!file) throw new Error('Choose a database file.');
    if (file !== ':memory:' && !fs.existsSync(file) && this.cfg.readOnly) throw new Error(`File not found: ${file}`);
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    // worker scripts can't load from inside app.asar, so the packaged app keeps this one unpacked
    const w = this.worker = new Worker(path.join(__dirname, 'sqlite-worker.cjs').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`), { workerData: { file, readOnly: !!this.cfg.readOnly } });
    w.on('message', (m) => {
      const x = this.waiting.get(m.id);
      if (!x || x.worker !== w) return;
      if (m.error) { this.waiting.delete(m.id); x.reject(new Error(m.error)); }
      else if (x.onChunk) { x.onChunk(m); if (m.done) this.waiting.delete(m.id); }
      else { this.waiting.delete(m.id); x.resolve(m.result); }
    });
    w.on('error', (e) => this.fail(w, e));
    w.on('exit', () => { this.fail(w, new Error('Query cancelled')); if (this.worker === w) this.worker = null; });
  }
  fail(w, e) { for (const [id, x] of this.waiting) if (x.worker === w) { this.waiting.delete(id); x.reject(e); } }
  /** `inside`: part of the bulk transaction that holds the lock; everything else waits for it to end. */
  async call(op, args, inside) {
    while (this.lock && !inside) await this.lock;
    if (!this.worker) this.start();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, worker: this.worker, at: Date.now(), write: op !== 'query' || statementKind(args.sql, 'sqlite') === 'write' });
      this.worker.postMessage({ id, op, args });
    });
  }
  /** Has something been running for a while? */
  busy() { const first = this.waiting.values().next().value; return !!this.lock || (!!first && Date.now() - first.at > 250); }
  /**
   * SQLite can't be interrupted in the middle of a step. A read is left to finish on its own while the next call
   * gets a fresh worker; for a write, wait until it is really over so "cancelled" is never a lie.
   */
  async cancel() {
    const w = this.worker;
    if (!w) return;
    const write = [...this.waiting.values()].some((x) => x.worker === w && x.write);
    const over = w.terminate();
    if (write) { await over; return; }
    this.worker = null;
    this.fail(w, new Error('Query cancelled'));
  }
  async close() {
    if (!this.worker) return;
    if (!this.busy()) await this.call('close').catch(() => {});
    const w = this.worker;
    this.worker = null;
    await w?.terminate();
  }
}

class SqliteDriver {
  constructor(cfg) {
    this.cfg = cfg;
    this.dialect = 'sqlite';
    this.hasDatabases = false;
    this.main = new Lane(cfg);
    this.side = null;
  }
  /** Reads step aside onto a second, read-only handle while the main one is busy with a long statement. */
  async read(args) {
    if (this.main.busy() && this.cfg.file !== ':memory:') {
      this.side ||= new Lane({ ...this.cfg, readOnly: true });
      try { return await this.side.call('query', args); } catch (e) { if (!/no such|unknown database|locked/i.test(e.message)) throw e; } // temporary or attached tables: only the main handle has them
    }
    return this.main.call('query', args);
  }
  async connect() {
    const r = await this.main.call('query', { sql: 'select sqlite_version() as v' });
    this.version = 'SQLite ' + r.rows[0][0];
    return { version: this.version };
  }
  async close() { await Promise.all([this.main.close(), this.side?.close()]); this.side = null; }
  async q(sql, params) {
    const r = await this.read({ sql, params, maxRows: 1e9 });
    return r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c.name, row[i]])));
  }

  async databases() { return [null]; }
  async schemas() { return (await this.q('PRAGMA database_list')).map((r) => r.name).filter((n) => n !== 'temp'); }
  async objects(db, schema) {
    const [rows, stats] = await Promise.all([
      this.q(`select name, type from ${quoteIdent(schema, 'sqlite')}.sqlite_schema where type in ('table','view') and name not like 'sqlite_%' order by name`),
      this.q(`select tbl, max(cast(stat as integer)) as n from ${quoteIdent(schema, 'sqlite')}.sqlite_stat1 group by tbl`).catch(() => []), // row estimates, if ANALYZE was run
    ]);
    const est = new Map(stats.map((r) => [r.tbl, r.n]));
    return rows.map((r) => ({ name: r.name, kind: r.type, sub: r.type, rows: est.get(r.name) ?? null, size: null }));
  }
  async columns(db, schema, table) {
    const rows = await this.q(`select * from pragma_table_xinfo(?, ?)`, [table, schema]);
    return rows.filter((r) => r.hidden !== 1).map((r) => ({ name: r.name, type: r.type || '', nullable: !r.notnull, default: r.dflt_value, pk: r.pk > 0, comment: null, gen: r.hidden > 1 ? 's' : undefined }));
  }
  async allColumns(db, schema) {
    const r = await this.read({ sql: `select m.name, p.name, p.type, p.pk > 0 from ${quoteIdent(schema, 'sqlite')}.sqlite_schema m join pragma_table_xinfo(m.name, ?) p where m.type in ('table','view') and m.name not like 'sqlite_%' and p.hidden <> 1 order by m.name, p.cid`, params: [schema], maxRows: 300000 });
    return byTable(r.rows);
  }
  async relations(db, schema, table) {
    const rows = await this.q(`select m.name as tab, f.id as name, f."from" as col, f."table" as rtab, f."to" as rcol, f.on_delete as del, f.on_update as upd from ${quoteIdent(schema, 'sqlite')}.sqlite_schema m join pragma_foreign_key_list(m.name, ?) f
      where m.type = 'table' ${table ? 'and (m.name = ? or f."table" = ? collate nocase)' : ''} order by m.name, f.id, f.seq`, table ? [schema, table, table] : [schema]);
    const keys = groupKeys(rows.map((r) => ({ ...r, name: `fk_${r.name}`, sch: schema, rsch: schema })));
    // "references t" without columns means t's primary key
    for (const k of keys) if (k.ref_columns.some((c) => c == null)) k.ref_columns = (await this.columns(db, schema, k.ref_table)).filter((c) => c.pk).map((c) => c.name);
    return keys;
  }
  async indexes(db, schema, table) {
    const list = await this.q(`select * from pragma_index_list(?, ?)`, [table, schema]);
    const out = [];
    for (const ix of list) {
      const cols = await this.q(`select name from pragma_index_info(?, ?)`, [ix.name, schema]);
      const def = (await this.q(`select sql from ${quoteIdent(schema, 'sqlite')}.sqlite_schema where name = ?`, [ix.name]))[0]?.sql;
      out.push({ name: ix.name, unique: !!ix.unique, primary: ix.origin === 'pk', columns: cols.map((c) => c.name).join(', '), def: def || `(${ix.origin === 'pk' ? 'primary key' : 'automatic'})` });
    }
    return out;
  }
  async foreignKeys(db, schema, table) {
    const rows = (await this.relations(db, schema, table)).filter((k) => k.table === table);
    return rows.map((f) => ({ ...f, def: `(${f.columns.join(', ')}) → ${f.ref_table}(${f.ref_columns.join(', ')})` }));
  }
  async ddl(db, schema, table) {
    const rows = await this.q(`select sql from ${quoteIdent(schema, 'sqlite')}.sqlite_schema where tbl_name = ? and sql is not null order by type = 'table' desc, type = 'view' desc, name`, [table]);
    return rows.map((r) => r.sql.trim() + ';').join('\n') + '\n';
  }

  async query(db, sql, params = [], { maxRows = 1000, readOnly = false } = {}) {
    const args = { sql, params, maxRows, readOnly };
    const r = statementKind(sql, 'sqlite') === 'read' ? await this.read(args) : await this.main.call('query', args);
    for (const row of r.rows) for (let i = 0; i < row.length; i++) row[i] = cell(row[i]);
    r.command = r.columns.length ? 'SELECT' : sql.trim().split(/\s+/)[0].toUpperCase();
    return r;
  }
  async describeSource(db, columns) {
    const names = [...new Set(columns.map((c) => c.src?.schema).filter(Boolean))];
    const views = new Set();
    for (const s of names) for (const r of await this.q(`select name from ${quoteIdent(s, 'sqlite')}.sqlite_schema where type = 'view'`)) views.add(`${s}.${r.name}`);
    return columns.map((c) => (c.src ? { ...c.src, kind: views.has(`${c.src.schema}.${c.src.table}`) ? 'view' : 'table' } : null));
  }
  async cancel() { await Promise.all([this.main.cancel(), this.side?.cancel()]); } // the next call starts a fresh worker
  async *stream(db, sql, batch = 2000, { params = [] } = {}) {
    const lane = this.main;
    if (!lane.worker) lane.start();
    const { worker } = lane;
    const id = ++lane.seq;
    let resolveNext;
    let pending = new Promise((r) => { resolveNext = r; });
    lane.waiting.set(id, { worker, at: Infinity, reject: (e) => resolveNext({ error: e }), onChunk: (m) => resolveNext(m) });
    worker.postMessage({ id, op: 'stream', args: { sql, params: params.map(sqliteParam), batch } });
    try {
      for (;;) {
        const m = await pending;
        if (m.error) throw m.error;
        pending = new Promise((r) => { resolveNext = r; });
        yield { rows: m.chunk, fields: m.fields };
        if (m.done) break;
        worker.postMessage({ id: -1, op: 'next', args: { stream: id } });
      }
    } finally {
      lane.waiting.delete(id);
      if (lane.worker === worker) worker.postMessage({ id: -1, op: 'endStream', args: { stream: id } });
    }
  }
  fieldKinds(fields) { return fields.map((f) => (/json/i.test(f.type || '') ? 'json' : null)); } // values carry their own type
  async explain(db, sql) {
    const r = await this.read({ sql: 'EXPLAIN QUERY PLAN ' + sql, maxRows: 10000 });
    const nodes = new Map([[0, { label: 'QUERY PLAN', children: [], props: {} }]]);
    for (const [id, parent, , detail] of r.rows) {
      const m = /^(SCAN|SEARCH|USE TEMP B-TREE|COMPOUND QUERY|CO-ROUTINE|MATERIALIZE|SCALAR SUBQUERY|CORRELATED SCALAR SUBQUERY|LIST SUBQUERY|MULTI-INDEX OR|UNION ALL|LEFT-MOST SUBQUERY)\s*(.*)$/.exec(detail);
      const node = { label: m ? m[1] : detail, detail: m ? m[2] : '', children: [], props: { detail }, warn: /^SCAN\b/.test(detail) && !/COVERING INDEX|USING INDEX/.test(detail) };
      nodes.set(id, node);
      (nodes.get(parent) || nodes.get(0)).children.push(node);
    }
    const root = nodes.get(0);
    return { kind: 'sqlite', plan: root.children.length === 1 ? root.children[0] : root };
  }
  async planTables(db, sql) { return this.main.call('planTables', { sql }); }
  async tx(db, stmts) { return this.main.call('tx', { stmts: stmts.map((st) => ({ ...st, params: (st.params || []).map(sqliteParam) })) }); }
  /** A transaction that takes statements one by one: fn(exec) → commit, or roll everything back. */
  async bulk(db, fn) {
    const lane = this.main;
    while (lane.lock) await lane.lock;
    let free;
    lane.lock = new Promise((r) => { free = r; });
    try {
      await lane.call('exec', { sql: 'BEGIN' }, true);
      try {
        const out = await fn((sql, params) => lane.call('run', { sql, params: (params || []).map(sqliteParam) }, true));
        await lane.call('exec', { sql: 'COMMIT' }, true);
        return out;
      } catch (e) { await lane.call('exec', { sql: 'ROLLBACK' }, true).catch(() => {}); throw e; }
    } finally { lane.lock = null; free(); }
  }
}

/** node:sqlite binds numbers, strings, bigints, buffers and null only. */
function sqliteParam(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v && typeof v === 'object' && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v;
}
module.exports = { SqliteDriver, qualified, sqliteParam };
