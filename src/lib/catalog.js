// Tables and columns of the open connections, kept once for everything that needs names: completion in the editor,
// quick open, diagrams. One query loads a whole schema.
import { app, api } from '../app.js';
import { shortType } from '../ui/h.js';
import { maskCode, statementAt } from './sqlsplit.js';
import { schemaCompletionSource, DIALECTS, tablesIn } from '../ui/code.js';

const cache = new Map(); // conn \0 db \0 schema → promise of { table: [[column, type, pk]] }
export function columnsOf(connId, db, schema) {
  const k = [connId, db ?? '', schema].join('\0');
  let p = cache.get(k);
  if (!p) { p = api.meta.allColumns(connId, db, schema); cache.set(k, p); p.catch(() => cache.delete(k)); }
  return p;
}
export function forgetCatalog(connId) { for (const k of [...cache.keys()]) if (k.startsWith(connId + '\0')) cache.delete(k); }
/** Schemas whose names are loaded already: { connId, db, schema, tables }. */
export async function loadedCatalogs() {
  const out = [];
  for (const [k, p] of cache) { const [connId, db, schema] = k.split('\0'); const tables = await Promise.race([p.catch(() => null), new Promise((r) => setTimeout(r, 0, null))]); if (tables) out.push({ connId, db: db || null, schema, tables }); }
  return out;
}

const quoted = (name, d) => (/^[a-z_][a-z0-9_]*$/.test(name) || (d === 'db2' && /^[A-Z_][A-Z0-9_]*$/.test(name)) || (/^(mysql|sqlite)$/.test(d) && /^[A-Za-z_]\w*$/.test(name)) ? name : d === 'mysql' ? '`' + name.replace(/`/g, '``') + '`' : '"' + name.replace(/"/g, '""') + '"');

/** SQL completion: tables and views of the schema, `alias.` / `table.` / `schema.` paths, and the columns of the tables in the statement. */
export function sqlCompletion(where) {
  let built = null; // the last catalog turned into completions
  return async (ctx) => {
    const { connId, db, schema, dialect } = where();
    if (!connId || !app.isLive(connId)) return null;
    const word = ctx.matchBefore(/[\w$"`]*$/);
    if (word.from === word.to && !ctx.explicit && ctx.state.sliceDoc(word.from - 1, word.from) !== '.') return null;
    const name = schema || 'main';
    const tables = await columnsOf(connId, db, name).catch(() => null);
    if (!tables || ctx.aborted) return null;
    const spaces = { [name]: tables };
    const path = /([\w$]+)["`]?\.["`]?[\w$]*$/.exec(ctx.state.sliceDoc(Math.max(0, ctx.pos - 200), ctx.pos))?.[1];
    if (path && path !== name && !tables[path]) { // another schema: load its tables when someone types its name
      const known = await api.meta.schemas(connId, db).catch(() => []);
      if (known.includes(path)) spaces[path] = await columnsOf(connId, db, path).catch(() => ({}));
    }
    const sig = Object.values(spaces);
    if (!built || built.sig.length !== sig.length || built.sig.some((x, i) => x !== sig[i]) || built.dialect !== dialect) {
      const ns = {};
      for (const [s, ts] of Object.entries(spaces)) ns[s] = Object.fromEntries(Object.entries(ts).map(([t, cols]) => [t, cols.map(([c, type, pk]) => ({ label: c, apply: quoted(c, dialect), detail: shortType(type), type: pk ? 'constant' : 'property' }))]));
      built = { sig, dialect, source: schemaCompletionSource({ dialect: DIALECTS[dialect], schema: ns, defaultSchema: name }) };
    }
    const base = await built.source(ctx);
    if (path) return base;
    // columns of the tables this statement names, before everything else
    const text = ctx.state.doc.toString();
    const st = text.length < 200000 ? statementAt(text, ctx.pos, dialect) : null;
    if (!st) return base;
    const seen = new Map();
    for (const x of tablesIn(maskCode(st.sql, dialect))) {
      const key = Object.keys(tables).find((n) => n.toLowerCase() === x.name.toLowerCase());
      if (key) for (const [c, type, pk] of tables[key]) if (!seen.has(c)) seen.set(c, { label: c, apply: quoted(c, dialect), detail: shortType(type), info: key, type: pk ? 'constant' : 'property', boost: 60 });
    }
    if (!seen.size) return base;
    return { from: base?.from ?? word.from, options: [...seen.values(), ...(base?.options || [])], validFor: /^[\w$"`]*$/ };
  };
}

const METHODS = ['find', 'findOne', 'aggregate', 'countDocuments', 'distinct', 'insertOne', 'insertMany', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'createIndex', 'getIndexes'];
const STAGES = ['$match', '$group', '$project', '$sort', '$limit', '$skip', '$unwind', '$lookup', '$addFields', '$count', '$facet', '$sum', '$avg', '$min', '$max', '$push', '$first', '$last', '$dateToString', '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists', '$regex', '$and', '$or', '$not', '$set', '$unset', '$inc'];
/** mongosh completion: collections after `db.`, methods, $operators, and the fields of the collection in the statement. */
export function mongoCompletion(where) {
  return async (ctx) => {
    const { connId, schema } = where();
    if (!connId || !app.isLive(connId)) return null;
    const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - 3000), ctx.pos);
    const objects = () => api.meta.objects(connId, null, schema).catch(() => []);
    let m = /\bdb\.(\w*)$/.exec(before);
    if (m) return { from: ctx.pos - m[1].length, options: (await objects()).map((o) => ({ label: o.name, type: 'class', apply: /^[A-Za-z_]\w*$/.test(o.name) ? o.name : `getCollection(${JSON.stringify(o.name)})` })), validFor: /^\w*$/ };
    m = /\bdb\.(?:\w+|getCollection\([^)]*\))\.(\w*)$/.exec(before);
    if (m) return { from: ctx.pos - m[1].length, options: METHODS.map((x) => ({ label: x, type: 'function', apply: x + '(' })), validFor: /^\w*$/ };
    m = /\$\w*$/.exec(before);
    if (m) return { from: ctx.pos - m[0].length, options: STAGES.map((x) => ({ label: x, type: 'keyword' })), validFor: /^\$\w*$/ };
    m = /[\w]+$/.exec(before);
    const coll = [...before.matchAll(/\bdb\.(?:getCollection\(["']([^"']+)["']\)|(\w+))\./g)].pop();
    if (!coll || (!m && !ctx.explicit)) return null;
    const cols = await api.meta.columns(connId, null, schema, coll[1] || coll[2]).catch(() => []);
    return { from: ctx.pos - (m?.[0].length || 0), options: cols.map((c) => ({ label: c.name, detail: c.type, type: 'property' })), validFor: /^\w*$/ };
  };
}
