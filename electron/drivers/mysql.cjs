'use strict';
const mysql = require('mysql2/promise');
const mysqlCb = require('mysql2');
const { cell, treeFromIndented, txMismatch } = require('./base.cjs');
const { byTable, groupKeys } = require('./catalog.cjs');
const { statementKind, firstWord, quoteIdent, qualified } = require('../lib/sqltext.cjs');

const SYSTEM = /^(mysql|sys|performance_schema|information_schema)$/i;

class MysqlDriver {
  constructor(cfg) {
    this.cfg = cfg;
    this.dialect = 'mysql';
    this.hasDatabases = false; // MySQL "databases" are shown as schemas
    this.sessions = new Map();
    this.running = new Map();
  }
  get pool() {
    if (!this._pool) {
      const c = this.cfg;
      this._pool = mysql.createPool({
        host: c.host || '127.0.0.1', port: +c.port || 3306, user: c.user || 'root', password: c.password || undefined,
        database: c.database || undefined, connectionLimit: 5, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
        multipleStatements: false, connectTimeout: 8000, charset: 'utf8mb4', decimalNumbers: false,
        ssl: c.ssl && c.ssl !== 'disable' ? { rejectUnauthorized: c.ssl === 'verify' } : undefined,
        // Through a proxy: keep the real host (for TLS) and dial the local tunnel instead.
        ...(c.tunnel ? { stream: () => require('net').connect(c.tunnel.port, c.tunnel.host) } : {}),
      });
      this._pool.pool.on('error', () => {});
      if (c.readOnly) this._pool.pool.on('connection', (conn) => conn.query('SET SESSION TRANSACTION READ ONLY', () => {}));
    }
    return this._pool;
  }
  async connect() {
    const [rows] = await this.pool.query('select version() as v');
    this.version = 'MySQL ' + rows[0].v;
    if (/mariadb/i.test(rows[0].v)) this.version = 'MariaDB ' + rows[0].v.replace(/-MariaDB.*/i, '');
    return { version: this.version };
  }
  async close() {
    for (const s of this.sessions.values()) s.conn.destroy();
    this.sessions.clear();
    if (this._pool) await this._pool.end().catch(() => {});
    this._pool = null;
  }
  async q(sql, params) { const [rows] = await this.pool.query(sql, params); return rows; }

