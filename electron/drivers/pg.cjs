'use strict';
const pg = require('pg');
const Cursor = require('pg-cursor');
const { cell, txMismatch } = require('./base.cjs');
const { byTable } = require('./catalog.cjs');
const { statementKind, quoteIdent, qualified } = require('../lib/sqltext.cjs');

// Keep dates, times, int8 and numeric as the server's text: no time-zone shifts, no float rounding.
for (const oid of [1082, 1083, 1114, 1184, 1266, 20, 1700]) pg.types.setTypeParser(oid, (v) => v);

/** Every relation below oid in a partition tree (oid itself included), as a FROM item with column oid. */
const TREE = (oid) => `(with recursive t(oid) as (select ${oid} union all select i.inhrelid from pg_inherits i join t on i.inhparent = t.oid) select oid from t)`;
/** The partitioned tables above a partition, nearest first, as a FROM item with columns anc, depth. */
const ANCESTORS = (oid) => `(with recursive a(anc, depth) as (
  select i.inhparent, 1 from pg_inherits i where i.inhrelid = ${oid}
  union all select i.inhparent, a.depth + 1 from a join pg_inherits i on i.inhrelid = a.anc join pg_class pc on pc.oid = a.anc where pc.relispartition)
  select anc, depth from a)`;

const SYSTEM = /^(pg_catalog|information_schema|pg_toast|pg_temp_\d+|pg_toast_temp_\d+)$/;

class PgDriver {
  constructor(cfg) {
    this.cfg = cfg;
    this.dialect = 'pg';
    this.hasDatabases = true;
    this.pools = new Map();
    this.sessions = new Map(); // editor tab id → { client, db }
    this.running = new Map(); // run id → { pid, db }
  }
  pool(db) {
    db = db || this.cfg.database || 'postgres';
    let p = this.pools.get(db);
    if (!p) {
      const c = this.cfg;
      p = new pg.Pool({
        host: c.tunnel?.host || c.host || '127.0.0.1', port: c.tunnel?.port || +c.port || 5432, user: c.user || undefined, password: c.password || undefined,
        database: db, max: 5, idleTimeoutMillis: 60000, connectionTimeoutMillis: 8000, application_name: 'Pelican',
        // Through a proxy tunnel the socket goes to 127.0.0.1, so TLS is told the real server name.
        ssl: c.ssl && c.ssl !== 'disable' ? { rejectUnauthorized: c.ssl === 'verify', ...(c.tunnel ? { servername: c.host } : {}) } : undefined,
      });
      p.on('error', () => {}); // idle client died; the next query reconnects
      if (c.readOnly) p.on('connect', (client) => { client.query('SET default_transaction_read_only = on').catch(() => {}); });
      this.pools.set(db, p);
    }
    return p;
  }
  async connect() {
    const r = await this.pool().query('select version() as v, current_database() as db');
    this.version = r.rows[0].v.replace(/ on .*/, '').replace(/,.*$/, '');
    return { version: this.version };
  }
  async close() {
    for (const s of this.sessions.values()) s.client.release(true);
    this.sessions.clear();
    await Promise.all([...this.pools.values()].map((p) => p.end().catch(() => {})));
    this.pools.clear();
  }
  async q(db, sql, params) { return this.pool(db).query(sql, params); }

