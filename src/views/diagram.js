// ER diagram of a schema: tables with their keys, joined along foreign keys. Laid out in layers (referenced tables on
// the left), drawn as SVG so it can be zoomed, moved around and exported.
import { h, icon, clear, debounce, fmtNum, shortType } from '../ui/h.js';
import { contextMenu, toast } from '../ui/overlay.js';
import { columnsOf, forgetCatalog } from '../lib/catalog.js';
import { app, api } from '../app.js';
import { engineBadge } from './sidebar.js';

const NS = 'http://www.w3.org/2000/svg';
const HEAD = 26; const ROW = 18; const GAP_X = 90; const GAP_Y = 26; const MAX = 200;
const el = (tag, a = {}, ...kids) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(a)) if (v != null) e.setAttribute(k, v); e.append(...kids); return e; };
const txt = (x, y, s, a = {}) => { const t = el('text', { x, y, ...a }); t.textContent = s; return t; };
const wide = (s, px = 6.6) => { let n = 0; for (const c of s) n += c.charCodeAt(0) < 0x2e80 ? px : 11; return n; };

/**
 * Positions for the tables. nodes: Map name → { w, h }, edges: [[from (has the key), to (is referenced)]].
 * Linked tables form layers by how far they are from a table that references nothing; the rest go in rows below.
 */
export function layout(nodes, edges) {
  const out = new Map();
  const next = new Map([...nodes.keys()].map((n) => [n, { to: new Set(), from: new Set() }]));
  for (const [a, b] of edges) if (a !== b && next.has(a) && next.has(b)) { next.get(a).to.add(b); next.get(b).from.add(a); }
  // connected groups
  const seen = new Set(); const groups = []; const single = [];
  for (const n of nodes.keys()) {
    if (seen.has(n)) continue;
    const g = []; const todo = [n]; seen.add(n);
    while (todo.length) { const x = todo.pop(); g.push(x); for (const y of [...next.get(x).to, ...next.get(x).from]) if (!seen.has(y)) { seen.add(y); todo.push(y); } }
    if (g.length > 1) groups.push(g); else single.push(n);
  }
  groups.sort((a, b) => b.length - a.length);
  let top = 0; let right = 0;
  for (const g of groups) {
    // layer = longest way to a table that references nothing (cycles are cut where they close)
    const layer = new Map(); const busy = new Set();
    const depth = (n) => { if (layer.has(n)) return layer.get(n); if (busy.has(n)) return 0; busy.add(n); let d = 0; for (const m of next.get(n).to) d = Math.max(d, depth(m) + 1); busy.delete(n); layer.set(n, d); return d; };
    g.forEach(depth);
    // a table that is only referenced sits right before the first table that uses it
    for (const n of g) if (!next.get(n).to.size) { const f = [...next.get(n).from].map((m) => layer.get(m)); if (f.length) layer.set(n, Math.max(0, Math.min(...f) - 1)); }
    const cols = [];
    for (const n of g) (cols[layer.get(n)] ||= []).push(n);
    const layers = cols.filter(Boolean);
    // split very tall layers
    for (let i = 0; i < layers.length; i++) { const lim = 14; if (layers[i].length > lim) layers.splice(i, 1, layers[i].slice(0, lim), layers[i].slice(lim)); }
    const pos = new Map(); layers.forEach((l) => l.forEach((n, i) => pos.set(n, i)));
    for (let r = 0; r < 6; r++) { // order each layer by where its neighbours are
      for (const l of r % 2 ? [...layers].reverse() : layers) {
        const mid = new Map(l.map((n) => { const p = [...next.get(n).to, ...next.get(n).from].map((m) => pos.get(m)); return [n, p.length ? p.reduce((a, b) => a + b, 0) / p.length : pos.get(n)]; }));
        l.sort((a, b) => mid.get(a) - mid.get(b)); l.forEach((n, i) => pos.set(n, i));
      }
    }
    const heights = layers.map((l) => l.reduce((a, n) => a + nodes.get(n).h + GAP_Y, -GAP_Y)); const tall = Math.max(...heights);
    let x = 0;
    layers.forEach((l, i) => { const w = Math.max(...l.map((n) => nodes.get(n).w)); let y = top + (tall - heights[i]) / 2; for (const n of l) { out.set(n, { x, y }); y += nodes.get(n).h + GAP_Y; } x += w + GAP_X; });
    right = Math.max(right, x - GAP_X);
    top += tall + 60;
  }
  let x = 0; let y = top; let rowH = 0; const limit = Math.max(1100, right);
  for (const n of single) { const { w, h: hh } = nodes.get(n); if (x + w > limit && x) { x = 0; y += rowH + GAP_Y; rowH = 0; } out.set(n, { x, y }); x += w + 28; rowH = Math.max(rowH, hh); }
  return out;
}