  async databases() { return [null]; }
  async schemas(db, { system } = {}) {
    const rows = await this.q('select schema_name as name from information_schema.schemata order by schema_name');
    const names = rows.map((r) => r.name || r.NAME || r.SCHEMA_NAME).filter((n) => system || !SYSTEM.test(n));
    const def = this.cfg.database;
    return def && names.includes(def) ? [def, ...names.filter((n) => n !== def)] : names;
  }
  async objects(db, schema) {
    const rows = await this.q(`select table_name as name, table_type as type, table_rows as est, data_length + index_length as size, table_comment as comment
      from information_schema.tables where table_schema = ? order by table_name`, [schema]);
    return rows.map((r) => ({ name: r.name, kind: /VIEW/.test(r.type) ? 'view' : 'table', sub: /VIEW/.test(r.type) ? 'view' : 'table', rows: r.est != null ? +r.est : null, size: r.size != null ? +r.size : null, comment: r.comment || null }));
  }
  async columns(db, schema, table) {
    const rows = await this.q(`select column_name as name, column_type as type, is_nullable = 'YES' as nullable, column_default as \`default\`,
      column_comment as comment, column_key = 'PRI' as pk, extra from information_schema.columns
      where table_schema = ? and table_name = ? order by ordinal_position`, [schema, table]);
    return rows.map((r) => ({ ...r, nullable: !!r.nullable, pk: !!r.pk, comment: r.comment || null }));
  }
  async indexes(db, schema, table) {
    const rows = await this.q(`select index_name as name, non_unique = 0 as \`unique\`, index_name = 'PRIMARY' as \`primary\`,
      group_concat(column_name order by seq_in_index separator ', ') as columns, index_type as type
      from information_schema.statistics where table_schema = ? and table_name = ? group by index_name, non_unique, index_type order by index_name = 'PRIMARY' desc, index_name`, [schema, table]);
    return rows.map((r) => ({ ...r, unique: !!r.unique, primary: !!r.primary, def: `${r.type} (${r.columns})` }));
  }
  async foreignKeys(db, schema, table) {
    return this.q(`select constraint_name as name, referenced_table_schema as ref_schema, referenced_table_name as ref_table,
      concat('(', group_concat(column_name order by ordinal_position), ') → ', referenced_table_name, '(', group_concat(referenced_column_name order by ordinal_position), ')') as def
      from information_schema.key_column_usage where table_schema = ? and table_name = ? and referenced_table_name is not null group by constraint_name, referenced_table_schema, referenced_table_name`, [schema, table]);
  }
  async allColumns(db, schema) {
    const [rows] = await this.pool.query({ rowsAsArray: true, sql: `select table_name, column_name, column_type, column_key = 'PRI' from information_schema.columns where table_schema = ? order by table_name, ordinal_position limit 300000` }, [schema]);
    return byTable(rows);
  }
  async relations(db, schema, table) {
    const side = (p) => `(k.${p}table_schema = ?${table ? ` and k.${p}table_name = ?` : ''})`;
    const args = table ? [schema, table] : [schema];
    const rows = await this.q(`select k.constraint_name as name, k.table_schema as sch, k.table_name as tab, k.column_name as col, k.referenced_table_schema as rsch, k.referenced_table_name as rtab, k.referenced_column_name as rcol,
        r.delete_rule as del, r.update_rule as upd
      from information_schema.key_column_usage k left join information_schema.referential_constraints r on r.constraint_schema = k.constraint_schema and r.constraint_name = k.constraint_name and r.table_name = k.table_name
      where k.referenced_table_name is not null and (${side('')} or ${side('referenced_')}) order by k.table_schema, k.table_name, k.constraint_name, k.ordinal_position`, [...args, ...args]);
    return groupKeys(rows);
  }
  async ddl(db, schema, table) {
    const rows = await this.q(`show create table ${qualified(schema, table, 'mysql')}`);
    const r = rows[0];
    if (r['Create View']) { // SHOW CREATE leaves the database out of names when the connection happens to be in it; this does not
      const [v] = await this.q('select view_definition as d from information_schema.views where table_schema = ? and table_name = ?', [schema, table]);
      if (v?.d) return `CREATE VIEW ${qualified(schema, table, 'mysql')} AS ${v.d};\n`;
    }
    return (r['Create Table'] || r['Create View']) + ';\n';
  }

