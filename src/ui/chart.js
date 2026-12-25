// Charts from query results, drawn as SVG: bars, lines, areas, scatter plots and shares of a whole.
// Used by the Chart view of a result and by charts in the agent's answers.
import { h, icon, clear, fmtNum } from './h.js';
import { contextMenu, toast } from './overlay.js';
import { api, app } from '../app.js';

const NS = 'http://www.w3.org/2000/svg';
const MAX_SERIES = 8; // the palette has eight colours; anything beyond is grouped
const MAX_CATS = 60;
const NUM = /^(int|integer|int2|int4|int8|smallint|bigint|tinyint|mediumint|serial|bigserial|numeric|decimal|float|float4|float8|double|real|money|number|decfloat)/i;
const DATE = /^\d{4}-\d{2}(-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?)?$/;

const num = (v) => { if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const time = (v) => { const s = String(v); if (!DATE.test(s)) return null; const t = Date.parse(s.length <= 7 ? s + '-01' : s.replace(' ', 'T').replace(/(T.*[+-]\d{2})$/, '$1:00')); return Number.isNaN(t) ? null : t; };
const text = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v));
const FULL = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const el = (tag, attrs = {}, ...kids) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v); for (const k of kids) e.append(k); return e; };
const label = (x, y, s, attrs = {}) => { const t = el('text', { x, y, 'font-size': 11, 'font-family': 'inherit', ...attrs }); t.textContent = s; return t; };
let pen; const widths = new Map();
/** How wide an 11 px label is. */
const wide = (s) => {
  const k = String(s);
  if (!widths.has(k)) { if (!pen) { pen = document.createElement('canvas').getContext('2d'); pen.font = '500 11px -apple-system, BlinkMacSystemFont, "Sukhumvit Set", sans-serif'; } if (widths.size > 5000) widths.clear(); widths.set(k, pen.measureText(k).width); }
  return widths.get(k);
};

/** A first guess: a date column makes a line, a short text column makes bars, two numbers make a scatter plot. */
export function guessSpec(columns, rows) {
  const some = rows.slice(0, 300);
  const kind = columns.map((c, i) => {
    const v = some.map((r) => r[i]).filter((x) => x !== null && x !== undefined);
    if (!v.length) return 'empty';
    if (v.every((x) => time(x) !== null)) return 'time';
    return (NUM.test(c.type || '') || v.every((x) => typeof x === 'number')) && v.every((x) => num(x) !== null) ? 'num' : 'text';
  });
  const idLike = (i) => /(^|_)(id|no|code|year|month)$/i.test(columns[i].name);
  const nums = kind.map((k, i) => (k === 'num' ? i : -1)).filter((i) => i >= 0);
  const y = nums.filter((i) => !idLike(i));
  const t = kind.indexOf('time');
  const few = kind.findIndex((k, i) => k === 'text' && new Set(some.map((r) => text(r[i]))).size <= 40);
  const x = t >= 0 ? t : few >= 0 ? few : nums.find((i) => idLike(i)) ?? kind.findIndex((k) => k !== 'empty');
  const ys = y.filter((i) => i !== x);
  const names = (list) => list.map((i) => columns[i].name);
  if (t < 0 && few < 0 && y.length >= 2) return { type: 'scatter', x: columns[y[0]].name, y: names(y.slice(1, 2)), series: null, agg: 'none' };
  const series = t >= 0 && few >= 0 && ys.length === 1 && new Set(some.map((r) => text(r[few]))).size <= MAX_SERIES ? columns[few].name : null;
  const dup = new Set(rows.map((r) => text(r[x]) + (series ? '\0' + text(r[few]) : ''))).size < rows.length;
  return { type: t >= 0 ? 'line' : 'bar', x: columns[Math.max(0, x)]?.name, y: names(ys.slice(0, 1)), series, agg: !ys.length ? 'count' : dup ? 'sum' : 'none' };
}

