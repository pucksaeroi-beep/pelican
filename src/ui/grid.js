// The result grid: only the rows and columns on screen exist in the page, so a table with 200 columns or a result
// with tens of thousands of rows scrolls smoothly. Resizable columns, sorting, a filter popover per column (distinct
// values with counts + a condition), cell selection with totals, find, copy and paste, links along foreign keys, and
// a record panel that shows the current row vertically.
//
// mode 'server': sorting / filtering are handed to the owner (onQuery), who reloads rows from the database.
// mode 'local' : everything happens on the rows already loaded.
//
// edit: when given, cells can be changed in place (double-click, Enter, F2 or just type). Changes stay in
// the grid, marked, until the owner saves them: { why() → reason it is read-only | null, colWhy(c, ri),
// editText(ri, c, value) → text to start from, onChange(), onSave() }
import { h, icon, clear, fmtNum } from './h.js';
import { contextMenu, popover, toast } from './overlay.js';

const ROW_H = 26;
const RN_W = 52; // the row-number column
const OVER_Y = 8; // rows kept above and below what is visible
const OVER_X = 200; // pixels of columns kept left and right
const NUM_TYPES = /^(int|integer|int2|int4|int8|smallint|bigint|tinyint|mediumint|serial|bigserial|numeric|decimal|float|float4|float8|double|real|money|long|longlong|short|tiny|int24|newdecimal|number|decfloat|oid)/i;
const OPS = [['eq', '='], ['ne', '≠'], ['gt', '>'], ['gte', '≥'], ['lt', '<'], ['lte', '≤'], ['contains', 'contains'], ['starts', 'starts with'], ['null', 'is NULL'], ['notnull', 'is not NULL']];

