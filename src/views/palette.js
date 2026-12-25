// Open quickly (⌘P): tables, columns, saved queries, open tabs, connections and commands in one box.
import { h, icon, clear, fmtNum, shortType } from '../ui/h.js';
import { score } from '../lib/fuzzy.js';
import { columnsOf } from '../lib/catalog.js';
import { app, api } from '../app.js';
import { engineBadge } from './sidebar.js';

export const COMMANDS = [
  ['New SQL editor', 'new-editor', 'code', '⌘T'], ['New connection…', 'new-connection', 'plus', '⌘N'], ['Agent', 'agent', 'sparkles', '⇧⌘A'], ['Ask the agent about this', 'ask-agent', 'sparkles', '⌘I'],
  ['Import file…', 'import', 'upload', '⇧⌘I'], ['Export rows…', 'export', 'export', '⇧⌘X'], ['Dump…', 'dump', 'download', '⇧⌘D'], ['Transfer to another database…', 'transfer', 'transfer', '⇧⌘T'],
  ['ER diagram', 'diagram', 'plan'], ['Compare schemas…', 'compare', 'compare'], ['Server activity', 'activity', 'pulse'],
  ['Format SQL', 'format', 'wand', '⇧⌥F'], ['Save query…', 'save', 'star', '⌘S'], ['Explain plan', 'explain', 'plan', '⌘E'], ['Refresh', 'refresh', 'refresh', '⌘R'],
  ['Query Manager', 'toggle-history', 'history', '⌘J'], ['Saved queries', 'saved', 'star'], ['Reopen closed tab', 'reopen-tab', 'undo'], ['Close tab', 'close-tab', 'x', '⌘W'], ['Toggle sidebar', 'toggle-sidebar', 'sidebar', '⌘B'],
  ['AI access…', 'mcp', 'shield', '⇧⌘M'], ['Settings…', 'settings', 'settings', '⌘,'],
];
/** Every word of the query has to match; whole pieces are marked where there are any. */
function fuzzy(q, text) {
  let total = 0; const positions = [];
  const low = text.toLowerCase();
  for (const w of q.toLowerCase().split(/\s+/)) {
    const m = score(w, text);
    if (!m) return null;
    total += m.score;
    const i = low.indexOf(w);
    positions.push(...(i >= 0 ? Array.from(w, (_, k) => i + k) : m.hits));
  }
  return { score: total, positions };
}
const RECENT = 'pelican.palette';
let openNow = null;