/** Rows → { cats: [x values], series: [{ name, values }] , notes }. The order of the rows is kept. */
function shape({ columns, rows, x, y, series, agg = 'none', type }) {
  const at = (n) => columns.findIndex((c) => c.name === n);
  const xi = at(x); const si = series ? at(series) : -1; const yi = (y || []).map(at).filter((i) => i >= 0);
  const notes = [];
  const count = agg === 'count' || !yi.length;
  if (type === 'scatter') {
    const groups = new Map();
    for (const r of rows) { const a = time(r[xi]) ?? num(r[xi]); const b = num(r[yi[0]]); if (a === null || b === null) continue; const k = si < 0 ? '' : text(r[si]); if (!groups.has(k)) groups.set(k, []); groups.get(k).push([a, b, r]); }
    // three colours are all that stay apart when any two points can touch
    if (groups.size > 3) { notes.push(`${series} has ${groups.size} values; colours only work for up to 3 here`); return { points: [{ name: '', values: [...groups.values()].flat() }], notes, time: rows.some((r) => time(r[xi]) !== null) }; }
    return { points: [...groups].map(([name, values]) => ({ name, values })), notes, time: rows.some((r) => time(r[xi]) !== null) };
  }
  const cats = new Map(); const lines = new Map();
  const add = (name, cat, v) => {
    if (!cats.has(cat)) cats.set(cat, cats.size);
    if (!lines.has(name)) lines.set(name, new Map());
    const m = lines.get(name); const e = m.get(cat);
    if (count) m.set(cat, { n: (e?.n || 0) + 1, sum: (e?.sum || 0) + 1 });
    else if (v !== null) m.set(cat, { n: (e?.n || 0) + 1, sum: (e?.sum || 0) + v });
  };
  for (const r of rows) {
    const cat = text(r[xi]);
    if (count) add(si < 0 ? 'Rows' : text(r[si]), cat, 1);
    else for (const i of yi) add(si < 0 ? columns[i].name : yi.length > 1 ? `${text(r[si])} · ${columns[i].name}` : text(r[si]), cat, num(r[i]));
  }
  let names = [...cats.keys()];
  if (names.length > MAX_CATS && type === 'bar' && names.some((n) => time(n) === null)) {
    if (agg !== 'none') { const total = (c) => [...lines.values()].reduce((a, m) => a + (m.get(c)?.sum || 0), 0); names.sort((a, b) => total(b) - total(a)); }
    notes.push(`${agg !== 'none' ? 'the biggest' : 'the first'} ${MAX_CATS} of ${fmtNum(names.length)} values of ${x}`);
    names = names.slice(0, MAX_CATS);
  }
  let out = [...lines].map(([name, m]) => ({ name, values: names.map((c) => { const e = m.get(c); return !e ? null : agg === 'avg' ? e.sum / e.n : e.sum; }) }));
  if (out.length > MAX_SERIES) {
    const size = (s) => s.values.reduce((a, v) => a + Math.abs(v || 0), 0);
    const big = [...out].sort((a, b) => size(b) - size(a)).slice(0, MAX_SERIES - 1);
    const rest = out.filter((s) => !big.includes(s));
    out = [...out.filter((s) => big.includes(s)), ...(agg === 'avg' || type === 'line' ? [] : [{ name: `Other (${rest.length})`, values: names.map((_, i) => rest.reduce((a, s) => a + (s.values[i] || 0), 0)) }])];
    notes.push(agg === 'avg' || type === 'line' ? `the ${MAX_SERIES - 1} biggest of ${big.length + rest.length} series` : `${rest.length} small series are grouped as Other`);
  }
  if (agg === 'none' && rows.length > names.length * out.length) notes.push('rows with the same x were added up');
  return { cats: names, series: out, notes };
}

/** Round numbers that cover lo…hi in about n steps. */
function ticks(lo, hi, n) {
  if (lo === hi) { hi = lo + (Math.abs(lo) || 1); }
  const raw = (hi - lo) / Math.max(1, n); const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let v = Math.floor(lo / step) * step; v < hi + step * 0.999; v += step) out.push(+v.toPrecision(12));
  return out;
}
const UNITS = [['second', 1e3], ['minute', 6e4], ['hour', 36e5], ['day', 864e5], ['week', 6048e5], ['month', 2.63e9], ['quarter', 7.89e9], ['year', 3.156e10], ['decade', 3.156e11]];
function timeTicks(lo, hi, n) {
  const unit = (UNITS.find(([, ms]) => (hi - lo) / ms <= n) || UNITS[UNITS.length - 1])[0];
  const d = new Date(lo); const out = [];
  const floor = { second: () => d.setUTCMilliseconds(0), minute: () => d.setUTCSeconds(0, 0), hour: () => d.setUTCMinutes(0, 0, 0), day: () => d.setUTCHours(0, 0, 0, 0), week: () => { d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); }, month: () => { d.setUTCHours(0, 0, 0, 0); d.setUTCDate(1); }, quarter: () => { d.setUTCHours(0, 0, 0, 0); d.setUTCMonth(Math.floor(d.getUTCMonth() / 3) * 3, 1); }, year: () => { d.setUTCHours(0, 0, 0, 0); d.setUTCMonth(0, 1); }, decade: () => { d.setUTCHours(0, 0, 0, 0); d.setUTCFullYear(Math.floor(d.getUTCFullYear() / 10) * 10, 0, 1); } };
  const next = { second: () => d.setUTCSeconds(d.getUTCSeconds() + 1), minute: () => d.setUTCMinutes(d.getUTCMinutes() + 1), hour: () => d.setUTCHours(d.getUTCHours() + 1), day: () => d.setUTCDate(d.getUTCDate() + 1), week: () => d.setUTCDate(d.getUTCDate() + 7), month: () => d.setUTCMonth(d.getUTCMonth() + 1), quarter: () => d.setUTCMonth(d.getUTCMonth() + 3), year: () => d.setUTCFullYear(d.getUTCFullYear() + 1), decade: () => d.setUTCFullYear(d.getUTCFullYear() + 10) };
  floor[unit]();
  while (+d <= hi && out.length < 100) { if (+d >= lo) out.push(+d); next[unit](); }
  const f = (o) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...o });
  const fmt = { second: f({ minute: '2-digit', second: '2-digit' }), minute: f({ hour: '2-digit', minute: '2-digit' }), hour: f({ hour: '2-digit', minute: '2-digit' }), day: f({ day: 'numeric', month: 'short' }), week: f({ day: 'numeric', month: 'short' }), month: f({ month: 'short', year: '2-digit' }), quarter: f({ month: 'short', year: '2-digit' }), year: f({ year: 'numeric' }), decade: f({ year: 'numeric' }) }[unit];
  return out.map((t) => [t, fmt.format(t)]);
}