  // ---------- metadata ----------
  async databases() {
    if (!this.cfg.showAllDatabases) return [this.cfg.database || 'postgres'];
    const r = await this.q(null, 'select datname from pg_database where not datistemplate and datallowconn order by datname = current_database() desc, datname');
    return r.rows.map((x) => x.datname);
  }
  async schemas(db, { system } = {}) {
    const r = await this.q(db, `select nspname as name from pg_namespace order by nspname = 'public' desc, nspname`);
    return r.rows.map((x) => x.name).filter((n) => system || !SYSTEM.test(n));
  }
  async objects(db, schema) {
    // A partitioned table holds no rows itself: its count is the sum over its leaf partitions.
    // Sizes come separately (sizes()), because measuring thousands of tables is slow.
    const r = await this.q(db, `
      select c.relname as name, c.relkind as kind,
             case when c.relkind = 'p' then (select sum(greatest(l.reltuples, 0))::bigint from ${TREE('c.oid')} t join pg_class l on l.oid = t.oid where l.relkind <> 'p')
                  else greatest(c.reltuples, -1)::bigint end as est,
             case when c.relkind = 'p' then pg_get_partkeydef(c.oid) end as partkey,
             case when c.relkind = 'p' then (select count(*) from pg_inherits i where i.inhparent = c.oid)::int end as parts,
             obj_description(c.oid, 'pg_class') as comment
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = $1 and c.relkind in ('r','p','v','m','f') and not c.relispartition
      order by c.relname`, [schema]);
    return r.rows.map((x) => ({ name: x.name, kind: x.kind === 'v' || x.kind === 'm' ? 'view' : 'table', sub: { r: 'table', p: 'partitioned', v: 'view', m: 'materialized view', f: 'foreign table' }[x.kind], rows: x.est != null && +x.est >= 0 ? +x.est : null, size: null, comment: x.comment, partitionKey: x.partkey || undefined, partitions: x.parts ?? undefined }));
  }
  /** Bytes on disk per table (indexes and TOAST included; a partitioned table counts its partitions). */
  async sizes(db, schema) {
    const r = await this.q(db, `
      select c.relname as name, case when c.relkind = 'p' then (select sum(pg_total_relation_size(t.oid))::bigint from ${TREE('c.oid')} t) else pg_total_relation_size(c.oid) end as size
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind in ('r','p','m') and not c.relispartition`, [schema]);
    return Object.fromEntries(r.rows.map((x) => [x.name, x.size != null ? +x.size : null]));
  }
  /** Every column of a schema in one query: { table: [[column, type, pk]] }. For completion, search and diagrams. */
  async allColumns(db, schema) {
    const r = await this.pool(db).query({ rowMode: 'array', values: [schema], text: `
      select c.relname, a.attname, format_type(a.atttypid, a.atttypmod), coalesce(a.attnum = any(pk.conkey), false)
      from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid
      left join pg_constraint pk on pk.conrelid = c.oid and pk.contype = 'p'
      where n.nspname = $1 and c.relkind in ('r','p','v','m','f') and not c.relispartition and a.attnum > 0 and not a.attisdropped
      order by c.relname, a.attnum limit 300000` });
    return byTable(r.rows);
  }
  /** Foreign keys with their columns: every key of a schema, or those from and to one table. */
  async relations(db, schema, table) {
    const cols = (rel, keys) => `(select array_agg(a.attname::text order by k.ord) from unnest(${keys}) with ordinality k(num, ord) join pg_attribute a on a.attrelid = ${rel} and a.attnum = k.num)`;
    const r = await this.q(db, `
      select con.conname as name, n.nspname as schema, t.relname as "table", ${cols('con.conrelid', 'con.conkey')} as columns,
             fn.nspname as ref_schema, ft.relname as ref_table, ${cols('con.confrelid', 'con.confkey')} as ref_columns,
             ${['del', 'upd'].map((k) => `case con.conf${k}type when 'c' then 'CASCADE' when 'r' then 'RESTRICT' when 'n' then 'SET NULL' when 'd' then 'SET DEFAULT' end as on_${k === 'del' ? 'delete' : 'update'}`).join(', ')}
      from pg_constraint con join pg_class t on t.oid = con.conrelid join pg_namespace n on n.oid = t.relnamespace
      join pg_class ft on ft.oid = con.confrelid join pg_namespace fn on fn.oid = ft.relnamespace
      where con.contype = 'f' and not t.relispartition and not ft.relispartition
        and ((n.nspname = $1 ${table ? 'and t.relname = $2' : ''}) or (fn.nspname = $1 ${table ? 'and ft.relname = $2' : ''}))
      order by 2, 3, 1`, table ? [schema, table] : [schema]);
    return r.rows;
  }
  /**
   * Partitioning of one table: its key and every partition below it (sub-partitions included, parents first),
   * or, for a partition, the table it belongs to and its bound. null when the table is not partitioned at all.
   */
  async partitions(db, schema, table) {
    const me = await this.q(db, `
      select c.oid, c.relkind, c.relispartition, case when c.relkind = 'p' then pg_get_partkeydef(c.oid) end as key,
             pg_get_expr(c.relpartbound, c.oid) as bound, pn.nspname as parent_schema, p.relname as parent,
             rn.nspname as root_schema, r.relname as root
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      left join pg_inherits i on c.relispartition and i.inhrelid = c.oid
      left join pg_class p on p.oid = i.inhparent left join pg_namespace pn on pn.oid = p.relnamespace
      left join lateral (select a.anc from ${ANCESTORS('c.oid')} a order by a.depth desc limit 1) ra on true
      left join pg_class r on r.oid = ra.anc left join pg_namespace rn on rn.oid = r.relnamespace
      where n.nspname = $1 and c.relname = $2`, [schema, table]);
    const m = me.rows[0];
    if (!m || (m.relkind !== 'p' && !m.relispartition)) return null;
    const out = { key: m.key || null, partitionOf: m.relispartition ? { schema: m.parent_schema, table: m.parent, bound: m.bound } : null,
      root: m.relispartition ? { schema: m.root_schema, table: m.root } : null, partitions: [] };
    if (m.relkind === 'p') {
      const r = await this.q(db, `
        with recursive t(oid, parent, level) as (
          select i.inhrelid, i.inhparent, 1 from pg_inherits i where i.inhparent = $1
          union all select i.inhrelid, i.inhparent, t.level + 1 from t join pg_inherits i on i.inhparent = t.oid)
        select n.nspname as schema, c.relname as name, p.relname as parent, t.level, c.relkind = 'p' as partitioned,
               pg_get_expr(c.relpartbound, c.oid) as bound, case when c.relkind = 'p' then pg_get_partkeydef(c.oid) end as key,
               case when c.relkind = 'p' then (select sum(greatest(l.reltuples, 0))::bigint from ${TREE('c.oid')} x join pg_class l on l.oid = x.oid where l.relkind <> 'p')
                    else greatest(c.reltuples, -1)::bigint end as est,
               case when c.relkind = 'p' then (select sum(pg_total_relation_size(x.oid))::bigint from ${TREE('c.oid')} x) else pg_total_relation_size(c.oid) end as size
        from t join pg_class c on c.oid = t.oid join pg_namespace n on n.oid = c.relnamespace join pg_class p on p.oid = t.parent
        order by t.level, pg_get_expr(c.relpartbound, c.oid) = 'DEFAULT', c.relname`, [m.oid]);
      const all = r.rows.map((x) => ({ schema: x.schema, name: x.name, parent: x.parent, level: x.level, partitioned: x.partitioned, bound: x.bound, key: x.key || undefined, rows: x.est != null && +x.est >= 0 ? +x.est : null, size: x.size != null ? +x.size : null }));
      // tree order: each sub-partitioned partition is followed by its own partitions
      const kids = (parent, level) => all.filter((x) => x.parent === parent && x.level === level).flatMap((x) => [x, ...kids(x.name, level + 1)]);
      out.partitions = kids(table, 1);
    }
    return out;
  }
  async columns(db, schema, table) {
    const r = await this.q(db, `
      select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, not a.attnotnull as nullable,
             pg_get_expr(d.adbin, d.adrelid) as "default", col_description(c.oid, a.attnum) as comment,
             coalesce((select true from pg_index i where i.indrelid = c.oid and i.indisprimary and a.attnum = any(i.indkey)), false) as pk,
             a.attidentity as ident, a.attgenerated as gen
      from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
      left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
      where n.nspname = $1 and c.relname = $2 and a.attnum > 0 and not a.attisdropped order by a.attnum`, [schema, table]);
    return r.rows;
  }
  async indexes(db, schema, table) {
    const r = await this.q(db, `
      select i.relname as name, ix.indisunique as unique, ix.indisprimary as primary, pg_get_indexdef(ix.indexrelid) as def,
             (select string_agg(pg_get_indexdef(ix.indexrelid, k, true), ', ' order by k) from generate_series(1, ix.indnkeyatts) k) as columns
      from pg_index ix join pg_class i on i.oid = ix.indexrelid join pg_class t on t.oid = ix.indrelid join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = $1 and t.relname = $2 order by ix.indisprimary desc, i.relname`, [schema, table]);
    return r.rows;
  }
  async foreignKeys(db, schema, table) {
    const r = await this.q(db, `
      select con.conname as name, pg_get_constraintdef(con.oid) as def, fn.nspname as ref_schema, ft.relname as ref_table
      from pg_constraint con join pg_class t on t.oid = con.conrelid join pg_namespace n on n.oid = t.relnamespace
      join pg_class ft on ft.oid = con.confrelid join pg_namespace fn on fn.oid = ft.relnamespace
      where con.contype = 'f' and n.nspname = $1 and t.relname = $2 order by con.conname`, [schema, table]);
    return r.rows;
  }
  async ddl(db, schema, table, { foreignKeys = true } = {}) {
    const k = await this.q(db, `select c.relkind, c.relispartition, case when c.relkind = 'p' then pg_get_partkeydef(c.oid) end as partkey, pg_get_viewdef(c.oid, true) as viewdef from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2`, [schema, table]);
    if (!k.rows.length) throw new Error(`${schema}.${table} not found`);
    const name = qualified(schema, table, 'pg');
    const { relkind, relispartition, partkey, viewdef } = k.rows[0];
    if (relispartition) return this.partitionDdl(db, schema, table, partkey);
    if (relkind === 'v') return `CREATE OR REPLACE VIEW ${name} AS\n${viewdef.trim()}\n`;
    if (relkind === 'm') return `CREATE MATERIALIZED VIEW ${name} AS\n${viewdef.trim()}\n`;
    const cols = await this.columns(db, schema, table);
    const cons = await this.q(db, `
      select con.conname as name, pg_get_constraintdef(con.oid) as def, con.contype
      from pg_constraint con join pg_class t on t.oid = con.conrelid join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = $1 and t.relname = $2 and con.contype in ('p','u','c','f','x') order by con.contype = 'p' desc, con.conname`, [schema, table]);
    const lines = cols.map((c) => {
      let s = `  ${quoteIdent(c.name, 'pg')} ${c.type}`;
      if (c.ident === 'a') s += ' GENERATED ALWAYS AS IDENTITY';
      else if (c.ident === 'd') s += ' GENERATED BY DEFAULT AS IDENTITY';
      else if (c.gen === 's') s += ` GENERATED ALWAYS AS (${c.default}) STORED`;
      else if (c.default != null) s += ` DEFAULT ${c.default}`;
      if (!c.nullable) s += ' NOT NULL';
      return s;
    });
    // foreign keys go after all tables in a dump; inline them here for the DDL tab only
    for (const c of cons.rows) if (foreignKeys || c.contype !== 'f') lines.push(`  CONSTRAINT ${quoteIdent(c.name, 'pg')} ${c.def}`);
    let out = `CREATE TABLE ${name} (\n${lines.join(',\n')}\n)${partkey ? ` PARTITION BY ${partkey}` : ''};\n`;
    if (partkey) {
      // the partitions themselves, parents before their sub-partitions; rows inserted into the parent are routed to them
      const parts = (await this.partitions(db, schema, table))?.partitions || [];
      for (const p of parts) out += `CREATE TABLE ${qualified(p.schema, p.name, 'pg')} PARTITION OF ${qualified(p.level === 1 ? schema : parts.find((x) => x.name === p.parent)?.schema || schema, p.parent, 'pg')} ${p.bound}${p.key ? ` PARTITION BY ${p.key}` : ''};\n`;
    }
    // an index on a partitioned table prints as "ON ONLY", which would not build it on the partitions
    for (const ix of await this.indexes(db, schema, table)) if (!ix.primary && !cons.rows.some((c) => c.name === ix.name)) out += ix.def.replace(/ ON ONLY /, ' ON ') + ';\n';
    if (partkey) for (const p of (await this.partitions(db, schema, table))?.partitions || []) out += await this.ownExtras(db, p.schema, p.name);
    const tc = await this.q(db, `select obj_description(($1)::regclass, 'pg_class') as c`, [name]);
    if (tc.rows[0]?.c) out += `COMMENT ON TABLE ${name} IS '${tc.rows[0].c.replace(/'/g, "''")}';\n`;
    for (const c of cols) if (c.comment) out += `COMMENT ON COLUMN ${name}.${quoteIdent(c.name, 'pg')} IS '${c.comment.replace(/'/g, "''")}';\n`;
    return out;
  }

