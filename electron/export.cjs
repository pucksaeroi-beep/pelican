'use strict';
// Export a whole table or query result to a file. Rows are streamed from the database to the disk,
// so a table of any size takes about the same memory.
const fs = require('fs');
const { buildSelect, wrapQuery } = require('./drivers/sqlbuild.cjs');
const { literal, quoteIdent, qualified, statementKind, bareStatement } = require('./lib/sqltext.cjs');
const { Out } = require('./dump.cjs');
const { writeXlsx } = require('./xlsx.cjs');

const FORMATS = {
  csv: { label: 'CSV', ext: 'csv' }, tsv: { label: 'TSV', ext: 'tsv' }, xlsx: { label: 'Excel', ext: 'xlsx' }, json: { label: 'JSON', ext: 'json' },
  ndjson: { label: 'JSON Lines', ext: 'jsonl' }, sql: { label: 'SQL INSERT', ext: 'sql' }, md: { label: 'Markdown', ext: 'md' },
};
const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const hex = (v) => '0x' + Buffer.from(v).toString('hex');
const isBin = (v) => v instanceof Uint8Array;

/** A streamed value as plain text (CSV, Markdown). */
function asText(v, kind) {
  if (v === null || v === undefined) return null;
  if (kind === 'bool') return v === true || v === 't' || v === 1 || v === '1' ? 'true' : 'false';
  if (isBin(v)) return hex(v);
  if (v instanceof Date) return v.toISOString();
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}
/** … as JSON source text. Numbers keep every digit the database has. */
function asJson(v, kind, check) {
  if (v === null || v === undefined) return 'null';
  if (kind === 'bool') return asText(v, kind);
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'null';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return String(v);
  if (kind === 'num' && NUMBER.test(v)) return String(v);
  if (kind === 'json' && typeof v === 'string') { if (!check) return v; try { JSON.parse(v); return v; } catch { /* text that only claims to be JSON */ } }
  if (isBin(v)) return JSON.stringify(hex(v));
  return JSON.stringify(v instanceof Date ? v.toISOString() : v);
}
/** … as an Excel cell: a number where Excel can hold it exactly, else text. */
function asCell(v, kind) {
  if (v === null || v === undefined || typeof v === 'number') return v ?? null;
  if (kind === 'bool') return asText(v, kind) === 'true';
  if (typeof v === 'boolean') return v;
  if ((kind === 'num' || typeof v === 'bigint') && NUMBER.test(String(v)) && String(v).replace(/^-|\.|e.*$/gi, '').length <= 15) return Number(v);
  return asText(v, kind);
}

// ---------------- where the rows come from ----------------
/** Yields { columns: [{ name }], kinds, rows } — or { docs } for MongoDB when the format keeps whole documents. */
async function* read(driver, o) {
  if (o.loaded) { // the rows of a grid, as they are on screen
    const kinds = o.loaded.columns.map((c) => (/^(int|smallint|bigint|tinyint|mediumint|serial|bigserial|numeric|decimal|float|double|real|decfloat|oid|number)/i.test(c.type || '') ? 'num' : /^jsonb?$|object|array/i.test(c.type || '') ? 'json' : null));
    yield { columns: o.loaded.columns, kinds, rows: o.loaded.rows };
    return;
  }
  if (driver.dialect === 'mongo') { yield* readMongo(driver, o); return; }
  const d = driver.dialect;
  let q;
  if (o.sql) {
    if (statementKind(o.sql, d) !== 'read') throw new Error('Only the result of a query that reads can be exported.');
    q = o.where || o.filters?.length || o.order?.length ? wrapQuery({ dialect: d, sql: o.sql, where: o.where, filters: o.filters, order: o.order }) : { sql: bareStatement(o.sql), params: [] };
  } else q = buildSelect({ dialect: d, schema: o.schema, table: o.table, where: o.where, filters: o.filters, order: o.order, limit: null });
  let columns; let kinds;
  for await (const c of driver.stream(o.db, q.sql, 2000, { params: q.params, schema: o.sql ? o.schema : undefined })) {
    if (!columns) { columns = c.fields.map((f) => ({ name: f.name })); kinds = driver.fieldKinds?.(c.fields) || columns.map(() => null); }
    yield { columns, kinds, rows: c.rows };
  }
}
async function* readMongo(driver, o) {
  const { EJSON } = require('mongodb').BSON;
  const whole = o.format === 'json' || o.format === 'ndjson';
  const src = o.sql ? driver.streamText(o.sql, o.schema) : driver.stream(null, o.table, 1000, o.schema, { filter: o.filterDoc, sort: o.sortDoc });
  const plain = (v) => (v === undefined || v === null ? null : v._bsontype === 'ObjectId' ? v.toHexString() : v instanceof Date ? v.toISOString() : typeof v === 'object' ? (/^(Long|Decimal128|Double|Int32|UUID)$/.test(v._bsontype) ? v.toString() : EJSON.stringify(v, { relaxed: true })) : v);
  let columns = null; let known; let skipped = 0;
  // a file with columns needs them all up front: take them from the first documents
  let first = [];
  const flat = (docs) => docs.map((d) => { for (const k of Object.keys(d)) if (!known.has(k)) skipped++; return columns.map((c) => plain(d[c.name])); });
  const begin = () => { const keys = new Set(['_id']); for (const d of first) for (const k of Object.keys(d)) keys.add(k); known = keys; columns = [...keys].map((name) => ({ name })); };
  for await (const c of src) {
    if (whole) { yield { docs: c.docs.map((d) => EJSON.stringify(d, { relaxed: true })) }; continue; }
    if (!columns) { first.push(...c.docs); if (first.length < 5000) continue; begin(); yield { columns, kinds: [], rows: flat(first) }; first = []; continue; }
    yield { columns, kinds: [], rows: flat(c.docs) };
  }
  if (!whole && !columns) { begin(); yield { columns, kinds: [], rows: flat(first) }; }
  if (skipped) o.notes.push(`${skipped.toLocaleString('en-US')} values of fields that do not appear in the first 5,000 documents were left out. JSON keeps everything.`);
}