export class DiagramView {
  constructor({ connId, db, schema, table }) {
    Object.assign(this, { connId, db: db ?? null, schema, focusTable: table || null });
    this.conn = app.conn(connId);
    this.title = `${schema || 'main'} diagram`;
    this.iconName = 'plan';
    this.mode = 'keys'; // columns shown: keys | all
    this.view = { x: 40, y: 40, k: 1 };
    this.search = h('input', { class: 'input sm', placeholder: 'Find a table', spellcheck: false, oninput: debounce(() => this.find(), 120), onkeydown: (e) => { if (e.key === 'Enter') this.find(true); } });
    this.bar = h('div', { class: 'view-head' });
    this.note = h('span', { class: 'muted sm' });
    this.svg = el('svg', { class: 'er' });
    this.stage = el('g');
    this.svg.append(this.stage);
    this.host = h('div', { class: 'er-host' }, this.svg);
    this.el = h('div', { class: 'view' }, this.bar, this.host);
    this.wire(); this.drawBar(); this.load();
  }
  spec() { return { connId: this.connId, db: this.db, schema: this.schema, table: this.focusTable }; }
  key() { return `diagram:${this.connId}:${this.db}:${this.schema}`; }
  static keyFor(o) { return `diagram:${o.connId}:${o.db ?? null}:${o.schema}`; }
  context() { return { db: this.db, schema: this.schema, tab: `ER diagram of schema ${this.schema}` }; }

  drawBar() {
    const seg = (key, items) => h('div', { class: 'seg sm' }, items.map(([v, l]) => h('button', { class: this[key] === v ? 'on' : '', onclick: () => { this[key] = v; this.drawBar(); this.build(); } }, l)));
    clear(this.bar).append(engineBadge(this.conn.type, 'sm'), h('b', {}, this.conn.type === 'sqlite' ? this.conn.name : `${this.conn.name} · ${this.schema}`), h('span', { class: 'tb-sep' }), this.search,
      seg('mode', [['keys', 'Keys'], ['all', 'All columns']]),
      this.focusTable ? h('button', { class: 'chip filter-chip', title: 'Show every table', onclick: () => { this.focusTable = null; this.drawBar(); this.build(); } }, icon('filterOn'), `around ${this.focusTable}`, icon('x')) : null,
      this.note, h('span', { class: 'grow' }),
      h('button', { class: 'icon-btn', title: 'Zoom out', onclick: () => this.zoom(1 / 1.25) }, icon('minus')), h('button', { class: 'icon-btn', title: 'Zoom in', onclick: () => this.zoom(1.25) }, icon('plus')),
      h('button', { class: 'btn sm', title: 'Fit everything in the window', onclick: () => this.fit() }, 'Fit'),
      h('button', { class: 'icon-btn', title: 'Read the structure again (⌘R)', onclick: () => this.load(true) }, icon('refresh')),
      h('button', { class: 'icon-btn', title: 'Copy or save', onclick: (e) => this.menu(e) }, icon('export')));
  }
  async load(refresh) {
    this.note.textContent = 'Loading…';
    if (refresh) forgetCatalog(this.connId);
    try {
      await app.connect(this.connId);
      const [cols, rels, objects] = await Promise.all([columnsOf(this.connId, this.db, this.schema), api.meta.relations(this.connId, this.db, this.schema, null, refresh), api.meta.objects(this.connId, this.db, this.schema)]);
      const views = new Set(objects.filter((o) => o.kind === 'view').map((o) => o.name));
      this.tables = Object.fromEntries(Object.entries(cols).filter(([n]) => !views.has(n))); this.rels = rels.filter((r) => r.schema === this.schema && r.ref_schema === this.schema && cols[r.table] && cols[r.ref_table]);
      this.build();
    } catch (e) { this.note.textContent = ''; clear(this.host).append(h('div', { class: 'err-text pad' }, icon('warning'), e.message)); }
  }

