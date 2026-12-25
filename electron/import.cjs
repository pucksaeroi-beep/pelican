'use strict';
// Import CSV / TSV, JSON, JSON Lines and Excel files into a table: a new one (column types are guessed from the
// data) or an existing one. All rows go in one transaction, so a bad row leaves the table as it was.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { quoteIdent, qualified, placeholder } = require('./lib/sqltext.cjs');
const { category, targetType, createTableSql, MAX_PARAMS, MAX_ROWS } = require('./transfer.cjs');
const { readXlsx } = require('./xlsx.cjs');

const SAMPLE = 2000; // rows looked at to guess types

// ---------------- reading files ----------------
/** RFC 4180-style parser that takes text in pieces. push() returns the rows completed by that piece. */
class CsvParser {
  constructor(delimiter = ',') { this.d = delimiter; this.row = []; this.cell = ''; this.quoted = false; this.wasQuoted = false; this.prevQuote = false; this.cr = false; }
  push(text) {
    const { d } = this;
    const out = [];
    const n = text.length;
    let i = 0;
    const endCell = () => { this.row.push(this.cell === '' && !this.wasQuoted ? null : this.cell); this.cell = ''; this.wasQuoted = false; };
    const endRow = () => { endCell(); if (this.row.length > 1 || this.row[0] !== null) out.push(this.row); this.row = []; };
    while (i < n) {
      if (this.quoted) {
        if (this.prevQuote) { // the character after a quote decides: "" is a quote, anything else ends the quoted part
          this.prevQuote = false;
          if (text[i] === '"') { this.cell += '"'; i++; continue; }
          this.quoted = false;
          continue;
        }
        const e = text.indexOf('"', i);
        if (e < 0) { this.cell += text.slice(i); break; }
        this.cell += text.slice(i, e);
        this.prevQuote = true;
        i = e + 1;
        continue;
      }
      const c = text[i];
      if (this.cr) { this.cr = false; if (c === '\n') { i++; continue; } }
      if (c === '"' && this.cell === '') { this.quoted = this.wasQuoted = true; i++; continue; }
      if (c === d) { endCell(); i++; continue; }
      if (c === '\n') { endRow(); i++; continue; }
      if (c === '\r') { endRow(); this.cr = true; i++; continue; }
      let j = i + 1; // plain text up to the next character that means something
      while (j < n) { const x = text.charCodeAt(j); if (x === 10 || x === 13 || text[j] === d) break; j++; }
      this.cell += text.slice(i, j);
      i = j;
    }
    return out;
  }
  end() {
    this.quoted = this.prevQuote = false;
    const rows = this.cell !== '' || this.row.length || this.wasQuoted ? this.push('\n') : [];
    return rows;
  }
}

function guessEncoding(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'utf-8';
  if (buf[0] === 0xff && buf[1] === 0xfe) return 'utf-16le';
  if (buf[0] === 0xfe && buf[1] === 0xff) return 'utf-16be';
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf, { stream: true }); return 'utf-8'; } catch { /* some 8-bit encoding */ }
  let thai = 0; let high = 0;
  for (const b of buf) if (b > 0x7f) { high++; if (b >= 0xa1 && b <= 0xfb) thai++; }
  return thai / high > 0.95 ? 'windows-874' : 'windows-1252';
}
/** The delimiter that splits the first lines into the same number (> 1) of columns most often. */
function guessDelimiter(text) {
  let best = ','; let score = 0;
  for (const d of [',', '\t', ';', '|']) {
    const p = new CsvParser(d);
    const rows = p.push(text).slice(0, 50);
    if (!rows.length) continue;
    const w = rows[0].length;
    const s = w > 1 ? (rows.filter((r) => r.length === w).length / rows.length) * Math.min(w, 20) : 0;
    if (s > score) { score = s; best = d; }
  }
  return best;
}
const formatOf = (file) => { const f = file.toLowerCase().replace(/\.gz$/, ''); return /\.xlsx$/.test(f) ? 'xlsx' : /\.(jsonl|ndjson)$/.test(f) ? 'ndjson' : /\.json$/.test(f) ? 'json' : 'csv'; };
function openText(file, encoding) {
  const raw = fs.createReadStream(file, { highWaterMark: 1 << 18 });
  const src = /\.gz$/i.test(file) ? raw.pipe(zlib.createGunzip()) : raw;
  if (src !== raw) raw.on('error', (e) => src.destroy(e));
  const dec = new TextDecoder(encoding);
  return (async function* () { for await (const b of src) yield dec.decode(b, { stream: true }); const t = dec.decode(); if (t) yield t; })();
}
async function head(file, bytes = 1 << 18) {
  if (!/\.gz$/i.test(file)) { const fd = fs.openSync(file, 'r'); try { const b = Buffer.alloc(Math.min(bytes, fs.fstatSync(fd).size)); fs.readSync(fd, b, 0, b.length, 0); return b; } finally { fs.closeSync(fd); } }
  const out = [];
  let n = 0;
  for await (const b of fs.createReadStream(file).pipe(zlib.createGunzip())) { out.push(b); n += b.length; if (n >= bytes) break; }
  return Buffer.concat(out);
}