export function typeIcon(type) {
  const t = String(type || '').toLowerCase();
  if (NUM_TYPES.test(t)) return 'hash';
  if (/bool|bit|toggle/.test(t)) return 'toggle';
  if (/date|time|year|interval/.test(t)) return 'calendar';
  if (/json|object|array|xml|document/.test(t)) return 'braces';
  if (/bytea|blob|binary|varbinary/.test(t)) return 'binary';
  if (/objectid|uuid/.test(t)) return 'key';
  return 'type';
}
export function display(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export class Grid {
  constructor({ mode = 'local', onQuery, loadDistinct, onOpenRow, onEnd, onSelect, onFollow, extraMenu, tableName, dialect, emptyText = 'No rows', edit } = {}) {
    Object.assign(this, { edit, onOpenRow, onEnd, onSelect, onFollow, extraMenu, mode, onQuery, loadDistinct, tableName, dialect, emptyText });
    this.changes = new Map(); // row index → Map(column index → new value)
    this.deleted = new Set(); // row indexes marked for deletion
    this.added = new Set(); // row indexes of rows added in the grid
    this.columns = [];
    this.kinds = []; // per column: 'num' | 'json' | ''
    this.links = new Map(); // column name → the foreign key it belongs to
    this.rows = [];
    this.view = []; // indexes into rows (local filter / sort)
    this.order = [];
    this.filters = [];
    this.widths = [];
    this.x = [RN_W]; // left edge of every column, plus the right edge of the last one
    this.sel = null; // { r, c, r2, c2 } in view coordinates
    this.recordOpen = false;
    this.live = new Map(); // view row → its element
    this.pool = []; // row elements to use again
    this.a = this.b = this.ca = this.cb = 0; // rows and columns that exist now

    this.el = h('div', { class: 'grid', tabindex: '0' });
    this.scroller = h('div', { class: 'g-scroll' });
    this.head = h('div', { class: 'g-head' });
    this.body = h('div', { class: 'g-body' });
    this.empty = h('div', { class: 'g-empty' });
    this.record = h('div', { class: 'g-record' });
    this.scroller.append(this.head, this.body);
    this.el.append(this.scroller, this.empty, this.record);
    this.scroller.addEventListener('scroll', () => { this.scrolled = true; this.schedule(); }, { passive: true });
    new ResizeObserver(() => this.schedule()).observe(this.scroller);
    this.el.addEventListener('keydown', (e) => this.key(e));
    this.el.addEventListener('paste', (e) => this.paste(e));
    this.body.addEventListener('mousedown', (e) => this.mouse(e));
    this.body.addEventListener('dblclick', (e) => {
      const p = this.cellAt(e);
      if (!p) return;
      if (p.c < 0) { this.toggleRecord(true); return; }
      if (this.onOpenRow) { this.onOpenRow(this.rows[this.view[p.r]]); return; }
      this.sel = { r: p.r, c: p.c, r2: p.r, c2: p.c };
      if (this.edit && !this.edit.why?.()) this.startEdit(p.r, p.c); else this.toggleRecord(true);
    });
    this.body.addEventListener('contextmenu', (e) => this.cellMenu(e));
    this.head.addEventListener('click', (e) => this.headClick(e));
    this.head.addEventListener('contextmenu', (e) => { const c = e.target.closest('.g-hcell')?.col; if (c != null) this.headMenu(e, c); });
    this.head.addEventListener('dblclick', (e) => { const c = e.target.closest('.g-rsz')?.parentElement.col; if (c != null) { e.stopPropagation(); this.fit(c); } });
    this.head.addEventListener('pointerdown', (e) => { const z = e.target.closest('.g-rsz'); if (z) this.resize(e, z); });
  }

  setData({ columns, rows }, { keepState = false } = {}) {
    const sameCols = keepState && this.columns.length === columns.length && this.columns.every((c, i) => c.name === columns[i].name);
    this.cancelEdit();
    this.columns = columns;
    this.kinds = columns.map((c) => (NUM_TYPES.test(c.type || '') ? 'num' : /json|object|array/i.test(c.type || 'json') ? 'json' : ''));
    this.rows = rows;
    this.changes.clear(); this.deleted.clear(); this.added.clear();
    if (!sameCols) { this.widths = this.measure(); if (!keepState) { this.order = []; this.filters = []; } this.sel = null; }
    else if (this.sel && (this.sel.r >= rows.length || this.sel.r2 >= rows.length)) this.sel = null;
    this.recompute();
    this.renderHead();
    this.render(true);
    if (this.q) this.find(this.q, true);
    this.refreshRecord(true);
    this.selected_();
  }
  appendRows(rows) { for (const r of rows) this.rows.push(r); this.recompute(); this.render(true); if (this.q) this.find(this.q, true); }
  setState({ order, filters }) { if (order) this.order = order; if (filters) this.filters = filters; this.renderHead(); }
  /** Foreign keys of the table: their cells link to the row they point at. */
  setLinks(keys) {
    this.links = new Map();
    for (const k of keys) for (const c of k.columns) if (!this.links.has(c) || k.columns.length < this.links.get(c).columns.length) this.links.set(c, k);
    this.renderHead(); this.render(true); this.refreshRecord(true);
  }

  measure() {
    const sample = this.rows.slice(0, 120);
    return this.columns.map((c, i) => {
      let w = Math.max(c.name.length * 7.4 + 64, 70);
      for (const r of sample) { const s = display(r[i]); if (s) w = Math.max(w, Math.min(s.length, 60) * 7 + 22); }
      return Math.min(Math.round(w), 380);
    });
  }
  fit(c) { this.widths[c] = this.measure()[c]; this.renderHead(); this.render(true); }

  recompute() {
    let idx = this.rows.map((_, i) => i);
    if (this.mode === 'local') {
      for (const f of this.filters) {
        const ci = this.columns.findIndex((c) => c.name === f.col);
        if (ci < 0) continue;
        idx = idx.filter((i) => matchLocal(this.rows[i][ci], f));
      }
      const by = this.order.map((o) => ({ ci: this.columns.findIndex((c) => c.name === o.col), dir: o.dir === 'desc' ? -1 : 1 })).filter((k) => k.ci >= 0);
      if (by.length) {
        for (const k of by) { k.v = new Array(this.rows.length); for (const i of idx) k.v[i] = sortKey(this.rows[i][k.ci]); }
        idx.sort((a, b) => { for (const k of by) { const d = cmpKeys(k.v[a], k.v[b]); if (d) return d * k.dir; } return a - b; });
      }
    }
    this.view = idx;
  }

  // ---------- header ----------
  /** Column positions; call after widths change. */
  layout() {
    const n = this.widths.length;
    this.x = new Array(n + 1);
    this.x[0] = RN_W;
    for (let i = 0; i < n; i++) this.x[i + 1] = this.x[i] + this.widths[i];
    this.total = this.x[n];
    this.head.style.width = this.body.style.width = this.total + 'px';
  }
  colAt(px) { // the column under a horizontal position in the content
    let lo = 0; let hi = this.columns.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (this.x[m + 1] > px) hi = m; else lo = m + 1; }
    return lo;
  }
  renderHead() {
    this.layout();
    this.heads = new Map();
    this.placeHead(true);
  }
  placeHead(force) {
    if (!this.columns.length) { clear(this.head); return; }
    if (force) this.columnsInView();
    const cells = [];
    for (let i = this.ca; i < this.cb; i++) { let el = this.heads.get(i); if (!el) this.heads.set(i, (el = this.headCell(i))); cells.push(el); }
    this.corner ||= h('div', { class: 'g-hcell g-rn', title: 'Select all' });
    this.headPad ||= h('div', { class: 'g-pad' });
    this.headPad.style.width = this.x[this.ca] - RN_W + 'px';
    this.head.replaceChildren(this.corner, this.headPad, ...cells);
  }
  headCell(i) {
    const c = this.columns[i];
    const sort = this.order.findIndex((o) => o.col === c.name);
    const filtered = this.filters.some((f) => f.col === c.name);
    const fk = this.links.get(c.name);
    const el = h('div', { class: 'g-hcell' + (sort >= 0 ? ' sorted' : ''), style: { width: this.widths[i] + 'px' }, title: `${c.name}${c.type ? ' · ' + c.type : ''}${fk ? `\n→ ${fk.ref_table}.${fk.ref_columns[fk.columns.indexOf(c.name)]}` : ''}\nClick to sort, ⇧-click to add a sort` },
      icon(fk ? 'link' : typeIcon(c.type), 'g-tic'),
      h('span', { class: 'g-hname' }, c.name),
      sort >= 0 ? h('span', { class: 'g-sort' }, icon(this.order[sort].dir === 'desc' ? 'sortDesc' : 'sortAsc'), this.order.length > 1 ? String(sort + 1) : null) : null,
      h('button', { class: 'g-fbtn' + (filtered ? ' on' : ''), title: 'Filter this column' }, icon(filtered ? 'filterOn' : 'filter')),
      h('div', { class: 'g-rsz' }));
    el.col = i;
    return el;
  }
  headClick(e) {
    if (e.target.closest('.g-rsz')) return;
    const el = e.target.closest('.g-hcell');
    if (!el) return;
    if (el === this.corner) { this.selectAll(); return; }
    const f = e.target.closest('.g-fbtn');
    if (f) { this.filterPopover(el.col, f); return; }
    this.toggleSort(this.columns[el.col].name, e.shiftKey);
  }
  headMenu(e, i) {
    const c = this.columns[i];
    const anchor = e.target.closest('.g-hcell').querySelector('.g-fbtn');
    contextMenu(e, [
      { label: 'Sort ascending', icon: 'sortAsc', onClick: () => this.applySort([{ col: c.name, dir: 'asc' }]) },
      { label: 'Sort descending', icon: 'sortDesc', onClick: () => this.applySort([{ col: c.name, dir: 'desc' }]) },
      { label: 'Filter…', icon: 'filter', onClick: () => this.filterPopover(i, anchor) },
      this.filters.some((f) => f.col === c.name) ? { label: 'Clear filter', onClick: () => this.applyFilters(this.filters.filter((f) => f.col !== c.name)) } : null,
      '-',
      { label: 'Select column', onClick: () => { this.sel = { r: 0, c: i, r2: this.view.length - 1, c2: i }; this.selectionChanged(); this.el.focus({ preventScroll: true }); } },
      { label: 'Copy column name', icon: 'copy', onClick: () => copy(c.name) },
      { label: 'Copy column values', onClick: () => copy(this.view.map((r) => display(this.rows[r][i]) ?? '').join('\n')) },
      { label: 'Fit width', onClick: () => this.fit(i) },
    ]);
  }
  resize(e, z) {
    e.preventDefault(); e.stopPropagation();
    const i = z.parentElement.col;
    const x0 = e.clientX; const w0 = this.widths[i];
    z.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing-x');
    const mv = (ev) => { this.widths[i] = Math.max(48, w0 + ev.clientX - x0); z.parentElement.style.width = this.widths[i] + 'px'; this.layout(); this.render(true); };
    const up = () => { z.removeEventListener('pointermove', mv); z.removeEventListener('pointerup', up); document.body.classList.remove('resizing-x'); this.placeHead(true); };
    z.addEventListener('pointermove', mv);
    z.addEventListener('pointerup', up);
  }
  toggleSort(col, add) {
    const cur = this.order.find((o) => o.col === col);
    let next;
    if (!cur) next = add ? [...this.order, { col, dir: 'asc' }] : [{ col, dir: 'asc' }];
    else if (cur.dir === 'asc') next = (add ? this.order : [cur]).map((o) => (o.col === col ? { col, dir: 'desc' } : o));
    else next = add ? this.order.filter((o) => o.col !== col) : [];
    this.applySort(next);
  }
  applySort(order) {
    this.order = order;
    this.renderHead();
    if (this.mode === 'server') this.onQuery?.({ order: this.order, filters: this.filters });
    else { this.recompute(); this.render(true); }
  }
  applyFilters(filters) {
    this.filters = filters;
    this.renderHead();
    if (this.mode === 'server') this.onQuery?.({ order: this.order, filters: this.filters });
    else { this.recompute(); this.render(true); this.onLocalFilter?.(this.view.length); }
  }

  async filterPopover(ci, anchor) {
    const col = this.columns[ci];
    const existing = this.filters.find((f) => f.col === col.name);
    const list = h('div', { class: 'fp-list' }, h('div', { class: 'fp-loading muted' }, 'Loading values…'));
    const search = h('input', { class: 'input sm', placeholder: 'Search values', spellcheck: false });
    const opSel = h('select', { class: 'input sm fp-op' }, h('option', { value: '' }, 'Condition…'), OPS.map(([k, l]) => h('option', { value: k, selected: existing && existing.op === k }, l)));
    const opVal = h('input', { class: 'input sm', placeholder: 'value', value: existing && OPS.some(([k]) => k === existing.op) ? display(existing.values?.[0]) ?? '' : '' });
    const syncOp = () => { opVal.style.display = ['null', 'notnull', ''].includes(opSel.value) ? 'none' : ''; };
    opSel.addEventListener('change', syncOp);
    syncOp();
    let values = [];
    let checks = [];
    const allBox = h('input', { type: 'checkbox' });
    const draw = () => {
      clear(list);
      const q = search.value.toLowerCase();
      checks.forEach((c) => { c.row.style.display = !q || String(c.label).toLowerCase().includes(q) ? '' : 'none'; });
      list.append(h('label', { class: 'fp-item fp-all' }, allBox, h('span', {}, '(Select all)')));
      for (const c of checks) list.append(c.row);
      if (!checks.length) list.append(h('div', { class: 'muted fp-loading' }, 'No values'));
      allBox.checked = checks.every((c) => c.box.checked);
    };
    allBox.addEventListener('change', () => { checks.forEach((c) => { if (c.row.style.display !== 'none') c.box.checked = allBox.checked; }); });
    search.addEventListener('input', draw);
    const apply = () => {
      let rest = this.filters.filter((f) => f.col !== col.name);
      if (opSel.value) rest = [...rest, { col: col.name, op: opSel.value, values: [opVal.value] }];
      else if (checks.length && !checks.every((c) => c.box.checked)) {
        const on = checks.filter((c) => c.box.checked).map((c) => c.v);
        const off = checks.filter((c) => !c.box.checked).map((c) => c.v);
        const complete = !this.distinctTruncated;
        rest = [...rest, complete && off.length < on.length ? { col: col.name, op: 'nin', values: off } : { col: col.name, op: 'in', values: on }];
      }
      pop.close();
      this.applyFilters(rest);
    };
    opVal.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') apply(); });
    const pop = popover(anchor, h('div', { class: 'fp' },
      h('div', { class: 'fp-title' }, icon(typeIcon(col.type)), h('b', {}, col.name), h('span', { class: 'muted' }, col.type || '')),
      search, list,
      h('div', { class: 'fp-cond' }, opSel, opVal),
      h('div', { class: 'fp-foot' },
        h('button', { class: 'btn sm', onclick: () => { pop.close(); this.applyFilters(this.filters.filter((f) => f.col !== col.name)); } }, 'Clear'),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn sm primary', onclick: apply }, 'Apply'))), { cls: 'fp-pop' });
    setTimeout(() => search.focus(), 20);
    try {
      if (this.mode === 'server' && this.loadDistinct) values = await this.loadDistinct(col.name, this.filters.filter((f) => f.col !== col.name));
      else values = localDistinct(this.rows, ci, this.filters.filter((f) => f.col !== col.name), this.columns);
    } catch (e) { clear(list).append(h('div', { class: 'fp-loading err' }, e.message)); return; }
    this.distinctTruncated = values.length >= 300;
    const inSet = existing?.op === 'in' ? new Set(existing.values.map(key)) : null;
    const outSet = existing?.op === 'nin' ? new Set(existing.values.map(key)) : null;
    checks = values.map(({ v, n }) => {
      const label = v === null ? 'NULL' : typeof v === 'object' ? (v.$oid || v.$date || JSON.stringify(v)) : String(v);
      const box = h('input', { type: 'checkbox', checked: inSet ? inSet.has(key(v)) : outSet ? !outSet.has(key(v)) : true });
      const row = h('label', { class: 'fp-item' }, box, h('span', { class: 'fp-v' + (v === null ? ' null' : '') }, label === '' ? '(empty)' : label), h('span', { class: 'fp-n' }, fmtNum(n)));
      return { v, n, label, box, row };
    });
    draw();
  }

  // ---------- body ----------
  schedule() { this.raf ||= requestAnimationFrame(() => { this.raf = 0; this.render(); }); }
  /** Which columns are on screen (plus a margin). Returns true when that changed. */
  columnsInView() {
    const sl = this.scroller.scrollLeft; const w = this.scroller.clientWidth || 1200;
    const n = this.columns.length;
    const ca = Math.min(this.colAt(sl + RN_W - OVER_X), Math.max(0, n - 1)); const cb = Math.min(n, this.colAt(sl + w + OVER_X) + 1);
    const moved = ca !== this.ca || cb !== this.cb;
    this.ca = ca; this.cb = cb;
    return moved;
  }
  /** Draw what is on screen. force: the data, selection or widths changed; otherwise only a scroll happened. */
  render(force) {
    const n = this.view.length;
    const s = this.scroller;
    if (force) {
      this.body.style.height = n * ROW_H + 'px';
      this.empty.textContent = n ? '' : this.rows.length ? 'No rows match the filters' : this.emptyText;
      this.empty.style.display = n || !this.columns.length ? 'none' : '';
    }
    const top = s.scrollTop;
    const a = Math.min(Math.max(0, Math.floor(top / ROW_H) - OVER_Y), n);
    const b = Math.min(n, Math.ceil((top + (s.clientHeight || 600)) / ROW_H) + OVER_Y);
    const cols = this.columnsInView();
    if (cols) this.placeHead();
    if (!force && !cols && a === this.a && b === this.b) return;
    this.sn = this.sel && norm(this.sel);
    for (const [r, el] of this.live) if (r < a || r >= b) { this.live.delete(r); this.pool.push(el); }
    const fresh = [];
    for (let r = a; r < b; r++) {
      let el = this.live.get(r);
      if (el && !force && !cols) continue;
      if (!el) { el = this.pool.pop(); if (!el) fresh.push(el = this.makeRow()); this.live.set(r, el); }
      this.fill(el, r);
    }
    if (fresh.length) this.body.append(...fresh);
    for (const el of this.pool.splice(0)) el.remove(); // not needed at this window size
    this.a = a; this.b = b;
    if (this.scrolled && this.onEnd && b === n && n) { this.scrolled = false; this.onEnd(); }
  }
  makeRow() {
    const el = document.createElement('div');
    el.rn = document.createElement('div'); el.rn.className = 'g-cell g-rn'; el.rn.textContent = ' ';
    el.pad = document.createElement('div'); el.pad.className = 'g-pad';
    el.append(el.rn, el.pad);
    el.cells = [];
    return el;
  }
  /** Show view row r in a row element. Only what differs from what the element shows already is written to the page. */
  fill(el, r) {
    const ri = this.view[r];
    const row = this.rows[ri];
    const { ca, cb, sn, widths, kinds } = this;
    const added = this.added.has(ri);
    const inRow = sn && r >= sn.r && r <= sn.r2;
    const cls = 'g-row' + (r & 1 ? ' odd' : '') + (inRow ? ' sel' : '') + (this.deleted.has(ri) ? ' deleted' : '') + (added ? ' added' : '');
    if (el.cls !== cls) el.className = el.cls = cls;
    if (el.at !== r) { el.at = r; el.style.top = r * ROW_H + 'px'; el.rn.firstChild.data = String(r + 1); }
    const pad = this.x[ca] - RN_W;
    if (el.padW !== pad) { el.padW = pad; el.pad.style.width = pad + 'px'; }
    if (el.w !== this.total) { el.w = this.total; el.style.width = this.total + 'px'; }
    const ch = this.changes.get(ri);
    const { cells } = el;
    while (cells.length > cb - ca) cells.pop().remove();
    for (let c = ca, k = 0; c < cb; c++, k++) {
      let cell = cells[k];
      if (!cell) { cell = document.createElement('div'); cell.append(''); cells.push(cell); el.append(cell); }
      const edited = ch !== undefined && ch.has(c);
      const v = edited ? ch.get(c) : row[c];
      let cc = 'g-cell'; let text;
      if (v === null) { cc += ' null'; text = 'NULL'; if (kinds[c] === 'num') cc += ' num'; } else if (v === undefined) { cc += ' undef'; text = added ? 'default' : ''; } else {
        text = typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
        if (kinds[c] === 'num' || typeof v === 'number') cc += ' num';
        else if (typeof v === 'boolean') cc += ' bool';
        else if (kinds[c] === 'json' && (text[0] === '{' || text[0] === '[')) cc += ' json';
        if (text.length > 300) text = text.slice(0, 300) + '…';
        if (this.links.size && this.links.has(this.columns[c].name)) cc += ' fk';
      }
      if (edited) cc += ' edited';
      if (inRow && c >= sn.c && c <= sn.c2) cc += r === this.sel.r && c === this.sel.c ? ' cur' : ' in';
      if (this.hits && this.hits.has(r * 16384 + c)) cc += this.hit === r * 16384 + c ? ' hit now' : ' hit';
      if (cell.cls !== cc) cell.className = cell.cls = cc;
      if (cell.txt !== text) cell.firstChild.data = cell.txt = text;
      if (cell.w !== widths[c]) { cell.w = widths[c]; cell.style.width = widths[c] + 'px'; }
    }
  }
  /** The cell under the pointer; c = -1 on the row number. clamp: the nearest cell while dragging outside. */
  cellAt(e, clamp) {
    const box = this.body.getBoundingClientRect();
    const view = this.scroller.getBoundingClientRect();
    let r = Math.floor((e.clientY - box.top) / ROW_H);
    let c = e.clientX - view.left < RN_W && !clamp ? -1 : this.colAt(e.clientX - box.left);
    if (clamp) { r = Math.max(0, Math.min(this.view.length - 1, r)); c = Math.max(0, Math.min(this.columns.length - 1, c)); }
    return r < 0 || r >= this.view.length || c >= this.columns.length ? null : { r, c };
  }
  mouse(e) {
    if (e.button !== 0 || e.target.closest('.g-editor')) return;
    const p = this.cellAt(e);
    if (!p) return;
    this.el.focus({ preventScroll: true });
    if (p.c >= 0 && this.onFollow && this.links.has(this.columns[p.c].name) && display(this.value(this.view[p.r], p.c)) !== null) {
      // the arrow in a foreign-key cell (right end, or left end of a right-aligned number), or ⌘-click anywhere in it
      const x = e.clientX - this.body.getBoundingClientRect().left - this.x[p.c];
      if (e.metaKey || (this.kinds[p.c] === 'num' ? x < 20 : x > this.widths[p.c] - 20)) { this.onFollow(this.links.get(this.columns[p.c].name), this.view[p.r]); return; }
    }
    const last = this.columns.length - 1;
    if (p.c === -1) this.sel = e.shiftKey && this.sel ? { ...this.sel, r2: p.r, c: 0, c2: last } : { r: p.r, c: 0, r2: p.r, c2: last }; // row number: the whole row
    else if (e.shiftKey && this.sel) this.sel = { ...this.sel, r2: p.r, c2: p.c };
    else this.sel = { r: p.r, c: p.c, r2: p.r, c2: p.c };
    this.selectionChanged();
    let at = e; let timer = 0;
    const extend = () => { const q = this.cellAt(at, true); if (q.r !== this.sel.r2 || (p.c >= 0 && q.c !== this.sel.c2)) { this.sel = { ...this.sel, r2: q.r, c2: p.c < 0 ? last : q.c }; this.selectionChanged(); } };
    const move = (ev) => {
      at = ev;
      extend();
      const v = this.scroller.getBoundingClientRect();
      const dy = ev.clientY > v.bottom ? 1 : ev.clientY < v.top + 28 ? -1 : 0; const dx = ev.clientX > v.right ? 1 : ev.clientX < v.left ? -1 : 0;
      clearInterval(timer); timer = 0;
      if (dx || dy) timer = setInterval(() => { this.scroller.scrollTop += dy * ROW_H * 2; this.scroller.scrollLeft += dx * 40; extend(); }, 40); // dragging past the edge scrolls
    };
    const up = () => { clearInterval(timer); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }
  selectAll() { if (this.view.length) { this.sel = { r: 0, c: 0, r2: this.view.length - 1, c2: this.columns.length - 1 }; this.selectionChanged(); } }
  selectionChanged() { this.render(true); this.refreshRecord(); this.selected_(); }
  /** Totals of the selected cells for the footer, worked out once the selection rests. */
  selected_() {
    if (!this.onSelect || this.selT) return;
    this.selT = setTimeout(() => {
      this.selT = 0;
      const n = this.sel && norm(this.sel);
      const cells = n ? (n.r2 - n.r + 1) * (n.c2 - n.c + 1) : 0;
      if (cells < 2 || cells > 500000) { this.onSelect(cells > 1 ? { cells } : null); return; }
      let sum = 0; let nums = 0; let min = Infinity; let max = -Infinity;
      for (let c = n.c; c <= n.c2; c++) {
        for (let r = n.r; r <= n.r2; r++) {
          const v = this.value(this.view[r], c);
          if (v === null || v === undefined || (typeof v !== 'number' && this.kinds[c] !== 'num')) continue;
          const x = Number(v);
          if (Number.isNaN(x)) continue;
          nums++; sum += x; if (x < min) min = x; if (x > max) max = x;
        }
      }
      this.onSelect({ cells, nums, sum, min, max, avg: nums ? sum / nums : null });
    }, 60);
  }
  key(e) {
    if (e.target !== this.el) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key === 'c') { e.preventDefault(); this.copySelection('tsv'); return; }
    if (mod && e.key === 'a') { e.preventDefault(); this.selectAll(); return; }
    if (mod && e.key === 's' && this.edit) { e.preventDefault(); this.edit.onSave?.(); return; }
    if (e.key === 'Escape' && this.findBar) { this.closeFind(); return; }
    if (!this.sel) { if (/^Arrow/.test(e.key) && this.view.length) { e.preventDefault(); this.sel = { r: 0, c: 0, r2: 0, c2: 0 }; this.selectionChanged(); } return; }
    if (this.edit) {
      const n = norm(this.sel);
      if (e.key === 'F2' || (e.key === 'Enter' && !e.shiftKey && !mod && !this.edit.why?.())) { e.preventDefault(); this.startEdit(this.sel.r, this.sel.c); return; }
      if (mod && (e.key === 'Backspace' || e.key === 'Delete')) { e.preventDefault(); this.deleteRows(); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); this.setSelected(null); return; }
      if (mod && e.key === 'd') { e.preventDefault(); this.duplicateRow(n.r); return; }
      if (mod && e.key === 'z' && !e.shiftKey) { e.preventDefault(); this.revertSelection(); return; }
      if (e.key.length === 1 && !mod && !e.altKey && e.key !== ' ') { e.preventDefault(); this.startEdit(this.sel.r, this.sel.c, { text: e.key }); return; }
      if (e.key === ' ' || (e.key === 'Enter' && e.shiftKey)) { e.preventDefault(); this.toggleRecord(); return; }
    }
    const page = Math.max(1, Math.floor(this.scroller.clientHeight / ROW_H) - 2);
    const mv = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], PageDown: [page, 0], PageUp: [-page, 0], Home: [0, -1e9], End: [0, 1e9] }[e.key];
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.toggleRecord(); return; }
    if (e.key === 'Escape' && this.recordOpen) { this.toggleRecord(false); return; }
    if (!mv) return;
    e.preventDefault();
    const clamp = (v, max) => Math.max(0, Math.min(max, v));
    const r2 = clamp((e.shiftKey ? this.sel.r2 : this.sel.r) + (mod && mv[0] ? mv[0] * 1e9 : mv[0]), this.view.length - 1);
    const c2 = clamp((e.shiftKey ? this.sel.c2 : this.sel.c) + (mod && mv[1] ? mv[1] * 1e9 : mv[1]), this.columns.length - 1);
    this.sel = e.shiftKey ? { ...this.sel, r2, c2 } : { r: r2, c: c2, r2, c2 };
    this.reveal(r2, c2);
    this.selectionChanged();
  }
  reveal(r, c) {
    const s = this.scroller;
    const top = r * ROW_H; const hh = s.clientHeight - ROW_H - 2;
    if (top < s.scrollTop) s.scrollTop = top;
    else if (top > s.scrollTop + hh - ROW_H) s.scrollTop = top - hh + ROW_H;
    if (this.x[c] - RN_W < s.scrollLeft) s.scrollLeft = this.x[c] - RN_W;
    else if (this.x[c + 1] > s.scrollLeft + s.clientWidth) s.scrollLeft = this.x[c + 1] - s.clientWidth;
  }

  // ---------- find in the loaded rows ----------
  openFind() {
    if (this.findBar) { this.findIn.focus(); this.findIn.select(); return; }
    this.findIn = h('input', { class: 'input sm', placeholder: 'Find in these rows', spellcheck: false, value: this.q || '' });
    this.findN = h('span', { class: 'muted g-find-n' });
    let t;
    this.findIn.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => this.find(this.findIn.value), 120); });
    this.findIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this.nextHit(e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape') { e.stopPropagation(); this.closeFind(); }
    });
    this.findBar = h('div', { class: 'g-find' }, icon('search'), this.findIn, this.findN,
      h('button', { class: 'icon-btn', title: 'Previous (⇧↵)', onclick: () => this.nextHit(-1) }, icon('sortAsc')), h('button', { class: 'icon-btn', title: 'Next (↵)', onclick: () => this.nextHit(1) }, icon('sortDesc')),
      h('button', { class: 'icon-btn', title: 'Close (Esc)', onclick: () => this.closeFind() }, icon('x')));
    this.el.append(this.findBar);
    this.findIn.focus(); this.findIn.select();
    if (this.q) this.find(this.q);
  }
  closeFind() { this.findBar?.remove(); this.findBar = this.hits = this.hit = null; this.q = ''; this.render(true); this.el.focus({ preventScroll: true }); }
  find(text, quiet) {
    this.q = text;
    const q = text.toLowerCase();
    const list = [];
    if (q) {
      out: for (let r = 0; r < this.view.length; r++) {
        const row = this.current(this.view[r]);
        for (let c = 0; c < row.length; c++) { const s = display(row[c]); if (s !== null && s.toLowerCase().includes(q)) { list.push(r * 16384 + c); if (list.length >= 20000) break out; } }
      }
    }
    this.hitList = list;
    this.hits = q ? new Set(list) : null;
    if (quiet) { if (!this.hits?.has(this.hit)) this.hit = null; } else {
      const from = this.sel ? this.sel.r * 16384 + this.sel.c : 0;
      this.hit = list.find((x) => x >= from) ?? list[0] ?? null;
      if (this.hit != null) this.goHit();
    }
    this.drawFind(); this.render(true);
  }
  drawFind() { if (this.findBar) this.findN.textContent = !this.q ? '' : this.hitList.length ? `${fmtNum(this.hitList.indexOf(this.hit) + 1)} of ${fmtNum(this.hitList.length)}${this.hitList.length >= 20000 ? '+' : ''}` : 'Not found'; }
  goHit() { const r = Math.floor(this.hit / 16384); const c = this.hit % 16384; this.sel = { r, c, r2: r, c2: c }; this.reveal(r, c); this.selectionChanged(); }
  nextHit(d) {
    if (!this.hitList?.length) return;
    const i = this.hitList.indexOf(this.hit);
    this.hit = this.hitList[(i + d + this.hitList.length) % this.hitList.length];
    this.goHit(); this.drawFind();
  }

  // ---------- selection, copy, menus ----------
  selected() {
    if (!this.sel) return null;
    const s = norm(this.sel);
    const cols = this.columns.slice(s.c, s.c2 + 1);
    const rows = [];
    for (let r = s.r; r <= s.r2; r++) rows.push(this.current(this.view[r]).slice(s.c, s.c2 + 1));
    return { cols, rows };
  }
  copySelection(fmt) {
    const s = this.selected();
    if (!s) return;
    copy(format(fmt, s.cols, s.rows, this.tableName, this.dialect));
    toast(`Copied ${s.rows.length} row${s.rows.length > 1 ? 's' : ''} × ${s.cols.length} column${s.cols.length > 1 ? 's' : ''}`, 'ok', 1600);
  }
  exportText(fmt) { return format(fmt, this.columns, this.view.map((i) => this.rows[i]), this.tableName, this.dialect); }
  cellMenu(e) {
    const p = this.cellAt(e);
    if (!p) return;
    if (!this.sel || !inSel(this.sel, p.r, Math.max(0, p.c))) { this.sel = { r: p.r, c: Math.max(0, p.c), r2: p.r, c2: p.c < 0 ? this.columns.length - 1 : p.c }; this.selectionChanged(); }
    const col = this.columns[Math.max(0, p.c)];
    const ri = this.view[p.r];
    const v = this.value(ri, Math.max(0, p.c));
    const vs = display(v);
    const n = norm(this.sel);
    const nRows = n.r2 - n.r + 1;
    const more = this.extraMenu?.(ri, Math.max(0, p.c)) || [];
    const editItems = this.edit && !this.edit.why?.() ? [
      { label: 'Edit cell', icon: 'edit', kbd: '↵', onClick: () => this.startEdit(p.r, Math.max(0, p.c)) },
      { label: 'Set to NULL', kbd: '⌫', onClick: () => this.setSelected(null) },
      this.isChanged(n) ? { label: 'Revert changes', icon: 'undo', kbd: '⌘Z', onClick: () => this.revertSelection() } : null,
      '-',
      { label: 'Add row', icon: 'plus', onClick: () => this.addRow() },
      { label: 'Duplicate row', icon: 'copy', kbd: '⌘D', onClick: () => this.duplicateRow(p.r) },
      { label: nRows > 1 ? `Delete ${nRows} rows` : 'Delete row', icon: 'trash', kbd: '⌘⌫', danger: true, onClick: () => this.deleteRows() },
      '-',
    ] : [];
    const short = vs == null ? 'NULL' : vs.length > 24 ? vs.slice(0, 24) + '…' : vs;
    contextMenu(e, [
      ...more, more.length ? '-' : null,
      ...editItems,
      { label: 'Copy', icon: 'copy', kbd: '⌘C', onClick: () => this.copySelection('tsv') },
      { label: 'Copy with headers', onClick: () => this.copySelection('tsvh') },
      { label: 'Copy as CSV', onClick: () => this.copySelection('csv') },
      { label: 'Copy as JSON', onClick: () => this.copySelection('json') },
      this.tableName ? { label: 'Copy as INSERT', onClick: () => this.copySelection('insert') } : null,
      { label: 'Copy as Markdown', onClick: () => this.copySelection('md') },
      '-',
      { label: `Filter: ${col.name} = ${short}`, icon: 'filter', onClick: () => this.applyFilters([...this.filters.filter((f) => f.col !== col.name), v === null ? { col: col.name, op: 'null', values: [] } : { col: col.name, op: 'in', values: [v] }]) },
      { label: `Filter: ${col.name} ≠ ${short}`, onClick: () => this.applyFilters([...this.filters.filter((f) => f.col !== col.name), v === null ? { col: col.name, op: 'notnull', values: [] } : { col: col.name, op: 'nin', values: [v] }]) },
      this.filters.length ? { label: 'Clear all filters', onClick: () => this.applyFilters([]) } : null,
      '-',
      { label: this.recordOpen ? 'Hide record panel' : 'Show record panel', icon: 'rows', kbd: this.edit ? 'Space' : '↵', onClick: () => this.toggleRecord() },
    ]);
  }
  toggleRecord(force) {
    this.recordOpen = force ?? !this.recordOpen;
    this.el.classList.toggle('with-record', this.recordOpen);
    this.refreshRecord(true);
  }
  /** Redraw the record panel when it shows another row now (or its values changed). */
  refreshRecord(force) {
    if (!this.recordOpen) return;
    const ri = this.sel ? this.view[this.sel.r2 ?? this.sel.r] : null;
    if (!force && ri === this.recRow && this.sel?.c === this.recCol) return;
    if (!force && ri === this.recRow) { // same row, another column: move the mark only
      this.recCol = this.sel.c;
      const rows = this.record.querySelectorAll('.rec-row');
      rows.forEach((x, i) => x.classList.toggle('cur', i === this.sel.c));
      rows[this.sel.c]?.scrollIntoView({ block: 'nearest' });
      return;
    }
    this.recRow = ri; this.recCol = this.sel?.c;
    // keep the scroll position, and the field being typed in, across redraws
    const top = this.record.querySelector('.rec-list')?.scrollTop || 0;
    const at = this.focusField ?? [...this.record.querySelectorAll('.rec-row')].findIndex((x) => x.contains(document.activeElement));
    this.focusField = null;
    this.renderRecord();
    const list = this.record.querySelector('.rec-list');
    if (list) list.scrollTop = top;
    if (at >= 0) this.record.querySelectorAll('.rec-row')[at]?.querySelector('.rec-in')?.focus();
  }
  renderRecord() {
    clear(this.record);
    if (!this.sel) { this.record.append(h('div', { class: 'muted rec-empty' }, 'Select a row')); return; }
    const r = this.sel.r2 ?? this.sel.r;
    const ri = this.view[r];
    if (!this.rows[ri]) return;
    const row = this.current(ri);
    const canEdit = this.edit && !this.edit.why?.() && !this.deleted.has(ri);
    this.record.append(h('div', { class: 'rec-head' }, h('b', {}, `Row ${r + 1}`),
      this.added.has(ri) ? h('span', { class: 'chip ok' }, 'new') : this.deleted.has(ri) ? h('span', { class: 'chip del' }, 'to delete') : this.changes.has(ri) ? h('span', { class: 'chip warn' }, 'edited') : null,
      h('span', { class: 'grow' }),
      h('button', { class: 'icon-btn', title: 'Copy row as JSON', onclick: () => { copy(JSON.stringify(Object.fromEntries(this.columns.map((c, i) => [c.name, parseMaybe(row[i])])), null, 2)); toast('Copied row as JSON', 'ok', 1400); } }, icon('copy')),
      h('button', { class: 'icon-btn', title: 'Close', onclick: () => this.toggleRecord(false) }, icon('x'))));
    const list = h('div', { class: 'rec-list' });
    this.columns.forEach((c, i) => {
      const v = row[i];
      const text = display(v);
      const pretty = text && (text[0] === '{' || text[0] === '[') ? tryPretty(text) : null;
      const changed = this.changes.get(ri)?.has(i);
      const colWhy = canEdit ? this.edit.colWhy?.(i, ri) : 'read-only';
      let valEl;
      if (canEdit && !colWhy) {
        const start = this.edit.editText?.(ri, i, v) ?? (pretty || text || '');
        valEl = h('textarea', { class: 'rec-in' + (v === null ? ' null' : '') + (pretty ? ' json' : ''), spellcheck: false, rows: 1, placeholder: v === null ? 'NULL' : v === undefined ? 'default' : '' });
        valEl.value = v == null ? '' : start;
        const fit = () => { valEl.style.height = 'auto'; valEl.style.height = Math.min(240, valEl.scrollHeight + 2) + 'px'; };
        requestAnimationFrame(fit);
        valEl.addEventListener('input', fit);
        const commit = () => {
          const t = valEl.value;
          if (v == null && t === '') return; // still NULL / default
          if (t === (v == null ? '' : start)) return;
          this.setCell(ri, i, pretty && tryPretty(t) === pretty ? text : t);
        };
        valEl.addEventListener('keydown', (e) => {
          e.stopPropagation();
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); valEl.blur(); }
          if (e.key === 'Escape') { valEl.value = v == null ? '' : start; valEl.blur(); }
        });
        // Tab to the next field: saving this one redraws the panel, so remember where the focus was going
        valEl.addEventListener('blur', (e) => { const to = [...this.record.querySelectorAll('.rec-row')].findIndex((x) => x.contains(e.relatedTarget)); if (to >= 0) this.focusField = to; commit(); this.focusField = null; });
      } else valEl = h('div', { class: 'rec-v' + (v === null ? ' null' : '') + (pretty ? ' json' : ''), ondblclick: () => copy(text ?? '') }, v === null ? 'NULL' : v === undefined && this.added.has(ri) ? 'default' : pretty || text);
      list.append(h('div', { class: 'rec-row' + (i === this.sel.c ? ' cur' : '') + (changed ? ' edited' : '') },
        h('div', { class: 'rec-k' }, icon(typeIcon(c.type), 'g-tic'), h('span', {}, c.name),
          this.onFollow && this.links.has(c.name) && v != null ? h('button', { class: 'rec-act show', title: `Open this row in ${this.links.get(c.name).ref_table}`, onclick: () => this.onFollow(this.links.get(c.name), ri) }, icon('external')) : null, changed ? h('button', { class: 'rec-act', title: 'Undo this change', onclick: () => this.revertCell(ri, i) }, icon('undo')) : null,
          canEdit && !colWhy && v !== null ? h('button', { class: 'rec-act', title: 'Set to NULL', onclick: () => this.setCell(ri, i, null) }, 'NULL') : null,
          h('span', { class: 'muted rec-t' }, c.type || '')),
        valEl));
    });
    this.record.append(list);
  }

  // ---------- editing ----------
  value(ri, c) { const m = this.changes.get(ri); return m && m.has(c) ? m.get(c) : this.rows[ri][c]; }
  current(ri) { const m = this.changes.get(ri); const r = this.rows[ri]; return m ? r.map((v, c) => (m.has(c) ? m.get(c) : v)) : r; }
  dirty() { return this.changes.size > 0 || this.deleted.size > 0 || this.added.size > 0; }
  counts() {
    let updated = 0;
    for (const ri of this.changes.keys()) if (!this.added.has(ri) && !this.deleted.has(ri)) updated++;
    return { updated, added: this.added.size, deleted: [...this.deleted].filter((ri) => !this.added.has(ri)).length };
  }
  isChanged(n) { for (let r = n.r; r <= n.r2; r++) { const ri = this.view[r]; if (this.changes.has(ri) || this.deleted.has(ri) || this.added.has(ri)) return true; } return false; }
  changed() { this.render(true); this.refreshRecord(true); this.selected_(); this.edit?.onChange?.(); }
  same(a, b) { return (a === null) === (b === null) && (a === undefined) === (b === undefined) && display(a) === display(b); }
  /** Record a new value without redrawing. */
  put(ri, c, v) {
    if (this.deleted.has(ri)) return;
    let m = this.changes.get(ri);
    if (!this.added.has(ri) && this.same(v, this.rows[ri][c])) { m?.delete(c); if (m && !m.size) this.changes.delete(ri); }
    else { if (!m) this.changes.set(ri, (m = new Map())); m.set(c, v); }
  }
  setCell(ri, c, v) { this.put(ri, c, v); this.changed(); }
  setSelected(v) {
    if (!this.sel || this.blocked()) return;
    const n = norm(this.sel);
    for (let c = n.c; c <= n.c2; c++) for (let r = n.r; r <= n.r2; r++) { const ri = this.view[r]; if (!this.edit.colWhy?.(c, ri)) this.put(ri, c, v); }
    this.changed();
  }
  /** Paste cells copied from a spreadsheet (or another grid) over the selection; rows past the end are added. */
  paste(e) {
    if (e.target !== this.el || !this.edit || !this.sel) return;
    const text = e.clipboardData.getData('text/plain');
    if (!text) return;
    e.preventDefault();
    if (this.blocked()) return;
    const data = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map((l) => l.split('\t'));
    const n = norm(this.sel);
    if (data.length === 1 && data[0].length === 1) { this.setSelected(data[0][0]); return; } // one value fills the selection
    if (data.length * data[0].length > 50000) { toast('That is a lot of cells. Use Import (⇧⌘I) for files.', 'info', 4000); return; }
    let skipped = 0;
    data.forEach((cells, i) => {
      let r = n.r + i;
      if (r >= this.view.length) { this.rows.push(this.columns.map(() => undefined)); const ri = this.rows.length - 1; this.added.add(ri); this.view.push(ri); r = this.view.length - 1; }
      const ri = this.view[r];
      cells.forEach((v, k) => { const c = n.c + k; if (c >= this.columns.length) return; if (this.edit.colWhy?.(c, ri)) skipped++; else this.put(ri, c, v === 'NULL' ? null : v); });
    });
    this.sel = { r: n.r, c: n.c, r2: n.r + data.length - 1, c2: Math.min(this.columns.length - 1, n.c + data[0].length - 1) };
    this.changed();
    toast(`Pasted ${fmtNum(data.length)} × ${data[0].length}${skipped ? ` · ${fmtNum(skipped)} cells are read-only` : ''}. Save (⌘S) to keep it.`, 'ok', 2600);
  }
  revertCell(ri, c) { const m = this.changes.get(ri); m?.delete(c); if (m && !m.size) this.changes.delete(ri); this.changed(); }
  revertSelection() {
    if (!this.sel) return;
    const n = norm(this.sel);
    const drop = [];
    for (let r = n.r; r <= n.r2; r++) {
      const ri = this.view[r];
      if (this.added.has(ri)) { drop.push(ri); continue; }
      this.deleted.delete(ri);
      const m = this.changes.get(ri);
      if (m) { for (let c = n.c; c <= n.c2; c++) m.delete(c); if (!m.size || n.c2 - n.c + 1 === this.columns.length) this.changes.delete(ri); }
    }
    this.removeAdded(drop);
    this.changed();
  }
  /** The changes are in the database now: make them the grid's own values. */
  applySaved() {
    this.cancelEdit();
    for (const [ri, m] of this.changes) if (!this.deleted.has(ri)) for (const [c, v] of m) this.rows[ri][c] = v;
    this.changes.clear();
    this.removeAdded([...this.deleted]);
    this.deleted.clear();
    this.changed();
  }
  revertAll() { this.cancelEdit(); this.removeAdded([...this.added]); this.changes.clear(); this.deleted.clear(); this.changed(); }
  removeAdded(list) {
    if (!list.length) return;
    const gone = new Set(list);
    const keep = this.rows.map((_, i) => i).filter((i) => !gone.has(i));
    const remap = new Map(keep.map((old, i) => [old, i]));
    this.rows = keep.map((i) => this.rows[i]);
    const mv = (set) => new Set([...set].filter((i) => remap.has(i)).map((i) => remap.get(i)));
    this.changes = new Map([...this.changes].filter(([i]) => remap.has(i)).map(([i, m]) => [remap.get(i), m]));
    this.deleted = mv(this.deleted); this.added = mv(this.added);
    this.recompute();
    if (this.sel) { const max = this.view.length - 1; this.sel = max < 0 ? null : { ...this.sel, r: Math.min(this.sel.r, max), r2: Math.min(this.sel.r2, max) }; }
  }
  blocked() { const why = this.edit?.why?.(); if (why) toast(why, 'info', 3200); return !this.edit || !!why; }
  addRow(values) {
    if (this.blocked()) return;
    this.cancelEdit();
    const row = values || this.columns.map(() => undefined);
    this.rows.push(this.columns.map(() => undefined));
    const ri = this.rows.length - 1;
    this.added.add(ri);
    const m = new Map();
    row.forEach((v, c) => { if (v !== undefined) m.set(c, v); });
    if (m.size) this.changes.set(ri, m);
    this.recompute();
    const r = this.view.indexOf(ri);
    this.sel = { r, c: 0, r2: r, c2: 0 };
    this.reveal(r, 0);
    this.changed();
    return r;
  }
  duplicateRow(r) {
    const ri = this.view[r];
    if (ri == null) return;
    const src = this.current(ri);
    this.addRow(src.map((v, c) => (this.edit?.skipOnCopy?.(c) ? undefined : v)));
  }
  deleteRows() {
    if (!this.sel || this.blocked()) return;
    const n = norm(this.sel);
    const drop = [];
    for (let r = n.r; r <= n.r2; r++) { const ri = this.view[r]; if (this.added.has(ri)) drop.push(ri); else this.deleted.add(ri); }
    this.removeAdded(drop);
    this.changed();
  }
  startEdit(r, c, { text } = {}) {
    if (this.blocked()) return;
    const ri = this.view[r];
    if (ri == null || c < 0) return;
    if (this.deleted.has(ri)) { toast('This row is marked for deletion. Revert it (⌘Z) to edit.', 'info'); return; }
    const why = this.edit.colWhy?.(c, ri);
    if (why) { toast(why, 'info', 3200); return; }
    this.commitEdit();
    const cur = this.value(ri, c);
    const start = cur == null ? '' : this.edit.editText?.(ri, c, cur) ?? display(cur);
    const init = text ?? start;
    const multi = start.length > 80 || start.includes('\n');
    const el = h(multi ? 'textarea' : 'input', { class: 'g-editor' + (multi ? ' multi' : ''), spellcheck: false, placeholder: cur === null ? 'NULL' : cur === undefined ? 'default' : '' });
    el.value = init;
    Object.assign(el.style, { left: this.x[c] + 'px', top: this.head.offsetHeight + r * ROW_H + 'px', width: Math.max(this.widths[c], multi ? 360 : 120) + 'px' });
    this.editing = { r, c, ri, el, start, cur };
    el.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); this.cancelEdit(); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) { e.preventDefault(); this.commitEdit(); if (r < this.view.length - 1 && !(e.metaKey || e.ctrlKey)) { this.sel = { r: r + 1, c, r2: r + 1, c2: c }; this.reveal(r + 1, c); this.selectionChanged(); } }
      else if (e.key === 'Tab') {
        e.preventDefault(); this.commitEdit();
        const nc = c + (e.shiftKey ? -1 : 1);
        if (nc >= 0 && nc < this.columns.length) { this.sel = { r, c: nc, r2: r, c2: nc }; this.reveal(r, nc); this.selectionChanged(); this.startEdit(r, nc); }
      } else if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); this.commitEdit(); this.edit.onSave?.(); }
    });
    el.addEventListener('blur', () => this.commitEdit(false));
    this.scroller.append(el);
    el.focus();
    if (text != null) el.setSelectionRange(el.value.length, el.value.length); else el.select();
  }
  commitEdit(refocus = true) {
    const ed = this.editing;
    if (!ed) return;
    this.editing = null;
    const v = ed.el.value;
    ed.el.remove();
    if (!(ed.cur == null && v === '') && v !== ed.start) this.setCell(ed.ri, ed.c, v);
    if (refocus) this.el.focus({ preventScroll: true });
  }
  cancelEdit() {
    const ed = this.editing;
    if (!ed) return;
    this.editing = null;
    ed.el.remove();
    this.el.focus({ preventScroll: true });
  }
  /** Changes as rows: { updates: [{ ri, row, set: [c] }], inserts: [{ ri, values: Map }], deletes: [{ ri, row }] } */
  pending() {
    const updates = []; const inserts = []; const deletes = [];
    for (const ri of this.added) inserts.push({ ri, values: this.changes.get(ri) || new Map() });
    for (const ri of this.deleted) if (!this.added.has(ri)) deletes.push({ ri, row: this.rows[ri] });
    for (const [ri, m] of this.changes) if (!this.added.has(ri) && !this.deleted.has(ri)) updates.push({ ri, row: this.rows[ri], set: m });
    return { updates, inserts, deletes };
  }
}