/** Draw into host and keep it fitted. Returns { svg(), destroy() }. */
export function drawChart(host, spec, { height } = {}) {
  const root = h('div', { class: 'viz' });
  host.append(root);
  let tip; let current;
  const css = (n) => getComputedStyle(root).getPropertyValue(n).trim();
  const showTip = (e, title, rows) => {
    tip ||= document.body.appendChild(h('div', { class: 'viz-tip' }));
    clear(tip).append(h('div', { class: 'viz-tip-t' }, title), rows.map((r) => h('div', { class: 'viz-tip-r' }, h('i', { style: { background: r.color } }), h('b', {}, r.value), h('span', {}, r.name))));
    tip.style.display = '';
    const b = tip.getBoundingClientRect();
    tip.style.left = (e.clientX + 14 + b.width > window.innerWidth ? e.clientX - b.width - 14 : e.clientX + 14) + 'px';
    tip.style.top = Math.max(8, Math.min(window.innerHeight - b.height - 8, e.clientY - b.height / 2)) + 'px';
  };
  const hideTip = () => { if (tip) tip.style.display = 'none'; };

  function draw() {
    const W = Math.floor(root.clientWidth); if (!W) return;
    const box = getComputedStyle(host);
    const H0 = height || Math.max(180, Math.floor(host.clientHeight - parseFloat(box.paddingTop) - parseFloat(box.paddingBottom)));
    hideTip(); clear(root);
    const C = { surface: css('--bg'), text: css('--text-2'), muted: css('--muted'), grid: css('--viz-grid'), series: Array.from({ length: MAX_SERIES }, (_, i) => css(`--viz-${i + 1}`)) };
    const data = shape(spec);
    const list = data.series || data.points;
    const title = spec.title ? h('div', { class: 'viz-title' }, spec.title) : null;
    const legend = list.length > 1 ? h('div', { class: 'viz-legend' }, list.map((s, i) => h('span', {}, h('i', { class: spec.type === 'line' ? 'line' : '', style: { background: C.series[i] } }), s.name))) : null;
    const notes = data.notes.length ? h('div', { class: 'viz-note' }, 'Shown: ' + data.notes.join('; ') + '.') : null;
    root.append(...[title, legend].filter(Boolean));
    const H = Math.max(150, H0 - (title ? 24 : 0) - (legend ? 24 : 0) - (notes ? 20 : 0));
    const empty = spec.type === 'scatter' ? !list.some((s) => s.values.length) : !data.cats.length || !list.some((s) => s.values.some((v) => v !== null));
    if (empty) { root.append(h('div', { class: 'viz-empty muted' }, 'There are no numbers to draw. Pick a numeric column for Y.')); return; }
    const svg = (spec.type === 'scatter' ? scatter : spec.type === 'share' ? share : spec.type === 'bar' && lying(data, W) ? bars : columns)(data, W, H, C);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `${spec.title || 'Chart'}: ${(spec.y || []).join(', ') || 'number of rows'} by ${spec.x}`);
    root.append(svg);
    if (notes) root.append(notes);
    current = svg;
  }
  // long names read better beside horizontal bars
  const lying = (d, W) => d.series.length <= 3 && !d.cats.every((c) => time(c) !== null) && (d.cats.reduce((a, c) => a + wide(c.slice(0, 24)), 0) + d.cats.length * 14 > W - 60) && d.cats.length <= MAX_CATS;
  const frame = (W, H) => el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, xmlns: NS });
  const yAxis = (svg, C, lo, hi, x0, x1, top, bottom) => {
    const tk = ticks(Math.min(0, lo), Math.max(0, hi), Math.max(2, Math.round((bottom - top) / 48)));
    const a = tk[0]; const b = tk[tk.length - 1];
    const fmt = Math.max(Math.abs(a), Math.abs(b)) >= 10000 ? COMPACT : FULL;
    const names = tk.map((t) => fmt.format(t));
    const left = x0 + Math.max(...names.map(wide)) + 10;
    const y = (v) => bottom - ((v - a) / (b - a)) * (bottom - top);
    tk.forEach((t, i) => { svg.append(el('line', { x1: left, x2: x1, y1: Math.round(y(t)) + 0.5, y2: Math.round(y(t)) + 0.5, stroke: t === 0 ? C.muted : C.grid, 'stroke-opacity': t === 0 ? 0.6 : 1 }), label(left - 8, y(t) + 4, names[i], { 'text-anchor': 'end', fill: C.muted })); });
    return { y, left };
  };
  /** A bar with a rounded end away from the baseline. */
  const bar = (x, y, w, len, dir) => { // dir: up | down | right | left
    const r = Math.min(4, w / 2, Math.abs(len));
    if (dir === 'up') return `M${x},${y}v${-(len - r)}q0,${-r} ${r},${-r}h${w - 2 * r}q${r},0 ${r},${r}v${len - r}z`;
    if (dir === 'down') return `M${x},${y}v${len - r}q0,${r} ${r},${r}h${w - 2 * r}q${r},0 ${r},${-r}v${-(len - r)}z`;
    if (dir === 'right') return `M${x},${y}h${len - r}q${r},0 ${r},${r}v${w - 2 * r}q0,${r} ${-r},${r}h${-(len - r)}z`;
    return `M${x},${y}h${-(len - r)}q${-r},0 ${-r},${r}v${w - 2 * r}q0,${r} ${r},${r}h${len - r}z`;
  };

  /** Columns, lines and areas over a shared x axis, with one readout for every series at the pointer. */
  function columns(d, W, H, C) {
    const svg = frame(W, H);
    const kind = spec.type; const n = d.cats.length;
    const stacked = kind === 'area' || (kind === 'bar' && d.series.length > 3);
    const sums = d.cats.map((_, i) => d.series.reduce((a, s) => { const v = s.values[i] || 0; return v >= 0 ? [a[0], a[1] + v] : [a[0] + v, a[1]]; }, [0, 0]));
    const all = d.series.flatMap((s) => s.values).filter((v) => v !== null);
    const lo = stacked ? Math.min(...sums.map((s) => s[0])) : Math.min(...all); const hi = stacked ? Math.max(...sums.map((s) => s[1])) : Math.max(...all);
    const times = d.cats.map(time); const isTime = kind !== 'bar' && n > 1 && times.every((t) => t !== null);
    const top = 12; const bottom = H - 26; const right = W - (kind === 'bar' ? 8 : 48);
    const { y, left } = yAxis(svg, C, lo, hi, 0, right, top, bottom);
    const t0 = Math.min(...times); const t1 = Math.max(...times);
    const band = (right - left) / n;
    const px = isTime ? (i) => left + 6 + ((times[i] - t0) / (t1 - t0 || 1)) * (right - left - 12) : (i) => left + band * (i + 0.5);
    // x labels, as many as fit without touching
    if (isTime) for (const [t, s] of timeTicks(t0, t1, Math.max(2, Math.floor((right - left) / 70)))) svg.append(label(left + 6 + ((t - t0) / (t1 - t0)) * (right - left - 12), H - 8, s, { 'text-anchor': 'middle', fill: C.muted }));
    else {
      const names = d.cats.map((c) => (c.length > 16 ? c.slice(0, 15) + '…' : c));
      const every = Math.max(1, Math.ceil((Math.max(...names.map(wide)) + 10) / band));
      names.forEach((s, i) => { if (i % every === 0) svg.append(label(px(i), H - 8, s, { 'text-anchor': 'middle', fill: C.muted })); });
    }
    const marks = el('g');
    const cross = el('line', { y1: top, y2: bottom, stroke: C.muted, 'stroke-opacity': 0.7, visibility: 'hidden' });
    svg.append(cross, marks);
    if (kind === 'bar') {
      const k = stacked ? 1 : d.series.length;
      const w = Math.max(1, Math.min(24, (band * 0.76 - (k - 1) * 2) / k));
      for (let i = 0; i < n; i++) {
        const x0 = px(i) - (w * k + (k - 1) * 2) / 2;
        let up = 0; let down = 0;
        const lastPos = stacked ? d.series.map((s) => (s.values[i] || 0) > 0).lastIndexOf(true) : -1;
        d.series.forEach((s, j) => {
          const v = s.values[i];
          if (v === null || v === 0) return;
          const x = stacked ? x0 : x0 + j * (w + 2);
          const from = stacked ? (v > 0 ? up : down) : 0;
          if (v > 0) up += v; else down += v;
          const a = y(from); const b = y(from + v);
          const len = Math.max(1, Math.abs(a - b) - (stacked && from !== 0 ? 2 : 0));
          marks.append(el('path', { d: stacked && v > 0 && j !== lastPos ? `M${x},${a - (from ? 2 : 0)}h${w}v${-len}h${-w}z` : bar(x, v > 0 ? a - (stacked && from ? 2 : 0) : a, w, len, v > 0 ? 'up' : 'down'), fill: C.series[j], 'data-i': i }));
        });
      }
      if (d.series.length === 1 && n > 1) { const v = d.series[0].values; const m = v.reduce((b, x, i) => (x !== null && (b < 0 || x > v[b]) ? i : b), -1); if (m >= 0 && v[m] > 0) marks.append(label(px(m), y(v[m]) - 5, (Math.abs(v[m]) >= 10000 ? COMPACT : FULL).format(v[m]), { 'text-anchor': 'middle', fill: C.text, 'font-weight': 600 })); }
    } else {
      const base = d.cats.map(() => 0);
      const ends = [];
      d.series.forEach((s, j) => {
        const pts = s.values.map((v, i) => (v === null && !stacked ? null : [px(i), y(base[i] + (v || 0)), y(base[i])]));
        const runs = pts.reduce((a, p) => { if (!p) a.push([]); else a[a.length - 1].push(p); return a; }, [[]]).filter((r) => r.length);
        for (const r of runs) {
          const line = r.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
          if (kind === 'area') marks.append(el('path', { d: `${line}${[...r].reverse().map((p) => `L${p[0].toFixed(1)},${p[2].toFixed(1)}`).join('')}z`, fill: C.series[j], 'fill-opacity': d.series.length > 1 ? 0.28 : 0.12 }));
          marks.append(el('path', { d: line, fill: 'none', stroke: C.series[j], 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
          if (r.length === 1) marks.append(el('circle', { cx: r[0][0], cy: r[0][1], r: 4, fill: C.series[j] }));
        }
        if (stacked) s.values.forEach((v, i) => { base[i] += v || 0; });
        const last = s.values.reduce((b, v, i) => (v !== null ? i : b), -1);
        if (last >= 0 && d.series.length <= 4) ends.push([px(last), pts[last][1], s.values[last], j]);
      });
      // the last value at the end of each line, unless two would touch
      ends.sort((a, b) => a[1] - b[1]);
      ends.forEach((e, i) => { marks.append(el('circle', { cx: e[0], cy: e[1], r: 4, fill: C.series[e[3]], stroke: C.surface, 'stroke-width': 2 })); if (!i || e[1] - ends[i - 1][1] > 13) marks.append(label(e[0] + 8, e[1] + 4, COMPACT.format(e[2]), { fill: C.text, 'font-weight': 600 })); });
    }
    const hit = el('rect', { x: left, y: 0, width: Math.max(1, right - left + 40), height: H, fill: 'transparent' });
    const dots = el('g'); svg.append(dots, hit);
    hit.addEventListener('pointermove', (e) => {
      const x = e.clientX - svg.getBoundingClientRect().left;
      let i = isTime ? times.reduce((b, _, k) => (Math.abs(px(k) - x) < Math.abs(px(b) - x) ? k : b), 0) : Math.floor((x - left) / band);
      i = Math.max(0, Math.min(n - 1, i));
      cross.setAttribute('visibility', kind === 'bar' ? 'hidden' : 'visible'); cross.setAttribute('x1', px(i)); cross.setAttribute('x2', px(i));
      marks.querySelectorAll('[data-i]').forEach((m) => m.setAttribute('fill-opacity', +m.dataset.i === i ? 1 : 0.55));
      dots.replaceChildren();
      if (kind !== 'bar') { let acc = 0; d.series.forEach((s, j) => { const v = s.values[i]; if (v === null) return; acc += v; dots.append(el('circle', { cx: px(i), cy: y(stacked ? acc : v), r: 4, fill: C.series[j], stroke: C.surface, 'stroke-width': 2 })); }); }
      showTip(e, d.cats[i], d.series.map((s, j) => ({ name: s.name, value: s.values[i] === null ? '–' : FULL.format(s.values[i]), color: C.series[j] })));
    });
    hit.addEventListener('pointerleave', () => { hideTip(); cross.setAttribute('visibility', 'hidden'); dots.replaceChildren(); marks.querySelectorAll('[data-i]').forEach((m) => m.setAttribute('fill-opacity', 1)); });
    return svg;
  }

  /** Horizontal bars, one row per name, with the value at the tip. */
  function bars(d, W, _H, C) {
    const k = d.series.length; const thick = k > 1 ? 12 : 16; const rowH = k * thick + (k - 1) * 2 + 10;
    const H = d.cats.length * rowH + 8;
    const svg = frame(W, H);
    const names = d.cats.map((c) => (c.length > 28 ? c.slice(0, 27) + '…' : c));
    const left = Math.min(W * 0.42, Math.max(...names.map(wide)) + 12);
    const all = d.series.flatMap((s) => s.values).filter((v) => v !== null);
    const lo = Math.min(0, ...all); const hi = Math.max(0, ...all);
    const fmt = (v) => (Math.abs(v) >= 1e6 ? COMPACT : FULL).format(v);
    const room = Math.max(...all.map((v) => wide(fmt(v)))) + 10;
    const x = (v) => left + ((v - lo) / (hi - lo || 1)) * (W - left - room);
    d.cats.forEach((c, i) => {
      const g = el('g');
      const y0 = i * rowH + 9;
      g.append(el('rect', { x: 0, y: y0 - 5, width: W, height: rowH, fill: 'transparent' }), label(left - 8, y0 + (rowH - 10) / 2 + 4, names[i], { 'text-anchor': 'end', fill: C.text }));
      d.series.forEach((s, j) => {
        const v = s.values[i];
        if (v === null) return;
        const len = Math.max(1, Math.abs(x(v) - x(0))); const y = y0 + j * (thick + 2);
        g.append(el('path', { d: bar(x(0), y, thick, len, v < 0 ? 'left' : 'right'), fill: C.series[j], class: 'mark' }), label(Math.max(x(v), x(0)) + 6, y + thick / 2 + 4, fmt(v), { fill: C.text }));
      });
      g.addEventListener('pointermove', (e) => { g.classList.add('hot'); showTip(e, c, d.series.map((s, j) => ({ name: s.name, value: s.values[i] === null ? '–' : FULL.format(s.values[i]), color: C.series[j] }))); });
      g.addEventListener('pointerleave', () => { g.classList.remove('hot'); hideTip(); });
      svg.append(g);
    });
    svg.append(el('line', { x1: Math.round(x(0)) + 0.5, x2: Math.round(x(0)) + 0.5, y1: 0, y2: H, stroke: C.muted, 'stroke-opacity': 0.6 }));
    return svg;
  }

  /** Parts of a whole: one segmented bar with a legend that names the parts. */
  function share(d, W, _H, C) {
    let parts = d.cats.map((c, i) => ({ name: c, v: Math.max(0, d.series[0].values[i] || 0) })).filter((p) => p.v > 0).sort((a, b) => b.v - a.v);
    if (parts.length > 6) parts = [...parts.slice(0, 5), { name: `Other (${parts.length - 5})`, v: parts.slice(5).reduce((a, p) => a + p.v, 0) }];
    const total = parts.reduce((a, p) => a + p.v, 0);
    const pct = (v) => `${(v / total * 100).toFixed(v / total < 0.1 ? 1 : 0)}%`;
    const cols = Math.max(1, Math.floor(W / 190));
    const H = 28 + 14 + Math.ceil(parts.length / cols) * 20;
    const svg = frame(W, H);
    let x = 0;
    parts.forEach((p, i) => {
      const w = Math.max(2, (p.v / total) * (W - (parts.length - 1) * 2));
      const g = el('g', {}, el('rect', { x, y: 0, width: w, height: 28, rx: 4, fill: C.series[i], class: 'mark' }));
      if (w > wide(pct(p.v)) + 14) g.append(label(x + 7, 18.5, pct(p.v), { fill: ['#fff', '#111', '#111', '#111', '#111', '#fff'][i], 'font-weight': 600 }));
      g.addEventListener('pointermove', (e) => { g.classList.add('hot'); showTip(e, p.name, [{ name: pct(p.v), value: FULL.format(p.v), color: C.series[i] }]); });
      g.addEventListener('pointerleave', () => { g.classList.remove('hot'); hideTip(); });
      const lx = (i % cols) * (W / cols); const ly = 28 + 14 + Math.floor(i / cols) * 20;
      svg.append(g, el('rect', { x: lx, y: ly, width: 10, height: 10, rx: 2.5, fill: C.series[i] }), label(lx + 16, ly + 9, p.name.length > 20 ? p.name.slice(0, 19) + '…' : p.name, { fill: C.text }));
      x += w + 2;
    });
    return svg;
  }

  function scatter(d, W, H, C) {
    const svg = frame(W, H);
    const pts = d.points.flatMap((s, j) => s.values.map(([a, b, r]) => ({ a, b, r, j })));
    const top = 12; const bottom = H - 26; const right = W - 14;
    const ys = pts.map((p) => p.b); const xs = pts.map((p) => p.a);
    const min = (l) => l.reduce((m, v) => Math.min(m, v), Infinity); const max = (l) => l.reduce((m, v) => Math.max(m, v), -Infinity);
    const { y, left } = yAxis(svg, C, min(ys), max(ys), 0, right, top, bottom);
    const xt = d.time ? null : ticks(min(xs), max(xs), Math.max(2, Math.floor((right - left) / 90)));
    const x0 = d.time ? min(xs) : xt[0]; const x1 = d.time ? max(xs) : xt[xt.length - 1];
    const x = (v) => left + 8 + ((v - x0) / (x1 - x0 || 1)) * (right - left - 16);
    for (const [t, s] of d.time ? timeTicks(x0, x1, Math.floor((right - left) / 70)) : xt.map((t) => [t, (Math.abs(x1) >= 1e6 ? COMPACT : FULL).format(t)])) svg.append(label(x(t), H - 8, s, { 'text-anchor': 'middle', fill: C.muted }));
    const shown = pts.length > 5000 ? pts.filter((_, i) => i % Math.ceil(pts.length / 5000) === 0) : pts;
    for (const p of shown) { p.x = x(p.a); p.y = y(p.b); svg.append(el('circle', { cx: p.x, cy: p.y, r: 4, fill: C.series[p.j], 'fill-opacity': 0.8, stroke: C.surface, 'stroke-width': pts.length > 400 ? 1 : 2 })); }
    const ring = el('circle', { r: 7, fill: 'none', stroke: C.text, 'stroke-width': 1.5, visibility: 'hidden' });
    const hit = el('rect', { x: left, y: 0, width: Math.max(1, right - left), height: H, fill: 'transparent' });
    svg.append(ring, hit);
    hit.addEventListener('pointermove', (e) => { // the nearest point, so nobody has to aim
      const b = svg.getBoundingClientRect(); const mx = e.clientX - b.left; const my = e.clientY - b.top;
      let best = null; let dist = 900;
      for (const p of shown) { const q = (p.x - mx) ** 2 + (p.y - my) ** 2; if (q < dist) { dist = q; best = p; } }
      if (!best) { hideTip(); ring.setAttribute('visibility', 'hidden'); return; }
      ring.setAttribute('visibility', 'visible'); ring.setAttribute('cx', best.x); ring.setAttribute('cy', best.y);
      const i = (n) => spec.columns.findIndex((c) => c.name === n);
      showTip(e, d.points[best.j].name || `${spec.x} ${text(best.r[i(spec.x)])}`, [{ name: spec.y[0], value: FULL.format(best.b), color: C.series[best.j] }, { name: spec.x, value: d.time ? text(best.r[i(spec.x)]) : FULL.format(best.a), color: 'transparent' }]);
    });
    hit.addEventListener('pointerleave', () => { hideTip(); ring.setAttribute('visibility', 'hidden'); });
    return svg;
  }

  let raf = 0;
  const redraw = () => { raf ||= requestAnimationFrame(() => { raf = 0; if (root.isConnected) draw(); }); };
  let size = '';
  const ro = new ResizeObserver(() => { const s = host.clientWidth + (height ? '' : 'x' + host.clientHeight); if (s !== size) { size = s; redraw(); } });
  ro.observe(host);
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  dark.addEventListener('change', redraw);
  const off = app.on('settings', redraw);
  draw();
  return { svg: () => current, redraw, destroy() { ro.disconnect(); dark.removeEventListener('change', redraw); off(); tip?.remove(); root.remove(); } };
}

/** The chart as a PNG data URL, twice the size on screen. */
export async function chartPng(svg, title) {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#fff'; const ink = getComputedStyle(document.documentElement).getPropertyValue('--text').trim();
  const w = +svg.getAttribute('width'); const hh = +svg.getAttribute('height'); const top = title ? 30 : 8;
  const copy = svg.cloneNode(true);
  copy.setAttribute('font-family', '-apple-system, "Sukhumvit Set", sans-serif');
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(copy));
  await img.decode();
  const c = document.createElement('canvas');
  c.width = (w + 32) * 2; c.height = (hh + top + 16) * 2;
  const g = c.getContext('2d');
  g.scale(2, 2); g.fillStyle = bg; g.fillRect(0, 0, w + 32, hh + top + 16);
  if (title) { g.fillStyle = ink; g.font = '600 13px -apple-system, "Sukhumvit Set", sans-serif'; g.fillText(title, 16, 22); }
  g.drawImage(img, 16, top, w, hh);
  return c.toDataURL('image/png');
}
export function chartMenu(e, chart, title) {
  contextMenu(e, [
    { label: 'Copy as image', icon: 'copy', onClick: async () => { await api.clipboard.png(await chartPng(chart.svg(), title)); toast('Chart copied', 'ok', 1500); } },
    { label: 'Save as PNG…', icon: 'download', onClick: async () => { const url = await chartPng(chart.svg(), title); const p = await api.file.binary({ name: `${(title || 'chart').replace(/[^\p{L}\p{N}.-]+/gu, '_').slice(0, 60)}.png`, data: Uint8Array.from(atob(url.split(',')[1]), (x) => x.charCodeAt(0)) }); if (p) toast(`Saved ${p.split('/').pop()}`, 'ok'); } },
  ]);
}

/** The Chart view of a result: pick the type and columns, see the chart. */
export function chartPane(host, { columns, rows, spec, onSpec, title }) {
  const s = { ...(spec || guessSpec(columns, rows)) };
  const names = columns.map((c) => c.name);
  const canvas = h('div', { class: 'chart-canvas' });
  let chart;
  const pick = (key, opts, title_) => { const e = h('select', { class: 'input sm', title: title_ }, opts.map(([v, l]) => h('option', { value: v, selected: (Array.isArray(s[key]) ? s[key][0] : s[key]) === (v || null) || (Array.isArray(s[key]) ? s[key][0] : s[key]) === v }, l))); e.addEventListener('change', () => { s[key] = key === 'y' ? (e.value ? [e.value] : []) : e.value || null; if (key === 'agg' && !s.agg) s.agg = 'none'; redraw(); }); return e; };
  const bar = h('div', { class: 'chart-bar' });
  const controls = () => {
    const numeric = names.filter((n, i) => rows.slice(0, 200).some((r) => num(r[i]) !== null));
    const more = h('button', { class: 'btn sm ghost', title: 'Draw several columns', onclick: (e) => contextMenu({ anchor: e.currentTarget }, numeric.map((n) => ({ label: n, checked: s.y.includes(n), onClick: () => { s.y = s.y.includes(n) ? s.y.filter((x) => x !== n) : [...s.y, n].slice(0, MAX_SERIES); redraw(); } }))) }, icon('plus'), s.y.length > 1 ? `${s.y.length} columns` : 'Column');
    clear(bar).append(
      h('div', { class: 'seg sm' }, [['bar', 'Bar'], ['line', 'Line'], ['area', 'Area'], ['scatter', 'Scatter'], ['share', 'Share']].map(([v, l]) => h('button', { class: s.type === v ? 'on' : '', onclick: () => { s.type = v; redraw(); } }, l))),
      h('label', {}, 'X', pick('x', names.map((n) => [n, n]), 'X axis')),
      h('label', {}, 'Y', pick('y', [['', 'Number of rows'], ...numeric.map((n) => [n, n])], 'Y axis'), s.type !== 'scatter' && s.type !== 'share' && !s.series ? more : null),
      s.type !== 'share' ? h('label', {}, 'Series', pick('series', [['', 'None'], ...names.filter((n) => n !== s.x).map((n) => [n, n])], 'One colour per value')) : null,
      s.type !== 'scatter' && s.y.length ? h('label', {}, 'Same X', pick('agg', [['none', 'Add up'], ['avg', 'Average'], ['count', 'Count rows']], 'Rows with the same x value')) : null,
      h('span', { class: 'grow' }), h('button', { class: 'icon-btn', title: 'Copy or save the chart', onclick: (e) => chartMenu({ anchor: e.currentTarget }, chart, title) }, icon('more')));
  };
  const redraw = () => { controls(); chart?.destroy(); onSpec?.({ ...s }); chart = drawChart(canvas, { ...s, columns, rows }); };
  host.append(bar, canvas);
  redraw();
}
