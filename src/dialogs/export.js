// Export rows to a file: the ones already loaded, or everything the table or query has (streamed from the database).
import { h, icon, clear, fmtNum, fmtBytes, fmtMs } from '../ui/h.js';
import { modal, toast } from '../ui/overlay.js';
import { app, api } from '../app.js';

const LS = 'pelican.export';
const FORMATS = [['csv', 'CSV', 'csv'], ['xlsx', 'Excel', 'xlsx'], ['json', 'JSON', 'json'], ['ndjson', 'JSON Lines', 'jsonl'], ['sql', 'SQL INSERT', 'sql'], ['md', 'Markdown', 'md'], ['tsv', 'TSV', 'tsv']];

/** o: { connId, db, schema, table | sql, where, filters, order, grid?, name? } */
export function exportDialog(o) {
  const conn = app.conn(o.connId);
  if (!conn) { toast('Open a table or run a query first.', 'info'); return null; }
  const mongo = conn.type === 'mongo';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LS) || '{}'); } catch { /* none */ }
  const st = { format: 'csv', header: true, delimiter: ',', nullText: '', bom: false, gzip: false, ...saved, scope: 'all', out: '' };
  if (mongo && st.format === 'sql') st.format = 'json';
  const loaded = o.grid ? o.grid.view.length : 0;
  const what = o.table || o.name || 'result';
  const body = h('div', { class: 'dump' });
  const progress = h('div', { class: 'dump-progress', style: { display: 'none' } });
  const go = h('button', { class: 'btn primary', onclick: () => run() }, icon('export'), 'Export…');
  const seg = (key, items) => h('div', { class: 'seg wrap' }, items.map(([v, l]) => h('button', { class: st[key] === v ? 'on' : '', onclick: () => { st[key] = v; draw(); } }, l)));
  const check = (key, label, hint) => { const el = h('input', { type: 'checkbox', checked: !!st[key] }); el.addEventListener('change', () => { st[key] = el.checked; }); return h('label', { class: 'check' }, el, h('span', {}, label), hint ? h('small', { class: 'muted' }, hint) : null); };
  function draw() {
    const text = st.format === 'csv' || st.format === 'tsv';
    clear(body).append(
      h('div', { class: 'opt-row' }, h('span', { class: 'opt-l' }, 'Rows'), o.grid ? seg('scope', [['all', o.where || o.filters?.length ? 'Every matching row' : 'All rows'], ['loaded', `Only the ${fmtNum(loaded)} loaded`]]) : h('span', {}, 'All rows')),
      h('div', { class: 'opt-row' }, h('span', { class: 'opt-l' }, 'Format'), seg('format', FORMATS.filter(([v]) => !(mongo && v === 'sql')))),
      text && st.format === 'csv' ? h('div', { class: 'opt-row' }, h('span', { class: 'opt-l' }, 'Separator'), seg('delimiter', [[',', 'Comma'], [';', 'Semicolon'], ['\t', 'Tab'], ['|', 'Pipe']])) : null,
      text ? h('div', { class: 'opt-row' }, h('span', { class: 'opt-l' }, 'NULL as'), seg('nullText', [['', 'Empty'], ['NULL', 'NULL'], ['\\N', '\\N']])) : null,
      text || st.format === 'xlsx' ? check('header', 'Column names in the first row') : null,
      text ? check('bom', 'Mark as UTF-8 for Excel', '(needed for Thai when the CSV is opened with a double-click)') : null,
      st.format !== 'xlsx' ? check('gzip', 'Compress with gzip') : null,
      h('div', { class: 'tool-line' }, icon('zap'), h('span', {}, st.scope === 'loaded' ? 'Writes the rows as they are in the grid now, in the same order.' : 'Rows go straight from the database to the file, so the size of the table does not matter.')),
      progress);
  }
  async function run() {
    const ext = FORMATS.find(([v]) => v === st.format)[2] + (st.gzip && st.format !== 'xlsx' ? '.gz' : '');
    const out = await api.export.pick(`${String(what).replace(/[^\p{L}\p{N}.-]+/gu, '_')}.${ext}`);
    if (!out) return;
    const { scope, out: _, ...keep } = st;
    try { localStorage.setItem(LS, JSON.stringify(keep)); } catch { /* private */ }
    go.disabled = true;
    progress.style.display = '';
    const label = h('div', { class: 'dp-label' }, 'Starting…');
    clear(progress).append(h('div', { class: 'dp-top' }, h('span', { class: 'spin' }), label, h('span', { class: 'grow' }), h('button', { class: 'btn sm', onclick: () => api.export.cancel() }, 'Cancel')));
    const off = api.on.exportProgress((e) => { label.textContent = `${fmtNum(e.rows)} rows${e.bytes ? ` · ${fmtBytes(e.bytes)}` : ''}`; });
    try {
      const g = o.grid;
      const r = await api.export.run({ connId: o.connId, db: o.db, schema: o.schema, table: o.table, sql: o.sql, where: o.where, filters: o.filters || [], order: o.order || [], ...keep, out, gzip: st.gzip && st.format !== 'xlsx',
        loaded: scope === 'loaded' ? { columns: g.columns.map((c) => ({ name: c.name, type: c.type })), rows: g.view.map((i) => g.rows[i].map((v) => v ?? null)) } : undefined });
      clear(progress).append(h('div', { class: 'dp-top' }, icon('check', 'ok'), h('div', { class: 'dp-label' }, `${out.split('/').pop()} · ${fmtNum(r.rows)} rows · ${fmtBytes(r.bytes)} · ${fmtMs(r.ms)}`), h('span', { class: 'grow' }), h('button', { class: 'btn sm', onclick: () => api.shell.reveal(out) }, icon('folder'), 'Show in Finder')), r.notes?.length ? h('div', { class: 'muted sm' }, r.notes.join(' ')) : null);
      toast(`Exported ${fmtNum(r.rows)} rows`, 'ok');
    } catch (e) { clear(progress).append(h('div', { class: 'err-text' }, icon('warning'), e.message)); } finally { off(); go.disabled = false; }
  }
  draw();
  const m = modal({ title: `Export ${what}`, subtitle: `${conn.name}${o.where || o.filters?.length ? ' · with the current filter' : ''}`, width: 660, body, foot: [h('span', { class: 'grow' }), h('button', { class: 'btn', onclick: () => m.close() }, 'Close'), go] });
  return m;
}