/** Objects → rows: columns are the keys in order of first appearance. */
const flatJson = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v ?? null);

/**
 * Reads a file. Returns { format, encoding, delimiter, sheets, columns, rows() } where rows() yields batches of rows.
 * opts: { format, encoding, delimiter, header, sheet } — anything missing is guessed.
 */
async function openFile(file, opts = {}) {
  const format = opts.format || formatOf(file);
  const headerOf = (first) => (opts.header === false ? null : first);
  const names = (first, width) => { const seen = new Map(); return Array.from({ length: width }, (_, i) => { let n = String(first?.[i] ?? '').trim() || `column_${i + 1}`; const k = seen.get(n) || 0; seen.set(n, k + 1); if (k) n += `_${k + 1}`; return n; }); };
  if (format === 'xlsx') {
    const x = readXlsx(file);
    const sheet = Math.max(0, x.sheets.indexOf(opts.sheet));
    const all = [...x.rows(sheet)];
    while (all.length && !all[0].some((v) => v !== null)) all.shift();
    const first = headerOf(all[0]);
    const width = all.slice(0, SAMPLE).reduce((m, r) => Math.max(m, r.length), 0);
    const body = (first ? all.slice(1) : all).filter((r) => r.some((v) => v !== null));
    return { format, sheets: x.sheets, sheet: x.sheets[sheet], columns: names(first, width), total: body.length, rows: async function* () { for (let i = 0; i < body.length; i += 1000) yield body.slice(i, i + 1000); } };
  }
  const start = await head(file);
  const encoding = opts.encoding || guessEncoding(start);
  if (format === 'csv') {
    const sample = new TextDecoder(encoding).decode(start, { stream: true });
    const delimiter = opts.delimiter || guessDelimiter(sample);
    const p = new CsvParser(delimiter);
    const firstRows = p.push(sample).concat(start.length < (1 << 18) ? p.end() : []);
    const first = headerOf(firstRows[0]);
    const width = firstRows.slice(0, SAMPLE).reduce((m, r) => Math.max(m, r.length), 0);
    return { format, encoding, delimiter, columns: names(first, width), rows: async function* () {
      const q = new CsvParser(delimiter);
      let skip = first ? 1 : 0;
      const cut = (rows) => { if (skip && rows.length) { rows.shift(); skip = 0; } return rows; };
      for await (const t of openText(file, encoding)) { const rows = cut(q.push(t)); if (rows.length) yield rows; }
      const rest = cut(q.end());
      if (rest.length) yield rest;
    } };
  }
  // JSON: keys can appear in any object, so the columns come from a first pass over the file
  const objects = async function* () {
    if (format === 'ndjson') {
      let buf = '';
      for await (const t of openText(file, encoding)) {
        const lines = (buf + t).split('\n');
        buf = lines.pop();
        const out = lines.filter((l) => l.trim()).map((l) => JSON.parse(l));
        if (out.length) yield out;
      }
      if (buf.trim()) yield [JSON.parse(buf)];
      return;
    }
    let text = '';
    for await (const t of openText(file, encoding)) { text += t; if (text.length > 4e8) throw new Error('This JSON file is too big to read at once. JSON Lines (one object per line) has no size limit.'); }
    let v = JSON.parse(text);
    if (!Array.isArray(v)) v = v && typeof v === 'object' ? Object.values(v).find((x) => Array.isArray(x) && x.length && typeof x[0] === 'object') || [v] : [v]; // { "rows": [...] }
    for (let i = 0; i < v.length; i += 1000) yield v.slice(i, i + 1000);
  };
  const keys = new Map();
  let total = 0;
  for await (const list of objects()) for (const o of list) { total++; for (const k of Object.keys(o && typeof o === 'object' ? o : { value: 0 })) if (!keys.has(k)) keys.set(k, keys.size); }
  const cols = [...keys.keys()];
  return { format, encoding, columns: cols, total, rows: async function* () { for await (const list of objects()) yield list.map((o) => (o && typeof o === 'object' ? cols.map((k) => flatJson(o[k])) : [flatJson(o)])); } };
}

