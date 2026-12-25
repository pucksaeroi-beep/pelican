'use strict';
// Compare the structure of two schemas (for example development and production): tables, columns, indexes and
// foreign keys. Between databases of the same kind it also writes the statements that make B look like A.
const { quoteIdent, qualified, bareStatement } = require('./lib/sqltext.cjs');
const { parallel } = require('./drivers/catalog.cjs');
const { category, createTableSql, keySql, viewBody, renameSchema } = require('./transfer.cjs');

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const isAuto = (c, d) => (d === 'pg' ? c.ident === 'a' || c.ident === 'd' || /^nextval\(/i.test(String(c.default || '')) : d === 'mysql' ? /auto_increment/i.test(c.extra || '') : !!c.ident);

async function collect({ driver, db, schema }, onTable) {
  const [objects, keys] = await Promise.all([driver.objects(db, schema), driver.relations(db, schema).catch(() => [])]);
  const list = await parallel(objects, 5, async (o) => {
    const [columns, indexes, ddl] = await Promise.all([
      driver.columns(db, schema, o.name), o.kind === 'view' ? [] : driver.indexes(db, schema, o.name).catch(() => []),
      o.kind === 'view' ? driver.ddl(db, schema, o.name).catch(() => '') : null]);
    onTable();
    return { name: o.name, kind: o.kind, columns, indexes, ddl, keys: keys.filter((k) => k.schema === schema && k.table === o.name) };
  });
  return new Map(list.map((t) => [t.name.toLowerCase(), t]));
}

/** Defaults without the schema name in them: nextval('dev.t_id_seq') is the same thing in another schema. */
const plainDefault = (c, schema) => (c.default == null ? null : String(c.default).split(`${schema}.`).join('').split(`"${schema}".`).join(''));
const indexSig = (ix) => `${ix.unique ? 'unique ' : ''}(${String(ix.columns).toLowerCase().replace(/\s+/g, ' ')})`;
const keySig = (k) => `(${k.columns.join(', ')}) → ${k.ref_table}(${k.ref_columns.join(', ')})`.toLowerCase();
const typeSig = (col, d, exact) => { if (exact) return String(col.type).toLowerCase(); const { cat, len, p, s } = category(col, d); return [cat === 'char' || cat === 'text' ? 'varchar' : cat === 'json' || cat === 'uuid' ? 'varchar' : cat, cat === 'dec' ? `${p},${s}` : ''].join(':') + (len && false ? len : ''); };

/** a, b: { driver, db, schema }. Returns { tables: [{ name, kind, status, changes, sql }], summary, engine: same engine? } */
async function compareSchemas(a, b, progress = () => {}) {
  const da = a.driver.dialect; const d = b.driver.dialect;
  if (da === 'mongo' || d === 'mongo') throw new Error('MongoDB collections have no fixed structure to compare.');
  const engine = da === d;
  let done = 0;
  const tick = () => progress({ done: ++done });
  const [A, B] = await Promise.all([collect(a, tick), collect(b, tick)]);
  const q = (n) => quoteIdent(n, d);
  const tables = [];
  const addKeys = []; // after every table exists
  for (const key of [...new Set([...A.keys(), ...B.keys()])].sort()) {
    const x = A.get(key); const y = B.get(key);
    const t = { name: (x || y).name, kind: (x || y).kind, status: 'same', changes: [], sql: [] };
    const full = qualified(b.schema, (y || x).name, d);
    const say = (what, text, sql) => { t.changes.push({ what, text }); if (engine && sql) t.sql.push(...[].concat(sql)); };
    tables.push(t);
    if (!y) {
      t.status = 'only-a';
      if (t.kind === 'view') { const body = viewBody(x.ddl || '', d); say('view', 'View is missing in B', body ? `CREATE VIEW ${full} AS ${renameSchema(body, a.schema, b.schema, d)}` : null); continue; }
      const cols = x.columns.map((c) => ({ ...c, to: c.name, c: category(c, da), identity: isAuto(c, da) }));
      const refs = x.keys.map((k) => ({ ...k, ref_schema: k.ref_schema === a.schema ? b.schema : k.ref_schema }));
      say('table', `Table is missing in B (${x.columns.length} columns)`, [createTableSql({ src: da, dst: d, schema: b.schema, table: x.name, cols, keys: d === 'sqlite' ? refs : [] }), ...x.indexes.filter((ix) => !ix.primary).map((ix) => indexSql(ix, full, a, b, d))]);
      if (d !== 'sqlite') addKeys.push(...refs.map((k) => ({ t, sql: `ALTER TABLE ${full} ADD CONSTRAINT ${q(k.name)} ${keySql(k, d)}` })));
      continue;
    }
    if (!x) { t.status = 'only-b'; say(t.kind, `${t.kind === 'view' ? 'View' : 'Table'} is only in B`, `-- DROP ${t.kind === 'view' ? 'VIEW' : 'TABLE'} ${full}`); continue; }
    if (x.kind !== y.kind) { say('kind', `${x.kind} in A, ${y.kind} in B`); t.status = 'changed'; continue; }
    // columns
    const inB = new Map(y.columns.map((c) => [c.name.toLowerCase(), c]));
    for (const c of x.columns) {
      const e = inB.get(c.name.toLowerCase());
      inB.delete(c.name.toLowerCase());
      const def = engine && c.default != null && !isAuto(c, d) ? ` DEFAULT ${d === 'mysql' && !/DEFAULT_GENERATED/i.test(c.extra || '') ? `'${String(c.default).replace(/'/g, "''")}'` : c.default}` : '';
      if (!e) { say('column', `+ ${c.name} ${c.type}${c.nullable ? '' : ' NOT NULL'}`, `ALTER TABLE ${full} ADD COLUMN ${q(c.name)} ${c.type}${def}${c.nullable ? '' : ' NOT NULL'}`); continue; }
      const type = typeSig(c, da, engine) !== typeSig(e, d, engine);
      const nul = !!c.nullable !== !!e.nullable && !(c.pk && e.pk);
      const dflt = engine && t.kind !== 'view' && plainDefault(c, a.schema) !== plainDefault(e, b.schema);
      const col = `ALTER TABLE ${full} ALTER COLUMN ${q(e.name)}`;
      const modify = `ALTER TABLE ${full} MODIFY COLUMN ${q(e.name)} ${c.type}${c.nullable ? ' NULL' : ' NOT NULL'}${def}${isAuto(c, d) ? ' AUTO_INCREMENT' : ''}`;
      const rebuild = `-- SQLite cannot change the column ${e.name} in place: create a new table, copy the rows, then rename it`;
      const by = (pg, db2) => (d === 'pg' ? pg : d === 'mysql' ? modify : d === 'db2' ? db2 : rebuild);
      if (type) say('type', `${c.name}: ${e.type} → ${c.type}`, by(`${col} TYPE ${c.type} USING ${q(e.name)}::${c.type}`, `${col} SET DATA TYPE ${c.type}`));
      if (nul) say('null', `${c.name}: ${c.nullable ? 'NOT NULL → nullable' : 'nullable → NOT NULL'}`, d === 'mysql' && type ? null : by(`${col} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`, `${col} ${c.nullable ? 'DROP' : 'SET'} NOT NULL`));
      if (dflt) say('default', `${c.name}: default ${e.default ?? 'none'} → ${c.default ?? 'none'}`, d === 'mysql' && (type || nul) ? null : isAuto(c, d) || isAuto(e, d) ? `-- ${e.name}: one side fills this column in by itself (identity / serial), check it by hand` : by(`${col} ${c.default == null ? 'DROP DEFAULT' : `SET DEFAULT ${c.default}`}`, `${col} ${c.default == null ? 'DROP DEFAULT' : `SET DEFAULT ${c.default}`}`));
    }
    for (const e of inB.values()) say('column', `− ${e.name} ${e.type} (only in B)`, `-- ALTER TABLE ${full} DROP COLUMN ${q(e.name)}`);
    if (t.kind === 'view') {
      const norm = (v, s) => renameSchema(viewBody(v || '', d) || '', s, '§', d).replace(/\s+/g, ' ');
      if (engine && !t.changes.length && norm(x.ddl, a.schema) !== norm(y.ddl, b.schema)) say('view', 'The definition of the view is different');
      if (t.changes.length) { const body = viewBody(x.ddl || '', d); t.sql = engine && body ? [`DROP VIEW ${full}`, `CREATE VIEW ${full} AS ${renameSchema(body, a.schema, b.schema, d)}`] : []; }
    } else {
      // primary key
      const pk = (s) => s.columns.filter((c) => c.pk).map((c) => c.name.toLowerCase()).join(', ');
      if (pk(x) !== pk(y)) say('key', `Primary key: (${pk(y) || 'none'}) → (${pk(x) || 'none'})`, `-- the primary key is different: (${pk(y) || 'none'}) in B, (${pk(x) || 'none'}) in A`);
      // indexes and keys are matched by what they cover; names often differ between servers
      const ixB = new Map(y.indexes.filter((i) => !i.primary).map((i) => [indexSig(i), i]));
      for (const ix of x.indexes) if (!ix.primary && !ixB.delete(indexSig(ix))) say('index', `+ index ${ix.name} ${indexSig(ix)}`, indexSql(ix, full, a, b, d));
      for (const ix of ixB.values()) say('index', `− index ${ix.name} ${indexSig(ix)} (only in B)`, `-- DROP INDEX ${d === 'mysql' ? `${q(ix.name)} ON ${full}` : d === 'pg' || d === 'db2' ? qualified(b.schema, ix.name, d) : q(ix.name)}`);
      const fkB = new Map(y.keys.map((k) => [keySig(k), k]));
      for (const k of x.keys) {
        if (fkB.delete(keySig(k))) continue;
        say('key', `+ foreign key ${keySig(k)}`);
        if (engine) addKeys.push({ t, sql: d === 'sqlite' ? rebuildKey(k) : `ALTER TABLE ${full} ADD CONSTRAINT ${q(k.name)} ${keySql({ ...k, ref_schema: k.ref_schema === a.schema ? b.schema : k.ref_schema }, d)}` });
      }
      for (const k of fkB.values()) say('key', `− foreign key ${keySig(k)} (only in B)`, `-- ALTER TABLE ${full} DROP ${d === 'mysql' ? 'FOREIGN KEY' : 'CONSTRAINT'} ${q(k.name)}`);
    }
    if (t.changes.length) t.status = 'changed';
  }
  for (const { t, sql } of addKeys) (t.after ||= []).push(sql);
  const count = (s) => tables.filter((t) => t.status === s).length;
  return { engine, tables, summary: { same: count('same'), changed: count('changed'), onlyA: count('only-a'), onlyB: count('only-b') } };
}
const rebuildKey = (k) => `-- SQLite cannot add a foreign key to an existing table: ${keySig(k)}`;
function indexSql(ix, full, a, b, d) {
  if (d === 'pg') return bareStatement(renameSchema(ix.def.replace(/ ON ONLY /, ' ON '), a.schema, b.schema, d));
  return `CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX ${d === 'db2' ? qualified(b.schema, ix.name, d) : quoteIdent(ix.name, d)} ON ${full} (${String(ix.columns).split(',').map((c) => quoteIdent(c.trim(), d)).join(', ')})`;
}

/** The whole script for the picked tables: tables and columns first, foreign keys last. */
function script(result, names) {
  const pick = result.tables.filter((t) => !names || names.includes(t.name));
  const end = (s) => (/^--/.test(s) ? s : s + ';');
  const main = pick.filter((t) => t.sql.length).map((t) => `-- ${t.name}\n${t.sql.map(end).join('\n')}`);
  const keys = pick.flatMap((t) => t.after || []);
  return [...main, ...(keys.length ? ['-- foreign keys\n' + keys.map(end).join('\n')] : [])].join('\n\n') + '\n';
}

module.exports = { compareSchemas, script };