// ---------------- formats: { columns, kinds, rows } → text ----------------
async function* csv(chunks, { header = true, delimiter = ',', nullText = '', bom = false } = {}) {
  const need = new RegExp(`["\\n\\r${delimiter === '\t' ? '\\t' : '\\' + delimiter}]|^\\s|\\s$`);
  const q = (s) => (need.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
  let started = false;
  for await (const { columns, kinds, rows } of chunks) {
    let s = '';
    if (!started) { started = true; if (bom) s += '﻿'; if (header) s += columns.map((c) => q(c.name)).join(delimiter) + '\r\n'; }
    for (const r of rows) { for (let i = 0; i < r.length; i++) { const t = asText(r[i], kinds[i]); s += (i ? delimiter : '') + (t === null ? nullText : t === '' && nullText === '' ? '""' : q(t)); } s += '\r\n'; }
    yield s;
  }
}
async function* json(chunks, { lines = false, check = false } = {}) {
  let n = 0;
  if (!lines) yield '[';
  for await (const c of chunks) {
    let keys;
    const items = c.docs || c.rows.map((r) => { keys ||= c.columns.map((x) => JSON.stringify(x.name) + ':'); return '{' + r.map((v, i) => keys[i] + asJson(v, c.kinds[i], check)).join(',') + '}'; });
    if (!items.length) continue;
    yield lines ? items.join('\n') + '\n' : (n ? ',\n' : '\n') + items.join(',\n');
    n += items.length;
  }
  if (!lines) yield n ? '\n]\n' : ']\n';
}
async function* sql(chunks, { dialect, table, batch = 500 }) {
  for await (const { columns, rows } of chunks) {
    const head = `INSERT INTO ${table} (${columns.map((c) => quoteIdent(c.name, dialect)).join(', ')}) VALUES\n`;
    for (let i = 0; i < rows.length; i += batch) yield head + rows.slice(i, i + batch).map((r) => '(' + r.map((v) => literal(v, dialect)).join(', ') + ')').join(',\n') + ';\n';
  }
}
async function* md(chunks) {
  const cell = (s) => (s === null ? 'NULL' : s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' '));
  let started = false;
  for await (const { columns, kinds, rows } of chunks) {
    let s = '';
    if (!started) { started = true; s = `| ${columns.map((c) => cell(c.name)).join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |\n`; }
    for (const r of rows) s += `| ${r.map((v, i) => cell(asText(v, kinds[i]))).join(' | ')} |\n`;
    yield s;
  }
}
async function* cells(chunks) { for await (const { columns, kinds, rows } of chunks) yield { columns, rows: rows.map((r) => r.map((v, i) => asCell(v, kinds[i]))) }; }

/**
 * o: { db, schema, table | sql, where, filters, order, format, out, header, delimiter, nullText, bom, gzip }
 * MongoDB: filterDoc / sortDoc instead of where / filters / order.
 */
async function runExport({ driver }, o, progress = () => {}, signal) {
  if (!FORMATS[o.format]) throw new Error(`Unknown format: ${o.format}`);
  if (o.format === 'sql' && driver.dialect === 'mongo') throw new Error('Documents cannot be written as INSERT statements. Use JSON.');
  const t0 = Date.now();
  let rows = 0; let last = 0; let bytes = 0;
  const job = { ...o, notes: [] };
  const source = (async function* () {
    for await (const c of read(driver, job)) {
      if (signal?.aborted) throw new Error('Export cancelled');
      yield c;
      rows += (c.docs || c.rows).length;
      if (Date.now() - last > 120) { last = Date.now(); progress({ rows, bytes }); }
    }
  })();
  const name = o.table || 'query_result';
  try {
    if (o.format === 'xlsx') await writeXlsx(o.out, cells(source), { sheet: name, header: o.header !== false });
    else {
      const text = o.format === 'csv' || o.format === 'tsv' ? csv(source, { ...o, delimiter: o.format === 'tsv' ? '\t' : o.delimiter || ',' })
        : o.format === 'md' ? md(source)
          : o.format === 'sql' ? sql(source, { dialect: driver.dialect, table: o.table ? qualified(o.schema, o.table, driver.dialect) : quoteIdent(name, driver.dialect) })
            : json(source, { lines: o.format === 'ndjson', check: driver.dialect === 'sqlite' || !!o.loaded });
      const out = new Out(o.out, o.gzip);
      try { for await (const s of text) { await out.write(s); bytes = out.bytes; } } finally { await out.end(); }
    }
  } catch (e) {
    fs.rmSync(o.out, { force: true }); // half a file looks like a whole one
    throw e;
  }
  progress({ rows, bytes });
  return { out: o.out, rows, bytes: fs.statSync(o.out).size, ms: Date.now() - t0, notes: job.notes };
}

module.exports = { runExport, FORMATS, asText, asJson, asCell };