// ---------- helpers ----------
function norm(s) { return { r: Math.min(s.r, s.r2), r2: Math.max(s.r, s.r2), c: Math.min(s.c, s.c2), c2: Math.max(s.c, s.c2) }; }
function inSel(s, r, c) { const n = norm(s); return r >= n.r && r <= n.r2 && c >= n.c && c <= n.c2; }
const key = (v) => (v === null ? '\u0000null' : typeof v === 'object' ? JSON.stringify(v) : String(v));
const COLL = new Intl.Collator(undefined, { numeric: true });
/** A value ready for comparing: null, a number, or text. */
function sortKey(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v;
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  const n = s.trim() === '' ? NaN : Number(s);
  return Number.isNaN(n) ? s : n;
}
function cmpKeys(a, b) {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return COLL.compare(a, b);
}
const cmp = (a, b) => cmpKeys(sortKey(a), sortKey(b));
function matchLocal(v, f) {
  const s = v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : String(v);
  const x = f.values?.[0];
  switch (f.op) {
    case 'in': return f.values.some((w) => (w === null ? s === null : s === display(w)));
    case 'nin': return !f.values.some((w) => (w === null ? s === null : s === display(w)));
    case 'eq': return s !== null && (cmp(v, x) === 0);
    case 'ne': return s === null || cmp(v, x) !== 0;
    case 'gt': return s !== null && cmp(v, x) > 0;
    case 'gte': return s !== null && cmp(v, x) >= 0;
    case 'lt': return s !== null && cmp(v, x) < 0;
    case 'lte': return s !== null && cmp(v, x) <= 0;
    case 'contains': return s !== null && s.toLowerCase().includes(String(x).toLowerCase());
    case 'starts': return s !== null && s.toLowerCase().startsWith(String(x).toLowerCase());
    case 'null': return s === null;
    case 'notnull': return s !== null;
    default: return true;
  }
}
function localDistinct(rows, ci, otherFilters, columns) {
  const m = new Map();
  for (const r of rows) {
    if (!otherFilters.every((f) => { const i = columns.findIndex((c) => c.name === f.col); return i < 0 || matchLocal(r[i], f); })) continue;
    const v = r[ci] === undefined ? null : r[ci];
    const k = key(v);
    const e = m.get(k);
    if (e) e.n++; else m.set(k, { v, n: 1 });
  }
  return [...m.values()].sort((a, b) => b.n - a.n || cmp(a.v, b.v)).slice(0, 1000);
}
function tryPretty(t) { try { return JSON.stringify(JSON.parse(t), null, 2); } catch { return null; } }
function parseMaybe(v) { if (typeof v === 'string' && (v[0] === '{' || v[0] === '[')) { try { return JSON.parse(v); } catch { /* text */ } } return v; }
export function copy(text) { window.pelican.clipboard.write(text); }