export function openPalette({ tabs, activate }) {
  if (openNow) { openNow(); return; }
  const input = h('input', { class: 'pal-in', placeholder: 'Table, column, saved query or command…', spellcheck: false });
  const list = h('div', { class: 'pal-list' });
  const back = h('div', { class: 'pal-back' }, h('div', { class: 'pal' }, h('div', { class: 'pal-top' }, icon('search'), input, h('span', { class: 'muted sm' }, '> commands')), list));
  let recent = [];
  try { recent = JSON.parse(localStorage.getItem(RECENT) || '[]'); } catch { /* none */ }
  let items = []; let shown = []; let at = 0; let closed = false;

  const close = () => { closed = true; back.remove(); openNow = null; document.removeEventListener('keydown', keys, true); };
  const go = (x, e) => {
    if (!x) return;
    close();
    try { localStorage.setItem(RECENT, JSON.stringify([x.id, ...recent.filter((r) => r !== x.id)].slice(0, 30))); } catch { /* private */ }
    x.run(e);
  };
  function keys(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at = (at + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % Math.max(1, shown.length); mark(); }
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); go(shown[at], e); }
  }
  const mark = () => { [...list.querySelectorAll('.pal-row')].forEach((el, i) => { el.classList.toggle('on', i === at); if (i === at) el.scrollIntoView({ block: 'nearest' }); }); };

  const addTables = (c, db, schema, objs) => {
    for (const o of objs) {
      const id = `t:${c.id}:${db}:${schema}.${o.name}`;
      items.push({ id, text: o.name, group: 'table', sub: `${c.type === 'sqlite' ? '' : schema + ' · '}${c.name}`, tail: o.rows != null ? `≈ ${fmtNum(o.rows)}` : '', icon: () => icon(c.type === 'mongo' ? 'collection' : o.kind === 'view' ? 'view' : 'table'), badge: c.type,
        run: (e) => app.emit('open-table', { connId: c.id, db, schema, table: o.name, kind: o.kind, ...(e?.altKey ? { tab: 'columns' } : {}) }) });
    }
  };
  async function gather() {
    for (const t of tabs()) items.push({ id: `tab:${t.id}`, text: t.title(), group: 'tab', sub: 'open tab', icon: () => icon(t.icon()), run: () => activate(t) });
    for (const [text, cmd, ic, kbd] of COMMANDS) items.push({ id: `c:${cmd}`, text, group: 'cmd', tail: kbd || '', icon: () => icon(ic), run: () => app.emit('cmd', cmd) });
    for (const c of app.state.connections) items.push({ id: `conn:${c.id}`, text: c.name, group: 'conn', sub: 'connection', icon: () => engineBadge(c.type), run: () => app.emit('reveal-connection', c.id) });
    draw();
    api.saved.list().then((l) => { for (const s of l) items.push({ id: `s:${s.id}`, text: s.name, group: 'saved', sub: s.sql.replace(/\s+/g, ' ').slice(0, 80), icon: () => icon('star'), run: () => app.emit('open-editor', { connId: app.conn(s.connId) ? s.connId : undefined, db: s.db, schema: s.schema, text: s.sql, title: s.name, savedId: s.id }) }); if (!closed) draw(); });
    // tables of every connection that is open; the lists are cached after the first time
    const cur = app.context?.();
    for (const c of app.state.connections.filter((x) => app.isLive(x.id))) {
      (async () => {
        const dbs = c.type === 'postgres' ? (c.showAllDatabases ? await api.meta.databases(c.id) : [c.database || 'postgres']) : [null];
        for (const db of dbs.slice(0, 20)) {
          for (const s of (await api.meta.schemas(c.id, db)).slice(0, 60)) {
            const objs = await api.meta.objects(c.id, db, s);
            if (closed) return;
            addTables(c, db, s, objs);
            if (c.type !== 'mongo' && cur?.conn?.id === c.id && (cur.schema || 'main') === s) columnsOf(c.id, db, s).then((ts) => {
              for (const [t, cols] of Object.entries(ts)) for (const [n, type] of cols) items.push({ id: `f:${c.id}:${s}.${t}.${n}`, text: n, group: 'col', sub: `${t} · ${shortType(type)}`, icon: () => icon('column'), run: () => app.emit('open-table', { connId: c.id, db, schema: s, table: t, kind: objs.find((o) => o.name === t)?.kind || 'table' }) });
              if (!closed) draw();
            }, () => {});
          }
          if (!closed) draw();
        }
      })().catch(() => {});
    }
  }
  const BOOST = { tab: 6, table: 5, saved: 5, conn: 2, cmd: 0, col: -8 };
  function draw() {
    let q = input.value.trim();
    const only = q.startsWith('>') ? 'cmd' : null;
    if (only) q = q.slice(1).trim();
    const pool = only ? items.filter((x) => x.group === only) : items;
    if (!q) {
      const rank = new Map(recent.map((id, i) => [id, i]));
      shown = pool.filter((x) => rank.has(x.id) || x.group === 'tab' || (only && x.group === 'cmd')).sort((a, b) => (rank.get(a.id) ?? 99) - (rank.get(b.id) ?? 99)).slice(0, 14);
      if (shown.length < 8) shown.push(...pool.filter((x) => x.group === 'cmd' && !shown.includes(x)).slice(0, 10 - shown.length));
    } else {
      const hits = [];
      for (const x of pool) {
        if (x.group === 'col' && q.length < 3) continue;
        const m = fuzzy(q, x.text) || (x.sub && x.group !== 'col' ? weaker(fuzzy(q, x.sub)) : null);
        if (m) hits.push([m.score + (BOOST[x.group] || 0) + (recent.includes(x.id) ? 4 : 0) - x.text.length / 40, x, m.inSub ? null : m.positions]);
      }
      hits.sort((a, b) => b[0] - a[0]);
      shown = hits.slice(0, 60).map(([, x, pos]) => ({ ...x, pos }));
    }
    at = Math.min(at, Math.max(0, shown.length - 1));
    clear(list).append(shown.map((x, i) => {
      const el = h('div', { class: 'pal-row' + (i === at ? ' on' : ''), onclick: (e) => go(x, e) }, h('span', { class: 'pal-ic k-' + x.group }, x.icon()), h('span', { class: 'pal-t' }, x.pos ? letters(x.text, x.pos) : x.text), h('span', { class: 'pal-sub muted' }, x.sub || ''), h('span', { class: 'grow' }), x.tail ? h('span', { class: 'muted sm' }, x.tail) : null);
      el.addEventListener('mousemove', () => { if (at !== i) { at = i; mark(); } });
      return el;
    }));
    if (!shown.length) list.append(h('div', { class: 'muted pad' }, items.some((x) => x.group === 'table') ? 'Nothing matches' : 'Nothing matches. Tables show up for connections that are open.'));
  }
  input.addEventListener('input', () => { at = 0; draw(); });
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
  document.addEventListener('keydown', keys, true);
  document.body.append(back);
  openNow = close;
  input.focus();
  gather();
}
const weaker = (m) => m && { ...m, score: m.score - 25, inSub: true };
function letters(text, pos) {
  const set = new Set(pos); const out = [];
  for (let i = 0; i < text.length; i++) out.push(set.has(i) ? h('b', {}, text[i]) : text[i]);
  return out;
}