  /** Decide what to show, lay it out and draw it. */
  build() {
    if (!this.tables) return;
    const linked = new Map();
    for (const r of this.rels) { linked.set(r.table, (linked.get(r.table) || 0) + 1); linked.set(r.ref_table, (linked.get(r.ref_table) || 0) + 1); }
    let names = Object.keys(this.tables);
    const total = names.length;
    if (this.focusTable) { const near = new Set([this.focusTable]); for (const r of this.rels) { if (r.table === this.focusTable) near.add(r.ref_table); if (r.ref_table === this.focusTable) near.add(r.table); } names = names.filter((n) => near.has(n)); }
    else if (total > MAX) names = names.filter((n) => linked.has(n)).sort((a, b) => linked.get(b) - linked.get(a)).slice(0, MAX);
    this.note.textContent = names.length < total ? `${fmtNum(names.length)} of ${fmtNum(total)} tables${this.focusTable ? '' : ' (the ones with most links)'}` : `${fmtNum(total)} tables · ${fmtNum(this.rels.length)} links`;
    const fks = new Map();
    for (const r of this.rels) for (const c of r.columns) fks.set(`${r.table}\0${c}`, r);
    this.nodes = new Map(names.map((n) => {
      const all = this.tables[n];
      const show = this.mode === 'all' ? all.slice(0, 40) : all.filter(([c, , pk]) => pk || fks.has(`${n}\0${c}`)).slice(0, 14);
      const rows = show.map(([name, type, pk]) => ({ name, type: shortType(type), pk: !!pk, fk: fks.has(`${n}\0${name}`) }));
      const more = all.length - rows.length;
      const w = Math.min(300, Math.max(130, wide(n, 7.4) + 30, ...rows.map((r) => 34 + wide(r.name) + (this.mode === 'all' ? wide(r.type, 5.6) + 14 : 0))));
      return [n, { name: n, rows, more, w, h: HEAD + rows.length * ROW + (more && this.mode === 'all' ? ROW : 0) + 7 }];
    }));
    this.edges = this.rels.filter((r) => this.nodes.has(r.table) && this.nodes.has(r.ref_table));
    const pos = layout(this.nodes, this.edges.map((r) => [r.table, r.ref_table]));
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(this.lsKey()) || '{}'); } catch { /* none */ }
    for (const [n, node] of this.nodes) Object.assign(node, pos.get(n), this.focusTable ? {} : saved[n]);
    this.draw();
    requestAnimationFrame(() => this.fit(true));
  }
  lsKey() { return `pelican.er:${this.key()}:${this.mode}`; }

  draw() {
    this.lines = el('g', { class: 'er-lines' });
    const boxes = el('g');
    for (const node of this.nodes.values()) boxes.append(this.box(node));
    this.stage.replaceChildren(this.lines, boxes);
    this.drawLines();
  }
  box(node) {
    const g = el('g', { class: 'er-t', transform: `translate(${node.x},${node.y})` });
    node.el = g; g.node = node;
    g.append(el('rect', { class: 'er-box', width: node.w, height: node.h, rx: 7 }), el('path', { class: 'er-head', d: `M0,${HEAD}V7q0,-7 7,-7H${node.w - 7}q7,0 7,7V${HEAD}z` }),
      txt(10, 17.5, node.name.length > 38 ? node.name.slice(0, 37) + '…' : node.name, { class: 'er-name' }));
    node.rows.forEach((r, i) => {
      const y = HEAD + i * ROW + 15;
      g.append(txt(10, y, r.pk ? '◆' : r.fk ? '◇' : '', { class: 'er-key' + (r.pk ? ' pk' : '') }), txt(24, y, r.name.length > 32 ? r.name.slice(0, 31) + '…' : r.name, { class: 'er-col' }));
      if (this.mode === 'all') g.append(txt(node.w - 9, y, r.type.length > 20 ? r.type.slice(0, 19) + '…' : r.type, { class: 'er-type', 'text-anchor': 'end' }));
    });
    if (node.more && this.mode === 'all') g.append(txt(24, HEAD + node.rows.length * ROW + 15, `+ ${node.more} more`, { class: 'er-type' }));
    const tip = el('title'); tip.textContent = `${node.name} · ${this.tables[node.name].length} columns\nDouble-click to open`; g.append(tip);
    return g;
  }
  drawLines() {
    const out = [];
    const at = (n, c) => { const i = n.rows.findIndex((r) => r.name === c); return n.y + (i < 0 ? HEAD / 2 : HEAD + i * ROW + ROW / 2 + 1); };
    for (const r of this.edges) {
      const a = this.nodes.get(r.table); const b = this.nodes.get(r.ref_table); // a holds the key, b is referenced
      const ya = at(a, r.columns[0]); const yb = at(b, r.ref_columns[0]);
      let d; let end; let far;
      if (a === b) { const x = a.x + a.w; d = `M${x},${ya}C${x + 46},${ya} ${x + 46},${yb} ${x},${yb}`; end = [x, ya, 1]; far = [x, yb, 1]; } else {
        const right = a.x > b.x + b.w + 10; const left = a.x + a.w + 10 < b.x;
        const sa = right ? -1 : 1; const sb = right ? 1 : left ? -1 : 1;
        const xa = sa < 0 ? a.x : a.x + a.w; const xb = sb < 0 ? b.x : b.x + b.w;
        const c = Math.max(36, Math.abs(xa - xb) / 2);
        d = `M${xa},${ya}C${xa + sa * c},${ya} ${xb + sb * c},${yb} ${xb},${yb}`; end = [xa, ya, sa]; far = [xb, yb, sb];
      }
      // crow's foot at the "many" side, a bar at the "one" side
      const g = el('g', { class: 'er-line', 'data-a': r.table, 'data-b': r.ref_table }, el('path', { d }), el('path', { d: `M${end[0]},${end[1] - 5}L${end[0] + end[2] * 9},${end[1]}L${end[0]},${end[1] + 5}` }), el('path', { d: `M${far[0] + far[2] * 7},${far[1] - 5}v10` }));
      const tip = el('title'); tip.textContent = `${r.table}.${r.columns.join(', ')} → ${r.ref_table}.${r.ref_columns.join(', ')}${r.on_delete ? `\nON DELETE ${r.on_delete}` : ''}`; g.append(tip);
      out.push(g);
    }
    this.lines.replaceChildren(...out);
  }

  // ---------- moving around ----------
  apply() { this.stage.setAttribute('transform', `translate(${this.view.x},${this.view.y}) scale(${this.view.k})`); }
  bounds() { const n = [...this.nodes.values()]; return { x0: Math.min(...n.map((a) => a.x)), y0: Math.min(...n.map((a) => a.y)), x1: Math.max(...n.map((a) => a.x + a.w)), y1: Math.max(...n.map((a) => a.y + a.h)) }; }
  fit(first) {
    if (!this.nodes?.size || !this.host.clientWidth) return;
    const b = this.bounds(); const W = this.host.clientWidth; const H = this.host.clientHeight; const pad = 30;
    const k = Math.min(1.1, (W - pad * 2) / (b.x1 - b.x0), (H - pad * 2) / (b.y1 - b.y0));
    const kk = first ? Math.max(k, 0.45) : Math.max(k, 0.05); // don't open so small that nothing can be read
    this.view = { k: kk, x: kk > k ? pad - b.x0 * kk : (W - (b.x1 - b.x0) * kk) / 2 - b.x0 * kk, y: kk > k ? pad - b.y0 * kk : (H - (b.y1 - b.y0) * kk) / 2 - b.y0 * kk };
    this.apply();
  }
  zoom(f, cx = this.host.clientWidth / 2, cy = this.host.clientHeight / 2) { const v = this.view; const k = Math.max(0.05, Math.min(3, v.k * f)); this.view = { k, x: cx - ((cx - v.x) / v.k) * k, y: cy - ((cy - v.y) / v.k) * k }; this.apply(); }
  find(go) {
    const q = this.search.value.trim().toLowerCase();
    let first = null;
    for (const n of this.nodes?.values() || []) { const hit = !!q && n.name.toLowerCase().includes(q); n.el.classList.toggle('hit', hit); if (hit && (!first || n.name.length < first.name.length)) first = n; }
    this.svg.classList.toggle('dim', !!first);
    if (first && (go || q.length > 2)) { const k = Math.max(this.view.k, 0.8); this.view = { k, x: this.host.clientWidth / 2 - (first.x + first.w / 2) * k, y: this.host.clientHeight / 2 - (first.y + first.h / 2) * k }; this.apply(); }
    if (go && !first && q && this.tables[q]) { this.focusTable = q; this.drawBar(); this.build(); } // a table that is not drawn
  }
  wire() {
    this.host.addEventListener('wheel', (e) => {
      e.preventDefault();
      const b = this.host.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) this.zoom(Math.exp(-e.deltaY * 0.01), e.clientX - b.left, e.clientY - b.top); // pinch comes as ctrl + wheel
      else { this.view.x -= e.deltaX; this.view.y -= e.deltaY; this.apply(); }
    }, { passive: false });
    this.svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const g = e.target.closest('.er-t'); const n = g?.node;
      const from = { x: e.clientX, y: e.clientY, vx: this.view.x, vy: this.view.y, nx: n?.x, ny: n?.y };
      this.svg.setPointerCapture(e.pointerId);
      if (n) g.parentNode.append(g);
      let raf = 0; let moved = false;
      const move = (ev) => {
        const dx = ev.clientX - from.x; const dy = ev.clientY - from.y;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
        moved = true;
        if (n) { n.x = from.nx + dx / this.view.k; n.y = from.ny + dy / this.view.k; raf ||= requestAnimationFrame(() => { raf = 0; g.setAttribute('transform', `translate(${n.x},${n.y})`); this.drawLines(); }); }
        else { this.view.x = from.vx + dx; this.view.y = from.vy + dy; this.apply(); }
      };
      const up = () => {
        this.svg.removeEventListener('pointermove', move); this.svg.removeEventListener('pointerup', up);
        if (n && moved && !this.focusTable) try { const s = JSON.parse(localStorage.getItem(this.lsKey()) || '{}'); s[n.name] = { x: Math.round(n.x), y: Math.round(n.y) }; localStorage.setItem(this.lsKey(), JSON.stringify(s)); } catch { /* private */ }
      };
      this.svg.addEventListener('pointermove', move); this.svg.addEventListener('pointerup', up);
    });
    const nodeOf = (e) => e.target.closest('.er-t')?.node;
    this.svg.addEventListener('pointerover', (e) => this.light(nodeOf(e)?.name));
    this.svg.addEventListener('pointerleave', () => this.light(null));
    this.svg.addEventListener('dblclick', (e) => { const n = nodeOf(e); if (n) this.open(n.name); });
    this.svg.addEventListener('contextmenu', (e) => {
      const n = nodeOf(e);
      contextMenu(e, n ? [{ label: `Open ${n.name}`, icon: 'table', onClick: () => this.open(n.name) }, { label: 'Open structure', icon: 'column', onClick: () => this.open(n.name, 'columns') },
        { label: 'Show only what it is linked to', icon: 'filter', onClick: () => { this.focusTable = n.name; this.drawBar(); this.build(); } }, '-', { label: 'Copy name', icon: 'copy', onClick: () => api.clipboard.write(n.name) }]
        : [{ label: 'Fit in the window', onClick: () => this.fit() }, { label: 'Arrange again', icon: 'refresh', onClick: () => { localStorage.removeItem(this.lsKey()); this.build(); } }]);
    });
  }
  /** Bring the links of one table forward. */
  light(name) {
    if (name === this.lit) return;
    this.lit = name;
    const near = new Set([name]);
    for (const l of this.lines?.children || []) { const on = !!name && (l.dataset.a === name || l.dataset.b === name); l.classList.toggle('on', on); if (on) { near.add(l.dataset.a); near.add(l.dataset.b); } }
    this.svg.classList.toggle('lit', !!name);
    for (const n of this.nodes?.values() || []) n.el.classList.toggle('near', !!name && near.has(n.name));
  }
  open(table, tab) { app.emit('open-table', { connId: this.connId, db: this.db, schema: this.schema, table, kind: 'table', ...(tab ? { tab } : {}) }); }

  // ---------- export ----------
  /** The drawing on its own: styles are written in, because they come from the page's stylesheet. */
  toSvg() {
    const b = this.bounds(); const pad = 24;
    const s = this.svg.cloneNode(true);
    s.removeAttribute('class');
    const [w, hh] = [b.x1 - b.x0 + pad * 2, b.y1 - b.y0 + pad * 2];
    s.setAttribute('xmlns', NS); s.setAttribute('width', w); s.setAttribute('height', hh); s.setAttribute('viewBox', `0 0 ${w} ${hh}`);
    s.firstChild.setAttribute('transform', `translate(${pad - b.x0},${pad - b.y0})`);
    const from = [...this.stage.querySelectorAll('*')]; const to = [...s.firstChild.querySelectorAll('*')];
    from.forEach((x, i) => { const c = getComputedStyle(x); for (const k of ['fill', 'stroke', 'stroke-width', 'font-size', 'font-weight', 'font-family']) { const v = c.getPropertyValue(k); if (v) to[i].setAttribute(k, v); } to[i].removeAttribute('class'); });
    s.prepend(el('rect', { width: w, height: hh, fill: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() }));
    return { text: new XMLSerializer().serializeToString(s), w, h: hh };
  }
  mermaid() {
    const id = (n) => n.replace(/\W/g, '_');
    const rows = [...this.nodes.values()].map((n) => `  ${id(n.name)} {\n${this.tables[n.name].slice(0, 60).map(([c, t, pk]) => `    ${id(t.replace(/\(.*$/, '')) || 'unknown'} ${id(c)}${pk ? ' PK' : ''}`).join('\n')}\n  }`);
    return `erDiagram\n${this.edges.map((r) => `  ${id(r.ref_table)} ||--o{ ${id(r.table)} : "${r.columns.join(', ')}"`).join('\n')}\n${rows.join('\n')}\n`;
  }
  menu(e) {
    const name = `${this.conn.name}-${this.schema}-diagram`.replace(/[^\w.-]+/g, '_');
    const png = async () => {
      const { text, w, h: hh } = this.toSvg();
      const scale = Math.min(2, 8000 / Math.max(w, hh));
      const img = new Image(); img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text); await img.decode();
      const c = document.createElement('canvas'); c.width = w * scale; c.height = hh * scale; c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/png');
    };
    const saved = (p) => { if (p) toast(`Saved ${p.split('/').pop()}`, 'ok'); };
    contextMenu({ anchor: e.currentTarget }, [
      { label: 'Copy as image', icon: 'copy', onClick: async () => { await api.clipboard.png(await png()); toast('Diagram copied', 'ok', 1500); } },
      { label: 'Copy as Mermaid', icon: 'code', onClick: () => { api.clipboard.write(this.mermaid()); toast('Copied. Paste it in a ```mermaid block (GitHub, GitLab, Notion…).', 'ok', 3000); } },
      '-', { label: 'Save as SVG…', icon: 'download', onClick: async () => saved(await api.file.save({ name: name + '.svg', content: this.toSvg().text, filters: [{ name: 'SVG', extensions: ['svg'] }] })) },
      { label: 'Save as PNG…', icon: 'download', onClick: async () => { const u = await png(); saved(await api.file.binary({ name: name + '.png', data: Uint8Array.from(atob(u.split(',')[1]), (x) => x.charCodeAt(0)) })); } },
    ]);
  }
  command(cmd) {
    if (cmd === 'refresh') { this.load(true); return true; }
    if (cmd === 'find') { this.search.focus(); return true; }
    return false;
  }
  shown() { if (!this.fitted && this.nodes) { this.fitted = true; this.fit(true); } }
  destroy() {}
}