// ---------------- types ----------------
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/;
const SLASH = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ ,]+(\d{1,2}:\d{2}(?::\d{2})?))?$/;
const INT = /^-?(0|[1-9]\d{0,17})$/;
const DEC = /^-?(0|[1-9]\d*)\.\d+$/;
const GROUPED = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/;

/** What a column holds, from its values: { cat, … } as transfer.cjs uses, plus `order` for 31/12/2025-style dates. */
function guessType(values) {
  const v = values.filter((x) => x !== null && x !== '');
  if (!v.length) return { cat: 'text' };
  const all = (f) => v.every(f);
  if (all((x) => typeof x === 'boolean' || /^(true|false)$/i.test(x))) return { cat: 'bool' };
  if (all((x) => (typeof x === 'number' ? Number.isInteger(x) : INT.test(x)))) return { cat: 'int', size: v.some((x) => Math.abs(Number(x)) > 2147483647) ? 8 : 4 };
  if (all((x) => typeof x === 'number' || INT.test(x) || DEC.test(x) || GROUPED.test(x))) return { cat: 'dec', p: null, s: 0 };
  const s = v.map(String);
  if (s.every((x) => DATE.test(x))) return { cat: 'date' };
  if (s.every((x) => DATE.test(x) || STAMP.test(x))) return { cat: s.some((x) => /(Z|[+-]\d{2}(:?\d{2})?)$/.test(x) && !DATE.test(x)) ? 'tstz' : 'ts' };
  const parts = s.map((x) => SLASH.exec(x));
  if (parts.every(Boolean)) {
    const dmy = parts.every((m) => +m[2] <= 12 && +m[1] <= 31); const mdy = parts.every((m) => +m[1] <= 12 && +m[2] <= 31);
    if (dmy || mdy) return { cat: parts.some((m) => m[4]) ? 'ts' : 'date', order: dmy ? 'dmy' : 'mdy' }; // both possible: day first
  }
  if (s.every((x) => /^[{[]/.test(x) && (() => { try { JSON.parse(x); return true; } catch { return false; } })())) return { cat: 'json' };
  if (s.every((x) => /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(x))) return { cat: 'uuid' };
  const max = s.reduce((m, x) => Math.max(m, x.length), 0);
  return max > 255 ? { cat: 'text' } : { cat: 'varchar', len: max <= 50 ? 100 : 255 };
}

/** A value from the file → something the column takes. */
function toColumn(v, c, dialect, emptyNull) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '' && (emptyNull || !['text', 'varchar', 'char', 'any'].includes(c.cat))) return null;
    if (/^(int|dec|float|double)$/.test(c.cat)) return GROUPED.test(t) ? t.replace(/,/g, '') : t;
    if (c.cat === 'bool') { const b = /^(t|true|1|y|yes|on)$/i.test(t) ? true : /^(f|false|0|n|no|off)$/i.test(t) ? false : null; if (b === null) throw new Error(`“${t}” is not true or false.`); v = b; }
    else if (c.cat === 'date' || c.cat === 'ts' || c.cat === 'tstz') {
      const m = SLASH.exec(t);
      if (m) { const [d, mo] = c.order === 'mdy' ? [m[2], m[1]] : [m[1], m[2]]; return `${m[3]}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}${m[4] ? ' ' + (m[4].length < 5 ? '0' : '') + m[4] : ''}`; }
      if (c.cat === 'tstz' && dialect !== 'pg' && /(Z|[+-]\d{2}(:?\d{2})?)$/.test(t) && STAMP.test(t)) { const d = new Date(t.replace(' ', 'T')); if (!Number.isNaN(+d)) return d.toISOString().replace('T', ' ').replace('Z', ''); }
      return dialect === 'mysql' || dialect === 'db2' ? t.replace('T', ' ').replace(/Z$/, '') : t;
    }
  }
  if (typeof v === 'boolean') return c.cat === 'bool' ? (dialect === 'pg' || dialect === 'db2' ? v : v ? 1 : 0) : /^(int|dec|float|double)$/.test(c.cat) ? (v ? 1 : 0) : String(v);
  if (typeof v === 'number' && !/^(int|dec|float|double|any)$/.test(c.cat)) return c.cat === 'bool' ? toColumn(String(v), c, dialect) : String(v);
  return v;
}

