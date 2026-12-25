// Import a CSV, Excel, JSON or JSON Lines file into a new or an existing table: check the guess, map the columns, go.
import { h, icon, clear, fmtNum, fmtBytes, fmtMs } from '../ui/h.js';
import { modal, toast, confirmBox } from '../ui/overlay.js';
import { Grid } from '../ui/grid.js';
import { PlacePicker } from '../ui/place.js';
import { app, api } from '../app.js';

const TYPES = [['int4', 'Whole number', { cat: 'int', size: 4 }], ['int8', 'Whole number (big)', { cat: 'int', size: 8 }], ['dec', 'Decimal number', { cat: 'dec', p: null, s: 0 }], ['double', 'Floating point', { cat: 'double' }], ['bool', 'True / false', { cat: 'bool' }],
  ['date', 'Date', { cat: 'date' }], ['ts', 'Date and time', { cat: 'ts' }], ['tstz', 'Date and time with zone', { cat: 'tstz' }], ['varchar', 'Short text', { cat: 'varchar', len: 255 }], ['text', 'Text', { cat: 'text' }], ['json', 'JSON', { cat: 'json' }], ['uuid', 'UUID', { cat: 'uuid' }]];
const keyOf = (t) => (t.cat === 'int' ? (t.size === 8 ? 'int8' : 'int4') : t.cat);
const clean = (s) => String(s).trim().replace(/\.[a-z0-9]+(\.gz)?$/i, '').normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}_]+/gu, '_').replace(/^_+|_+$/g, '').toLowerCase() || 'imported';

