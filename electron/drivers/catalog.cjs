'use strict';
// Shapes shared by the drivers' catalog queries.

/** [[table, column, type, pk]] sorted by table → { table: [[column, type, pk]] } */
function byTable(rows) {
  const out = {};
  for (const [t, c, type, pk] of rows) (Object.hasOwn(out, t) ? out[t] : (out[t] = [])).push([c, type || '', pk ? 1 : 0]);
  return out;
}

const rule = (r) => (r && !/^no action$/i.test(r) ? r.toUpperCase() : null);
/** One row per key column ({ name, sch, tab, col, rsch, rtab, rcol, del, upd }, in key order) → one entry per foreign key. */
function groupKeys(rows) {
  const by = new Map();
  for (const r of rows) {
    const k = `${r.sch}\u0000${r.tab}\u0000${r.name}`;
    if (!by.has(k)) by.set(k, { name: r.name, schema: r.sch, table: r.tab, columns: [], ref_schema: r.rsch, ref_table: r.rtab, ref_columns: [], on_delete: rule(r.del), on_update: rule(r.upd) });
    const fk = by.get(k);
    fk.columns.push(r.col); fk.ref_columns.push(r.rcol);
  }
  return [...by.values()];
}

/** Run fn over items, at most n at a time. Keeps the order of the results. */
async function parallel(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}

module.exports = { byTable, groupKeys, parallel };