function csvCell(v) { const s = display(v) ?? ''; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
function sqlLit(v, dialect) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  let s = display(v).replace(/'/g, "''");
  if (dialect === 'mysql') s = s.replace(/\\/g, '\\\\');
  return `'${s}'`;
}
export function format(fmt, cols, rows, tableName, dialect) {
  const names = cols.map((c) => c.name);
  if (fmt === 'tsv') return rows.map((r) => r.map((v) => display(v) ?? '').join('\t')).join('\n');
  if (fmt === 'tsvh') return [names.join('\t'), ...rows.map((r) => r.map((v) => display(v) ?? '').join('\t'))].join('\n');
  if (fmt === 'csv') return [names.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n') + '\n';
  if (fmt === 'json') return JSON.stringify(rows.map((r) => Object.fromEntries(names.map((n, i) => [n, parseMaybe(r[i])]))), null, 2);
  if (fmt === 'md') {
    const esc = (v) => (display(v) ?? 'NULL').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    return [`| ${names.join(' | ')} |`, `| ${names.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n');
  }
  if (fmt === 'insert') {
    const q = (n) => (dialect === 'mysql' ? '`' + n.replace(/`/g, '``') + '`' : '"' + n.replace(/"/g, '""') + '"');
    return rows.map((r) => `INSERT INTO ${tableName} (${names.map(q).join(', ')}) VALUES (${r.map((v) => sqlLit(v, dialect)).join(', ')});`).join('\n');
  }
  return '';
}