  /** A partition: PARTITION OF its parent, plus what it has of its own (constraints and indexes not inherited). */
  async partitionDdl(db, schema, table, partkey) {
    const info = await this.partitions(db, schema, table);
    const name = qualified(schema, table, 'pg');
    let out = `CREATE TABLE ${name} PARTITION OF ${qualified(info.partitionOf.schema, info.partitionOf.table, 'pg')}\n  ${info.partitionOf.bound}${partkey ? `\n  PARTITION BY ${partkey}` : ''};\n`;
    out += await this.ownExtras(db, schema, table);
    out += `-- part of ${info.root.schema}.${info.root.table}; open it for the whole table's DDL\n`;
    return out;
  }

  /** What a partition has of its own: constraints and indexes it did not get from its parent. */
  async ownExtras(db, schema, table) {
    const name = qualified(schema, table, 'pg');
    let out = '';
    const own = await this.q(db, `
      select con.conname as name, pg_get_constraintdef(con.oid) as def from pg_constraint con join pg_class t on t.oid = con.conrelid join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = $1 and t.relname = $2 and con.coninhcount = 0 and con.conparentid = 0 and con.contype in ('p','u','c','f','x') order by con.conname`, [schema, table]);
    for (const c of own.rows) out += `ALTER TABLE ${name} ADD CONSTRAINT ${quoteIdent(c.name, 'pg')} ${c.def};\n`;
    const ix = await this.q(db, `
      select pg_get_indexdef(ix.indexrelid) as def from pg_index ix join pg_class t on t.oid = ix.indrelid join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = $1 and t.relname = $2 and not exists (select 1 from pg_inherits i where i.inhrelid = ix.indexrelid)
        and not exists (select 1 from pg_constraint c where c.conindid = ix.indexrelid and c.conrelid = t.oid) order by 1`, [schema, table]);
    for (const r of ix.rows) out += r.def.replace(/ ON ONLY /, ' ON ') + ';\n';
    return out;
  }