// ---------------- preview and run ----------------
/** What the dialog shows: guessed settings, the first rows and a type for every column. */
async function preview(file, opts = {}) {
  const f = await openFile(file, opts);
  const rows = [];
  for await (const b of f.rows()) { rows.push(...b); if (rows.length >= SAMPLE) break; }
  if (!rows.length && !f.columns.length) throw new Error('The file is empty.');
  return {
    file, name: path.basename(file), bytes: fs.statSync(file).size, format: f.format, encoding: f.encoding, delimiter: f.delimiter, sheets: f.sheets, sheet: f.sheet, header: opts.header !== false, total: f.total ?? null,
    columns: f.columns.map((name, i) => ({ name, type: guessType(rows.slice(0, SAMPLE).map((r) => r[i] ?? null)) })), rows: rows.slice(0, 50).map((r) => f.columns.map((_, i) => r[i] ?? null)),
  };
}

/**
 * o: { file, opts, target: { db, schema, table }, create, columns: [{ from, to, type: { cat … } , pk }], mode: 'append' | 'truncate', emptyNull }
 * `from` is the position in the file; columns that are left out are not imported.
 */
async function runImport({ driver }, o, progress = () => {}, signal) {
  const d = driver.dialect;
  if (d === 'mongo') return importMongo(driver, o, progress, signal);
  const { db, schema, table } = o.target;
  const cols = o.columns.filter((c) => c.to);
  if (!cols.length) throw new Error('Pick at least one column to import.');
  const t0 = Date.now();
  const name = qualified(schema, table, d);
  if (o.create) {
    const defs = cols.map((c) => ({ name: c.to, to: c.to, type: '', nullable: !c.pk, pk: !!c.pk, c: c.type, identity: false }));
    await driver.query(db, createTableSql({ src: 'file', dst: d, schema, table, cols: defs, keepDefaults: false }), []);
  } else {
    const have = await driver.columns(db, schema, table);
    for (const c of cols) { const h = have.find((x) => x.name === c.to); if (!h) throw new Error(`${table} has no column “${c.to}”.`); c.type = { order: c.type?.order, ...category(h, d) }; }
  }
  const f = await openFile(o.file, o.opts);
  const per = Math.max(1, Math.min(MAX_ROWS[d], Math.floor(MAX_PARAMS[d] / cols.length)));
  const intoSql = `INSERT INTO ${name} (${cols.map((c) => quoteIdent(c.to, d)).join(', ')}) VALUES `;
  const tuples = new Map();
  const values = (n) => { // the same text for every full batch, so the database can reuse the statement
    if (!tuples.has(n)) { let i = 0; tuples.set(n, intoSql + Array.from({ length: n }, () => '(' + cols.map(() => placeholder(d, ++i)).join(', ') + ')').join(', ')); }
    return tuples.get(n);
  };
  let rows = 0; let last = 0;
  const params = (batch) => batch.flatMap((r, k) => cols.map((c) => { try { return toColumn(r[c.from], c.type, d, o.emptyNull !== false); } catch (e) { throw rowError(rows + k + 1, `${c.to}: ${e.message}`); } }));
  try {
    await driver.bulk(db, async (exec) => {
      if (!o.create && o.mode === 'truncate') await exec(`DELETE FROM ${name}`);
      let buf = [];
      const flush = async () => {
        const p = params(buf);
        try { await exec(values(buf.length), p); } catch (e) { e.batch = buf; throw e; }
        rows += buf.length;
        buf = [];
        if (Date.now() - last > 120) { last = Date.now(); progress({ rows, total: f.total ?? null }); }
      };
      for await (const chunk of f.rows()) {
        for (const r of chunk) { buf.push(r); if (buf.length >= per) await flush(); }
        if (signal?.aborted) throw new Error('Import cancelled. Nothing was imported.');
      }
      if (buf.length) await flush();
    });
  } catch (e) {
    if (o.create) await driver.query(db, `DROP TABLE ${name}`, []).catch(() => {}); // the empty table made above
    if (e.batch) throw await findRow(driver, db, e, rows, { one: values(1), params: (r) => { const p = cols.map((c) => toColumn(r[c.from], c.type, d, o.emptyNull !== false)); return p; }, recreate: o.create });
    throw e;
  }
  progress({ rows, total: rows });
  return { rows, ms: Date.now() - t0, created: !!o.create };
}
const rowError = (n, msg) => new Error(`Row ${n.toLocaleString('en-US')}: ${msg} Nothing was imported.`);
/** The batch failed somewhere: try its rows one at a time (and undo them) to name the row that does not fit. */
async function findRow(driver, db, e, before, { one, params, recreate }) {
  const plain = new Error(`Between rows ${(before + 1).toLocaleString('en-US')} and ${(before + e.batch.length).toLocaleString('en-US')}: ${e.message}. Nothing was imported.`);
  if (recreate) return plain;
  let found = plain;
  await driver.bulk(db, async (exec) => {
    for (let i = 0; i < e.batch.length; i++) { try { await exec(one, params(e.batch[i])); } catch (x) { found = rowError(before + i + 1, x.message.replace(/\.?$/, '.')); break; } }
    throw new Error('undo');
  }).catch(() => {});
  return found;
}