export function importDialog(pre = {}) {
  const st = { file: pre.file || null, opts: {}, create: !pre.table, table: pre.table || '', mode: 'append', emptyNull: true, columns: [] };
  let info = null; let have = null; // the preview; columns of the existing table
  const drop = h('button', { class: 'imp-drop', onclick: async () => { const f = await api.import.pick(); if (f) setFile(f); } });
  const settings = h('div', { class: 'imp-row' });
  const sample = h('div', { class: 'imp-sample' });
  const target = h('div', { class: 'imp-target' });
  const mapEl = h('div', { class: 'imp-map' });
  const status = h('div', {});
  const go = h('button', { class: 'btn primary', disabled: true, onclick: () => run() }, icon('upload'), 'Import');
  const place = new PlacePicker({ at: pre, filter: (c) => !c.readOnly, onChange: async () => { await loadTables(); drawTarget(); match(); } });
  let tables = [];

  async function loadTables() { const { connId, db, schema } = place.at; tables = (await api.meta.objects(connId, db, schema)).filter((o) => o.kind !== 'view').map((o) => o.name); await loadHave(); }
  async function loadHave() { const { connId, db, schema } = place.at; have = !st.create && st.table && tables.includes(st.table) ? await api.meta.columns(connId, db, schema, st.table) : null; }

  async function setFile(f) {
    st.file = f; st.opts = {};
    if (!pre.table && !st.named) st.table = clean(f.split('/').pop());
    await preview();
  }
  async function preview() {
    status.textContent = '';
    clear(drop).append(h('span', { class: 'spin' }), 'Reading…');
    try {
      info = await api.import.preview(st.file, st.opts);
      st.opts = { ...st.opts, format: info.format, encoding: info.encoding, delimiter: info.delimiter, sheet: info.sheet, header: info.header };
      st.columns = info.columns.map((c, i) => ({ from: i, name: c.name, to: c.name, type: c.type, on: true }));
    } catch (e) { info = null; st.columns = []; status.className = 'err-text'; status.textContent = e.message; }
    drawFile(); drawSample(); match();
  }
  /** Line the file's columns up with the table's. */
  function match() {
    const norm = (s) => s.toLowerCase().replace(/[\s_-]/g, '');
    for (const c of st.columns) {
      if (have) { const hit = have.find((x) => x.name === c.name) || have.find((x) => norm(x.name) === norm(c.name)); c.to = hit?.name || ''; c.on = !!hit; } else { c.to = c.edited || c.name; c.on = c.off !== true; }
    }
    drawMap();
  }

  function drawFile() {
    clear(drop).append(icon('file'), info ? [h('b', {}, info.name), h('span', { class: 'muted' }, `${fmtBytes(info.bytes)}${info.total != null ? ` · ${fmtNum(info.total)} rows` : ''}`), h('span', { class: 'grow' }), h('span', { class: 'link' }, 'Choose another')] : [h('b', {}, 'Choose a file, or drop one here'), h('span', { class: 'muted' }, 'CSV, TSV, Excel (.xlsx), JSON or JSON Lines, also gzipped')]);
    clear(settings);
    if (!info) return;
    const pick = (label, key, items) => { const s = h('select', { class: 'input sm' }, items.map(([v, l]) => h('option', { value: v, selected: st.opts[key] === v }, l))); s.addEventListener('change', () => { st.opts[key] = s.value; preview(); }); return h('label', { class: 'inline' }, h('span', { class: 'muted' }, label), s); };
    if (info.format === 'csv') settings.append(pick('Separator', 'delimiter', [[',', 'Comma'], [';', 'Semicolon'], ['\t', 'Tab'], ['|', 'Pipe']]));
    if (info.sheets?.length > 1) settings.append(pick('Sheet', 'sheet', info.sheets.map((s) => [s, s])));
    if (info.encoding) settings.append(pick('Encoding', 'encoding', [['utf-8', 'UTF-8'], ['windows-874', 'Thai (Windows-874)'], ['utf-16le', 'UTF-16'], ['windows-1252', 'Western (Windows-1252)']]));
    if (info.format === 'csv' || info.format === 'xlsx') { const b = h('input', { type: 'checkbox', checked: st.opts.header !== false }); b.addEventListener('change', () => { st.opts.header = b.checked; preview(); }); settings.append(h('label', { class: 'check inline' }, b, h('span', {}, 'First row has the column names'))); }
  }
  function drawSample() {
    clear(sample);
    if (!info) return;
    const g = new Grid({ mode: 'local' });
    sample.append(g.el);
    g.setData({ columns: info.columns.map((c) => ({ name: c.name, type: /^(int|dec|double)$/.test(c.type.cat) ? 'numeric' : c.type.cat })), rows: info.rows });
  }
  function drawTarget() {
    clear(target);
    const c = place.conn;
    if (!c) return;
    const mongo = c.type === 'mongo'; const word = mongo ? 'collection' : 'table';
    const seg = h('div', { class: 'seg' }, [[true, `New ${word}`], [false, `Existing ${word}`]].map(([v, l]) => h('button', { class: st.create === v ? 'on' : '', onclick: async () => { st.create = v; if (!v && !tables.includes(st.table)) st.table = tables[0] || ''; await loadHave(); drawTarget(); match(); } }, l)));
    let name;
    if (st.create) { name = h('input', { class: 'input', value: st.table, placeholder: 'Name', spellcheck: false }); name.addEventListener('input', () => { st.table = name.value.trim(); st.named = true; ready(); }); }
    else { name = h('select', { class: 'input' }, tables.map((t) => h('option', { value: t, selected: t === st.table }, t))); name.addEventListener('change', async () => { st.table = name.value; await loadHave(); match(); }); }
    const empty = h('input', { type: 'checkbox', checked: st.emptyNull }); empty.addEventListener('change', () => { st.emptyNull = empty.checked; });
    const wipe = h('input', { type: 'checkbox', checked: st.mode === 'truncate' }); wipe.addEventListener('change', () => { st.mode = wipe.checked ? 'truncate' : 'append'; });
    target.append(h('div', { class: 'imp-row' }, seg, h('div', { class: 'imp-name' }, name)), h('div', { class: 'imp-row' }, h('label', { class: 'check inline' }, empty, h('span', {}, 'Empty text becomes NULL')), st.create ? null : h('label', { class: 'check inline' }, wipe, h('span', {}, `Empty the ${word} first`))));
  }
  function drawMap() {
    clear(mapEl);
    if (info) {
      mapEl.append(h('div', { class: 'imp-m hd' }, h('span', {}), h('span', {}, 'In the file'), h('span', {}, ''), h('span', {}, 'Column'), h('span', {}, st.create ? 'Type' : 'Type in the table'), h('span', {}, st.create && place.conn?.type !== 'mongo' ? 'Key' : '')));
      for (const c of st.columns) {
        const on = h('input', { type: 'checkbox', checked: c.on }); on.addEventListener('change', () => { c.on = on.checked; c.off = !on.checked; drawMap(); });
        let to; let type;
        if (st.create || !have) {
          to = h('input', { class: 'input sm', value: c.to, spellcheck: false }); to.addEventListener('input', () => { c.to = c.edited = to.value.trim(); ready(); });
          type = h('select', { class: 'input sm' }, TYPES.map(([v, l]) => h('option', { value: v, selected: v === keyOf(c.type) }, l))); type.addEventListener('change', () => { c.type = { ...TYPES.find(([v]) => v === type.value)[2], order: c.type.order }; });
        } else {
          to = h('select', { class: 'input sm' }, h('option', { value: '' }, '(skip)'), have.map((x) => h('option', { value: x.name, selected: x.name === c.to }, x.name))); to.addEventListener('change', () => { c.to = to.value; c.on = !!c.to; drawMap(); });
          type = h('span', { class: 'muted mono sm' }, have.find((x) => x.name === c.to)?.type || '');
        }
        const pk = h('input', { type: 'checkbox', checked: !!c.pk, title: 'Primary key' }); pk.addEventListener('change', () => { c.pk = pk.checked; });
        mapEl.append(h('div', { class: 'imp-m' + (c.on ? '' : ' off') }, on, h('span', { class: 'ell', title: c.name }, c.name), icon('chevronRight'), to, type, st.create && place.conn?.type !== 'mongo' ? pk : h('span', {})));
      }
    }
    ready();
  }
  function ready() {
    const cols = st.columns.filter((c) => c.on && c.to);
    const twice = cols.find((c, i) => cols.findIndex((x) => x.to.toLowerCase() === c.to.toLowerCase()) !== i);
    const taken = st.create && tables.includes(st.table);
    const why = !info ? '' : !st.table ? 'Give the table a name.' : taken ? `There is already a table called ${st.table}. Pick “Existing table” to add to it.` : !cols.length ? 'Pick at least one column.' : twice ? `Two columns go into ${twice.to}.` : '';
    go.disabled = !info || !!why || !!busy;
    if (!busy) { status.className = 'muted sm'; status.textContent = why; }
  }
  let busy = false;
  async function run() {
    const { connId, db, schema } = place.at; const c = place.conn;
    if ((st.mode === 'truncate' && !st.create) || c.guard) { if (!(await confirmBox({ title: st.mode === 'truncate' && !st.create ? `Empty ${st.table} first?` : `Import into ${c.name}?`, message: st.mode === 'truncate' && !st.create ? `All rows of ${st.table} on ${c.name} are deleted before the import. If the import fails, they stay.` : 'This connection is marked as production.', ok: 'Import', danger: true }))) return; }
    busy = true; go.disabled = true;
    const label = h('span', {}, 'Starting…');
    status.className = 'dump-progress'; clear(status).append(h('div', { class: 'dp-top' }, h('span', { class: 'spin' }), label, h('span', { class: 'grow' }), h('button', { class: 'btn sm', onclick: () => api.import.cancel() }, 'Cancel')));
    const off = api.on.importProgress((e) => { label.textContent = `${fmtNum(e.rows)}${e.total ? ` of ${fmtNum(e.total)}` : ''} rows`; });
    try {
      const r = await api.import.run({ connId, file: st.file, opts: st.opts, target: { db, schema, table: st.table }, create: st.create, mode: st.mode, emptyNull: st.emptyNull, columns: st.columns.filter((x) => x.on && x.to).map(({ from, to, type, pk }) => ({ from, to, type, pk: !!pk })) });
      app.emit('data-changed', { id: connId, ddl: true });
      toast(`Imported ${fmtNum(r.rows)} rows into ${st.table} in ${fmtMs(r.ms)}`, 'ok', 3500);
      m.close();
      app.emit('open-table', { connId, db, schema, table: st.table, kind: 'table' });
    } catch (e) { busy = false; status.className = 'err-text'; clear(status).append(icon('warning'), h('span', {}, e.message)); go.disabled = false; } finally { off(); busy = false; }
  }

  const body = h('div', { class: 'imp' }, drop, settings, sample, h('div', { class: 'imp-h' }, 'Into'), place.el, target, mapEl);
  for (const evt of ['dragover', 'drop']) body.addEventListener(evt, (e) => { e.preventDefault(); e.stopPropagation(); if (evt === 'drop' && e.dataTransfer.files[0]) setFile(window.pelican.pathOf(e.dataTransfer.files[0])); });
  drawFile();
  const m = modal({ title: 'Import a file', subtitle: 'All rows go in together: if one does not fit, nothing is imported.', width: 780, cls: 'imp-modal', body, foot: [status, h('span', { class: 'grow' }), h('button', { class: 'btn', onclick: () => m.close() }, 'Close'), go] });
  if (st.file) setFile(st.file);
  return m;
}