  /** Pieces a built-in dump needs around the tables. */
  async fkDdl(db, schema, table) {
    const r = await this.q(db, `select con.conname as name, pg_get_constraintdef(con.oid) as def from pg_constraint con join pg_class t on t.oid = con.conrelid join pg_namespace n on n.oid = t.relnamespace where con.contype = 'f' and n.nspname = $1 and t.relname = $2 order by 1`, [schema, table]);
    return r.rows.map((c) => `ALTER TABLE ${qualified(schema, table, 'pg')} ADD CONSTRAINT ${quoteIdent(c.name, 'pg')} ${c.def};`);
  }
  async preamble(db, schema) {
    const out = [];
    const en = await this.q(db, `select t.typname as name, array_agg(e.enumlabel order by e.enumsortorder) as labels from pg_type t join pg_enum e on e.enumtypid = t.oid join pg_namespace n on n.oid = t.typnamespace where n.nspname = $1 group by t.typname order by 1`, [schema]);
    for (const e of en.rows) out.push(`CREATE TYPE ${qualified(schema, e.name, 'pg')} AS ENUM (${parseArr(e.labels).map((l) => `'${l.replace(/'/g, "''")}'`).join(', ')});`);
    const seq = await this.q(db, `select c.relname as name, s.seqstart as start, s.seqincrement as inc, s.seqmin as min, s.seqmax as max, s.seqcycle as cycle, format_type(s.seqtypid, null) as type,
      exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'i') as identity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_sequence s on s.seqrelid = c.oid where n.nspname = $1 and c.relkind = 'S' order by 1`, [schema]);
    for (const s of seq.rows) if (!s.identity) out.push(`CREATE SEQUENCE IF NOT EXISTS ${qualified(schema, s.name, 'pg')} AS ${s.type} INCREMENT ${s.inc} MINVALUE ${s.min} MAXVALUE ${s.max} START ${s.start}${s.cycle ? ' CYCLE' : ''};`);
    return out;
  }
  async sequenceValues(db, schema) {
    const seq = await this.q(db, `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind = 'S' order by 1`, [schema]);
    const out = [];
    for (const s of seq.rows) {
      const r = await this.q(db, `select last_value, is_called from ${qualified(schema, s.name, 'pg')}`).catch(() => null);
      if (r?.rows[0]) out.push(`SELECT pg_catalog.setval('${qualified(schema, s.name, 'pg').replace(/'/g, "''")}', ${r.rows[0].last_value}, ${r.rows[0].is_called});`);
    }
    return out;
  }

  // ---------- queries ----------
  async client(db, session) {
    if (!session) return { client: await this.pool(db).connect(), done: (c, err) => c.release(err) };
    let s = this.sessions.get(session);
    if (s && s.db !== (db || this.cfg.database)) { s.client.release(true); this.sessions.delete(session); s = null; }
    if (!s) { s = { client: await this.pool(db).connect(), db: db || this.cfg.database }; s.client.on('error', () => { this.sessions.delete(session); }); this.sessions.set(session, s); }
    return { client: s.client, done: () => {} };
  }
  endSession(session) { const s = this.sessions.get(session); if (s) { s.client.release(true); this.sessions.delete(session); } }
  /** Run statements in one transaction. A statement with `expect` must touch exactly that many rows. */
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
  /** A transaction that takes statements one by one (imports): fn(exec) → commit, or roll everything back. */
  async bulk(db, fn) {
    const client = await this.pool(db).connect();
    let broken;
    try {
      await client.query('BEGIN');
      const out = await fn(async (sql, params) => (await client.query(sql, params || [])).rowCount);
      await client.query('COMMIT');
      return out;
    } catch (e) { await client.query('ROLLBACK').catch((x) => { broken = x; }); throw e; } finally { client.release(broken); }
  }

  async query(db, sql, params = [], { maxRows = 1000, readOnly = false, session, runId, schema } = {}) {
    const { client, done } = await this.client(db, readOnly ? null : session);
    const sess = !readOnly && session ? this.sessions.get(session) : null;
    if (runId) this.running.set(runId, { pid: client.processID, db });
    const path = schema && (!sess || sess.schema !== schema) ? `${quoteIdent(schema, 'pg')}, public` : null;
    // Closing the cursor and undoing settings happens after the answer is returned: over a slow link
    // that is one or two round trips the user does not wait for.
    const tidy = [];
    let failed;
    try {
      if (readOnly) {
        await client.query(`BEGIN TRANSACTION READ ONLY${path ? `; SET LOCAL search_path TO ${path}` : ''}`);
        tidy.push(() => client.query('ROLLBACK'));
      } else if (path) {
        await client.query(`SET search_path TO ${path}`);
        if (sess) sess.schema = schema; else tidy.push(() => client.query('RESET search_path'));
      }
      if (statementKind(sql, 'pg') === 'read') {
        const cur = client.query(new Cursor(sql, params, { rowMode: 'array' }));
        const rows = await cur.read(maxRows + 1);
        tidy.unshift(() => cur.close());
        const truncated = rows.length > maxRows;
        if (truncated) rows.length = maxRows;
        return this.shape(cur._result?.fields || [], rows, null, truncated, 'SELECT');
      }
      if (sess && /^\s*(set|reset|discard)\b/i.test(sql)) sess.schema = null; // the search path may have changed
      const r = await client.query({ text: sql, values: params, rowMode: 'array' });
      const last = Array.isArray(r) ? r[r.length - 1] : r;
      const rows = last.rows || [];
      const truncated = rows.length > maxRows;
      if (truncated) rows.length = maxRows;
      return this.shape(last.fields || [], rows, last.fields?.length ? null : last.rowCount, truncated, last.command);
    } catch (e) { failed = e; throw e; }
    finally {
      if (runId) this.running.delete(runId);
      (async () => {
        let broken;
        try { for (const f of tidy) await f(); } catch (e) { broken = e; }
        done(client, broken || (failed && !client._connected ? failed : undefined));
      })();
    }
  }
  shape(fields, rows, affected, truncated, command) {
    for (const r of rows) for (let i = 0; i < r.length; i++) r[i] = cell(r[i]);
    return {
      columns: fields.map((f) => ({ name: f.name, type: PG_TYPES[f.dataTypeID] || String(f.dataTypeID), src: f.tableID ? { oid: f.tableID, att: f.columnID } : undefined })),
      rows, affected, truncated, command,
    };
  }
  /** Which table and column each result column was read from (null for expressions). */
  async describeSource(db, columns) {
    const oids = [...new Set(columns.map((c) => c.src?.oid).filter(Boolean))];
    if (!oids.length) return columns.map(() => null);
    const r = await this.q(db, `
      select c.oid::int8 as oid, n.nspname as schema, c.relname as "table", c.relkind as kind, a.attnum as att, a.attname as "column"
      from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 where c.oid = any($1::oid[])`, [oids]);
    const by = new Map(r.rows.map((x) => [`${x.oid}.${x.att}`, { schema: x.schema, table: x.table, column: x.column, kind: x.kind === 'v' || x.kind === 'm' ? 'view' : 'table' }]));
    return columns.map((c) => (c.src ? by.get(`${c.src.oid}.${c.src.att}`) || null : null));
  }
  async cancel(runId) {
    const r = this.running.get(runId);
    if (r) await this.q(r.db, 'select pg_cancel_backend($1)', [r.pid]).catch(() => {});
  }

  /** Stream raw rows for a dump or export: every value in PostgreSQL's own text form, so it round-trips exactly. */
  async *stream(db, sql, batch = 2000, { params = [], schema } = {}) {
    const client = await this.pool(db).connect();
    let clean = false;
    try {
      if (schema) await client.query(`SET search_path TO ${quoteIdent(schema, 'pg')}, public`);
      const cur = client.query(new Cursor(sql, params, { rowMode: 'array', types: { getTypeParser: () => (v) => v } }));
      for (;;) {
        const rows = await cur.read(batch);
        const fields = cur._result?.fields || [];
        if (!rows.length) { if (fields.length) yield { rows, fields }; break; }
        yield { rows, fields };
      }
      await cur.close();
      if (schema) await client.query('RESET search_path');
      clean = true;
    } finally { client.release(!clean); } // stopped half-way: the cursor is still open, so drop the connection
  }
  /** How to write each streamed column in a file: 'num' | 'bool' | 'json' | 'bin' | 'text'. */
  fieldKinds(fields) {
    return fields.map((f) => ({ 16: 'bool', 17: 'bin', 20: 'num', 21: 'num', 23: 'num', 26: 'num', 700: 'num', 701: 'num', 1700: 'num', 114: 'json', 3802: 'json' }[f.dataTypeID] || 'text'));
  }

  // ---------- what the server is doing ----------
  async activity(db) {
    const r = await this.q(db, `
      select pid as id, usename as "user", datname as db, application_name as app, coalesce(host(client_addr), 'local') as client, state,
             case when wait_event is not null then wait_event_type || ': ' || wait_event end as wait,
             pg_blocking_pids(pid) as blocked_by, extract(epoch from now() - xact_start)::float8 as tx_secs,
             extract(epoch from now() - case when state = 'active' then query_start else state_change end)::float8 as secs, left(query, 5000) as query
      from pg_stat_activity where pid <> pg_backend_pid() and backend_type = 'client backend'
      order by state = 'active' desc, query_start nulls last`);
    return r.rows.map((x) => ({ ...x, own: x.app === 'Pelican' }));
  }
  async kill(id, { end = false } = {}) {
    const r = await this.q(null, `select ${end ? 'pg_terminate_backend' : 'pg_cancel_backend'}($1::int) as ok`, [id]);
    if (!r.rows[0].ok) throw new Error('The server did not find that session (it may have ended).');
  }

  async explain(db, sql, { analyze = false, schema } = {}) {
    const opts = analyze ? 'FORMAT JSON, ANALYZE, BUFFERS, VERBOSE' : 'FORMAT JSON, VERBOSE';
    const { client, done } = await this.client(db);
    try {
      if (schema) await client.query(`SET search_path TO ${quoteIdent(schema, 'pg')}, public`);
      const write = statementKind(sql, 'pg') === 'write';
      if (analyze && write) await client.query('BEGIN');
      const r = await client.query(`EXPLAIN (${opts}) ${sql}`);
      if (analyze && write) await client.query('ROLLBACK');
      const doc = r.rows[0]['QUERY PLAN'][0];
      const root = toNode(doc.Plan);
      if (doc['Planning Time'] != null) root.props['Planning Time'] = doc['Planning Time'] + ' ms';
      if (doc['Execution Time'] != null) root.props['Execution Time'] = doc['Execution Time'] + ' ms';
      return { kind: 'pg', plan: root, raw: doc, analyzed: analyze };
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
    finally { if (schema) await client.query('RESET search_path').catch(() => {}); done(client); }
  }

  /** Tables a statement touches, from the planner (views expand to their base tables). */
  async planTables(db, sql, { schema } = {}) {
    const client = await this.pool(db).connect();
    let r;
    try {
      if (schema) await client.query(`SET search_path TO ${quoteIdent(schema, 'pg')}, public`);
      r = await client.query(`EXPLAIN (FORMAT JSON, VERBOSE) ${sql}`);
    } finally { if (schema) await client.query('RESET search_path').catch(() => {}); client.release(); }
    const out = [];
    const walk = (p) => {
      if (p['Relation Name']) out.push({ schema: p.Schema, table: p['Relation Name'] });
      if (p['Function Name'] && p.Schema && p.Schema !== 'pg_catalog') out.push({ schema: p.Schema, table: p['Function Name'], fn: true });
      (p.Plans || []).forEach(walk);
    };
    walk(r.rows[0]['QUERY PLAN'][0].Plan);
    // a scan of a partition is a read of the partitioned table it belongs to (scope is set on that table)
    const rels = out.filter((t) => !t.fn);
    if (rels.length) {
      const roots = await this.q(db, `
        select x.s, x.t, rn.nspname as root_schema, r.relname as root
        from unnest($1::text[], $2::text[]) as x(s, t)
        join pg_namespace n on n.nspname = x.s join pg_class c on c.relnamespace = n.oid and c.relname = x.t and c.relispartition
        cross join lateral (select a.anc from ${ANCESTORS('c.oid')} a order by a.depth desc limit 1) ra
        join pg_class r on r.oid = ra.anc join pg_namespace rn on rn.oid = r.relnamespace`, [rels.map((t) => t.schema), rels.map((t) => t.table)]);
      for (const row of roots.rows) for (const t of rels) if (t.schema === row.s && t.table === row.t) { t.partition = t.table; t.schema = row.root_schema; t.table = row.root; }
    }
    const seen = new Set();
    return out.filter((t) => { const k = `${t.schema}.${t.table}.${!!t.fn}`; if (seen.has(k)) return false; seen.add(k); return true; });
  }
}