async function importMongo(driver, o, progress, signal) {
  const { EJSON } = require('mongodb').BSON;
  const t0 = Date.now();
  const coll = driver.client.db(o.target.schema).collection(o.target.table);
  const f = await openFile(o.file, o.opts);
  const cols = o.columns.filter((c) => c.to);
  const val = (v, c) => {
    const x = toColumn(v, c.type, 'mongo', o.emptyNull !== false);
    if (x === null) return null;
    if (/^(int|dec|double|float)$/.test(c.type.cat)) return Number(x);
    if (c.type.cat === 'bool') return !!x;
    if (/^(date|ts|tstz)$/.test(c.type.cat)) { const d = new Date(String(x).replace(' ', 'T') + (/(Z|[+-]\d{2}:?\d{2})$/.test(x) || c.type.cat === 'date' ? '' : 'Z')); return Number.isNaN(+d) ? x : d; }
    if (c.type.cat === 'json' || (typeof x === 'string' && /^\s*[[{]/.test(x))) { try { return EJSON.parse(x); } catch { return x; } }
    return x;
  };
  if (o.mode === 'truncate') await coll.deleteMany({});
  let rows = 0;
  for await (const chunk of f.rows()) {
    if (signal?.aborted) throw new Error(`Import cancelled after ${rows.toLocaleString('en-US')} documents.`);
    await coll.insertMany(chunk.map((r) => Object.fromEntries(cols.map((c) => [c.to, val(r[c.from], c)]).filter(([, v]) => v !== null))));
    rows += chunk.length;
    progress({ rows, total: f.total ?? null });
  }
  return { rows, ms: Date.now() - t0, created: false };
}

module.exports = { preview, runImport, CsvParser, guessType, guessDelimiter, guessEncoding, toColumn, targetType };