  async conn(session) {
    if (!session) { const c = await this.pool.getConnection(); return { c, done: () => c.release() }; }
    let s = this.sessions.get(session);
    if (!s) { s = { conn: await this.pool.getConnection() }; this.sessions.set(session, s); }
    await s.busy; // the last SELECT was cut short and is still being stopped
    if (this.sessions.get(session) !== s) return this.conn(session); // it had to be dropped
    return { c: s.conn, done: () => {}, s };
  }
  // destroyed, not released: the session may have an open transaction or changed settings
  endSession(session) { const s = this.sessions.get(session); if (s) { s.conn.destroy(); this.sessions.delete(session); } }
  /** `use` costs a round trip, so only when the connection is somewhere else. */
  async useSchema(c, schema) {
    if (!schema || c.connection.pelicanSchema === schema) return;
    await c.query(`use ${quoteIdent(schema, 'mysql')}`);
    c.connection.pelicanSchema = schema;
  }
  async tx(db, stmts) {
    return this.bulk(db, async (exec) => {
      const out = [];
      for (const st of stmts) {
        const n = await exec(st.sql, st.params);
        out.push(n);
        if (st.expect != null && n !== st.expect) throw new Error(txMismatch(st, n));
      }
      return out;
    });
  }
  /** A transaction that takes statements one by one: fn(exec) → commit, or roll everything back. */
  async bulk(db, fn) {
    const c = await this.pool.getConnection();
    try {
      await c.query('START TRANSACTION');
      const out = await fn(async (sql, params) => (await c.query(sql, params || []))[0].affectedRows);
      await c.query('COMMIT');
      return out;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }

  async query(db, sql, params = [], { maxRows = 1000, readOnly = false, session, runId, schema } = {}) {
    const { c, done, s } = await this.conn(readOnly ? null : session);
    const tid = c.threadId;
    if (runId) this.running.set(runId, tid);
    let stopping = null;
    try {
      await this.useSchema(c, schema);
      if (readOnly) await c.query('START TRANSACTION READ ONLY');
      if (statementKind(sql, 'mysql') === 'read') {
        // stream so a huge SELECT stops after maxRows instead of loading everything
        const res = await streamRows(c.connection, sql, params, maxRows);
        if (res.truncated) stopping = this.stopQuery(c, tid, res.ended);
        for (const r of res.rows) for (let i = 0; i < r.length; i++) r[i] = cell(r[i]);
        return { columns: res.fields.map(colOf), rows: res.rows, affected: null, truncated: res.truncated, command: 'SELECT' };
      }
      if (firstWord(sql, 'mysql') === 'use') c.connection.pelicanSchema = null;
      const [r, fields] = await c.query({ sql, values: params, rowsAsArray: true });
      if (Array.isArray(r)) {
        // CALL can return several result sets followed by an OK packet: show the first set
        const many = Array.isArray(fields?.[0]) || fields?.some?.((f) => f === undefined);
        const rows = many ? r.find(Array.isArray) || [] : r;
        const cols = many ? fields.find(Array.isArray) || [] : fields || [];
        return { columns: cols.map(colOf), rows: rows.slice(0, maxRows).map((x) => x.map(cell)), affected: null, truncated: rows.length > maxRows, command: 'SELECT' };
      }
      return { columns: [], rows: [], affected: r.affectedRows, truncated: false, command: sql.trim().split(/\s+/)[0].toUpperCase(), info: r.info || undefined };
    } finally {
      if (runId) this.running.delete(runId);
      const rest = (async () => {
        if (stopping && !(await stopping)) { if (s) this.sessions.delete(session); return; }
        if (readOnly) await c.query('ROLLBACK').catch(() => {});
        done();
      })();
      if (s) s.busy = rest;
    }
  }
  /** Enough rows arrived: stop the server sending the rest. The connection (and its transaction) lives on. */
  async stopQuery(c, tid, ended) {
    const late = new Promise((r) => { setTimeout(() => r('late'), 5000).unref?.(); });
    const ok = await this.q(`KILL QUERY ${tid | 0}`).then(() => Promise.race([ended.then(() => 'ended'), late]), () => 'failed');
    if (ok === 'ended') return true;
    c.destroy();
    return false;
  }
  async describeSource(db, columns) {
    const names = [...new Set(columns.map((c) => c.src && `${c.src.schema}\u0000${c.src.table}`).filter(Boolean))].map((x) => x.split('\u0000'));
    if (!names.length) return columns.map(() => null);
    const rows = await this.q(`select table_schema as s, table_name as t, table_type as k from information_schema.tables where ${names.map(() => '(table_schema = ? and table_name = ?)').join(' or ')}`, names.flat());
    const kind = new Map(rows.map((r) => [`${r.s}\u0000${r.t}`, /VIEW/.test(r.k) ? 'view' : 'table']));
    return columns.map((c) => { const k = c.src && kind.get(`${c.src.schema}\u0000${c.src.table}`); return k ? { ...c.src, kind: k } : null; });
  }
  async cancel(runId) {
    const tid = this.running.get(runId);
    if (tid) await this.q(`KILL QUERY ${tid | 0}`).catch(() => {});
  }
  async *stream(db, sql, batch = 2000, { params = [], schema } = {}) {
    const c = await this.pool.getConnection();
    let clean = false;
    try {
      await this.useSchema(c, schema);
      const q = c.connection.query({ sql, values: params, rowsAsArray: true, typeCast: rawCast });
      let fields = [];
      let buf = [];
      let sent = false;
      const it = q.stream({ highWaterMark: batch });
      q.on('fields', (f) => { fields = f; });
      for await (const row of it) {
        buf.push(row);
        if (buf.length >= batch) { yield { rows: buf, fields }; buf = []; sent = true; }
      }
      clean = true;
      if (buf.length || !sent) yield { rows: buf, fields };
    } finally { if (clean) c.release(); else c.destroy(); } // stopped half-way: the rest of the rows are still coming
  }
  fieldKinds(fields) {
    return fields.map((f) => {
      const t = MYSQL_TYPES[f.columnType];
      if (/^(LONG|LONGLONG|SHORT|TINY|INT24|NEWDECIMAL|DECIMAL|DOUBLE|FLOAT|YEAR)$/.test(t)) return 'num';
      if (t === 'JSON') return 'json';
      return /BLOB|GEOMETRY|BIT/.test(t) && f.characterSet === 63 ? 'bin' : 'text';
    });
  }

  // ---------- what the server is doing ----------
  async activity() {
    const [rows, waits] = await Promise.all([this.q('show full processlist'), this.q('select waiting_pid as w, blocking_pid as b from sys.innodb_lock_waits').catch(() => [])]);
    const mine = new Set((this._pool?.pool._allConnections?.toArray?.() || []).map((c) => c.threadId));
    // leave out the server's own threads and this very question
    return rows.filter((r) => !/^(Daemon|Binlog Dump)/.test(r.Command) && !(r.Command === 'Query' && !r.Info) && !/^show full processlist$/i.test(r.Info || '')).map((r) => ({
      id: +r.Id, user: r.User, db: r.db, app: '', client: r.Host, state: r.Command === 'Sleep' ? 'idle' : 'active', wait: r.State || null,
      blocked_by: waits.filter((x) => +x.w === +r.Id).map((x) => +x.b), tx_secs: null, secs: +r.Time, query: r.Info || '', own: mine.has(+r.Id),
    })).sort((a, b) => (b.state === 'active') - (a.state === 'active') || b.secs - a.secs);
  }
  async kill(id, { end = false } = {}) { await this.q(`KILL ${end ? '' : 'QUERY '}${id | 0}`); }

  async explain(db, sql, { analyze = false, schema } = {}) {
    const { c, done } = await this.conn();
    try {
      await this.useSchema(c, schema);
      let text;
      try {
        const [rows] = await c.query(analyze ? `EXPLAIN ANALYZE ${sql}` : `EXPLAIN FORMAT=TREE ${sql}`);
        text = Object.values(rows[0])[0];
      } catch (e) {
        if (!/FORMAT=TREE|syntax/i.test(e.message)) throw e;
        const [rows] = await c.query(`EXPLAIN ${sql}`); // MariaDB / old MySQL: the classic table
        return { kind: 'table', table: rows };
      }
      const plan = treeFromIndented(String(text).split('\n'), parseMysqlLine);
      return { kind: 'mysql', plan, text, analyzed: analyze };
    } finally { done(); }
  }
  async planTables(db, sql, { schema } = {}) {
    const { c, done } = await this.conn();
    try {
      await this.useSchema(c, schema);
      await c.query(`EXPLAIN ${sql}`);
      const [w] = await c.query('SHOW WARNINGS');
      const note = (w.find((x) => x.Code === 1003) || {}).Message || '';
      const out = [];
      const re = /`((?:[^`]|``)+)`\.`((?:[^`]|``)+)`(?!\.)/g;
      let m;
      while ((m = re.exec(note))) out.push({ schema: m[1].replace(/``/g, '`'), table: m[2].replace(/``/g, '`') });
      // `db`.`table`.`column` matches as db.table above too; drop alias.column pairs that aren't real schemas
      const schemas = new Set((await this.schemas(null, { system: true })).map((s) => s.toLowerCase()));
      return out.filter((t) => schemas.has(t.schema.toLowerCase()));
    } finally { done(); }
  }
}

/** The first `max` rows. When there are more, resolves early with truncated = true; `ended` settles once the server stopped. */
function streamRows(conn, sql, values, max) {
  let over;
  const ended = new Promise((r) => { over = r; });
  return new Promise((resolve, reject) => {
    const rows = [];
    let fields = [];
    let truncated = false;
    const q = conn.query({ sql, values, rowsAsArray: true });
    q.on('error', (e) => { over(); reject(e); })
      .on('fields', (f) => { if (!fields.length) fields = f || []; })
      .on('result', (row) => {
        if (rows.length < max) { if (Array.isArray(row)) rows.push(row); }
        else if (!truncated) { truncated = true; resolve({ rows, fields, truncated, ended }); }
      })
      .on('end', () => { over(); resolve({ rows, fields, truncated, ended }); });
  });
}
// keep dump values close to the wire: Buffers for binary, strings for the rest
function rawCast(field, next) {
  if (['BLOB', 'TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB', 'GEOMETRY', 'BIT'].includes(field.type) && field.charsetNr === 63) return field.buffer();
  if (field.type === 'JSON') return field.string('utf8');
  return next();
}
const FRIENDLY = { LONG: 'int', LONGLONG: 'bigint', SHORT: 'smallint', TINY: 'tinyint', INT24: 'mediumint', NEWDECIMAL: 'decimal', DECIMAL: 'decimal', VAR_STRING: 'varchar', VARCHAR: 'varchar', STRING: 'char', DOUBLE: 'double', FLOAT: 'float', BLOB: 'text', TINY_BLOB: 'text', MEDIUM_BLOB: 'text', LONG_BLOB: 'text', DATETIME: 'datetime', TIMESTAMP: 'timestamp', DATE: 'date', TIME: 'time', YEAR: 'year', JSON: 'json', BIT: 'bit', ENUM: 'enum', SET: 'set', GEOMETRY: 'geometry', NULL: 'null' };
const colOf = (f) => {
  const t = MYSQL_TYPES[f.columnType] || String(f.columnType);
  let type = FRIENDLY[t] || t.toLowerCase();
  if (type === 'text' && f.characterSet === 63) type = 'blob';
  return { name: f.name, type, src: f.orgTable ? { schema: f.schema, table: f.orgTable, column: f.orgName } : undefined };
};
const MYSQL_TYPES = Object.fromEntries(Object.entries(mysqlCb.Types).map(([k, v]) => [v, k]));

function parseMysqlLine(s) {
  const t = s.replace(/^->\s*/, '');
  const est = /\(cost=([\d.e+]+)(?:\.\.([\d.e+]+))? rows=([\d.e+]+)\)/.exec(t);
  const act = /\(actual time=([\d.]+)\.\.([\d.]+) rows=([\d.e+]+) loops=(\d+)\)/.exec(t);
  const label = t.replace(/\s*\((cost|actual)[^)]*\)/g, '').trim();
  const [head, ...rest] = label.split(/: /);
  return {
    label: head, detail: rest.join(': '),
    cost: est ? +(est[2] || est[1]) : undefined, rows: est ? +est[3] : undefined,
    actualRows: act ? +act[3] : undefined, time: act ? +act[2] * +act[4] : undefined, loops: act ? +act[4] : undefined,
    props: { line: t },
  };
}

module.exports = { MysqlDriver };