function parseArr(a) { return Array.isArray(a) ? a : String(a).replace(/^\{|\}$/g, '').split(',').map((x) => x.replace(/^"|"$/g, '')); }

function toNode(p) {
  const label = [p['Node Type'], p['Join Type'] && p['Node Type'].includes('Join') ? `(${p['Join Type']})` : '', p.Strategy && p.Strategy !== 'Plain' ? p.Strategy : ''].filter(Boolean).join(' ');
  const on = p['Relation Name'] ? `${p.Schema ? p.Schema + '.' : ''}${p['Relation Name']}${p.Alias && p.Alias !== p['Relation Name'] ? ' ' + p.Alias : ''}` : p['CTE Name'] || p['Function Name'] || '';
  const detail = [on, p['Index Name'] ? `using ${p['Index Name']}` : '', p['Hash Cond'] || p['Index Cond'] || p['Merge Cond'] || p['Join Filter'] || p.Filter || ''].filter(Boolean).join(' · ');
  const skip = new Set(['Plans', 'Node Type', 'Output']);
  const props = {};
  for (const [k, v] of Object.entries(p)) if (!skip.has(k)) props[k] = Array.isArray(v) ? v.join(', ') : v;
  return {
    label, detail, cost: p['Total Cost'], startupCost: p['Startup Cost'], rows: p['Plan Rows'], width: p['Plan Width'],
    actualRows: p['Actual Rows'], time: p['Actual Total Time'] != null ? p['Actual Total Time'] * (p['Actual Loops'] || 1) : undefined,
    loops: p['Actual Loops'], props, children: (p.Plans || []).map(toNode),
  };
}

const PG_TYPES = {
  16: 'bool', 17: 'bytea', 18: 'char', 19: 'name', 20: 'int8', 21: 'int2', 23: 'int4', 25: 'text', 26: 'oid', 114: 'json',
  142: 'xml', 700: 'float4', 701: 'float8', 790: 'money', 869: 'inet', 650: 'cidr', 829: 'macaddr', 1042: 'bpchar', 1043: 'varchar',
  1082: 'date', 1083: 'time', 1114: 'timestamp', 1184: 'timestamptz', 1186: 'interval', 1266: 'timetz', 1560: 'bit',
  1562: 'varbit', 1700: 'numeric', 2950: 'uuid', 3802: 'jsonb', 1000: 'bool[]', 1005: 'int2[]', 1007: 'int4[]', 1016: 'int8[]',
  1009: 'text[]', 1015: 'varchar[]', 1021: 'float4[]', 1022: 'float8[]', 2951: 'uuid[]', 3807: 'jsonb[]', 3614: 'tsvector',
  600: 'point', 1231: 'numeric[]', 1185: 'timestamptz[]', 1115: 'timestamp[]', 1182: 'date[]',
};

module.exports = { PgDriver };
