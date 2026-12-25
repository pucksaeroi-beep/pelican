// Server activity: who is connected, what is running and for how long, who waits for whom. Cancel a query or end a session.
import { h, icon, clear, fmtNum, debounce } from '../ui/h.js';
import { confirmBox, contextMenu, toast } from '../ui/overlay.js';
import { highlighted } from '../ui/code.js';
import { app, api } from '../app.js';
import { engineBadge } from './sidebar.js';

const secs = (s) => (s == null ? '' : s < 1 ? '< 1 s' : s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 86400)} days`);

export class ActivityView {
  constructor({ connId }) {
    this.connId = connId;
    this.conn = app.conn(connId);
    this.title = `Activity · ${this.conn.name}`;
    this.iconName = 'pulse';
    this.rows = [];
    this.hideIdle = true; this.hideOwn = true;
    this.every = 3;
    this.q = '';
    this.search = h('input', { class: 'input sm', placeholder: 'Filter', spellcheck: false, oninput: debounce(() => { this.q = this.search.value.toLowerCase(); this.draw(); }, 100) });
    this.bar = h('div', { class: 'view-head' });
    this.sum = h('div', { class: 'act-sum' });
    this.list = h('div', { class: 'act-list' });
    this.detail = h('div', { class: 'act-detail' });
    this.el = h('div', { class: 'view' }, this.bar, this.sum, h('div', { class: 'act-split' }, this.list, this.detail));
    this.drawBar(); this.tick();
  }
  spec() { return { connId: this.connId }; }
  key() { return ActivityView.keyFor(this); }
  static keyFor(o) { return `activity:${o.connId}`; }
  context() { return { tab: `server activity, ${this.rows.length} sessions` }; }

  drawBar() {
    const toggle = (key, label) => { const b = h('input', { type: 'checkbox', checked: this[key] }); b.addEventListener('change', () => { this[key] = b.checked; this.draw(); }); return h('label', { class: 'check inline' }, b, h('span', {}, label)); };
    const sel = h('select', { class: 'input sm', title: 'How often to look' }, [[1, 'Every second'], [3, 'Every 3 seconds'], [10, 'Every 10 seconds'], [0, 'Paused']].map(([v, l]) => h('option', { value: v, selected: v === this.every }, l)));
    sel.addEventListener('change', () => { this.every = +sel.value; this.tick(); });
    clear(this.bar).append(engineBadge(this.conn.type, 'sm'), h('b', {}, this.conn.name), h('span', { class: 'tb-sep' }), this.search, toggle('hideIdle', 'Hide idle'), toggle('hideOwn', 'Hide Pelican'), h('span', { class: 'grow' }), sel,
      h('button', { class: 'icon-btn', title: 'Refresh now (⌘R)', onclick: () => this.load() }, icon('refresh')));
  }
  tick() {
    clearTimeout(this.t);
    if (this.gone) return;
    const next = () => { if (this.every && !this.gone) this.t = setTimeout(() => this.tick(), this.every * 1000); };
    if (document.hidden || (this.loaded && !this.el.offsetParent)) next(); else this.load().finally(next);
  }
  async load() {
    try { await app.connect(this.connId); this.rows = await api.server.activity(this.connId, null); this.error = null; } catch (e) { this.error = e.message; }
    this.loaded = true;
    if (!this.gone) this.draw();
  }
  draw() {
    const { rows } = this;
    if (this.error) { clear(this.list).append(h('div', { class: 'err-text pad' }, icon('warning'), this.error)); clear(this.sum); return; }
    const active = rows.filter((r) => r.state === 'active' && !r.own);
    const blocked = rows.filter((r) => r.blocked_by?.length);
    const open = rows.filter((r) => /idle in transaction/.test(r.state || '') && r.secs > 60);
    const longest = active.reduce((m, r) => Math.max(m, r.secs || 0), 0);
    clear(this.sum).append([[rows.length, 'sessions'], [active.length, 'running now'], [blocked.length, 'waiting for a lock', blocked.length ? 'bad' : ''], [open.length, 'idle in an open transaction', open.length ? 'warn' : ''], [secs(longest) || '0 s', 'longest query', longest > 60 ? 'warn' : '']].map(([v, l, c]) => h('div', { class: 'act-tile ' + (c || '') }, h('b', {}, typeof v === 'number' ? fmtNum(v) : v), h('span', { class: 'muted' }, l))));
    const blocking = new Set(rows.flatMap((r) => r.blocked_by || []));
    const show = rows.filter((r) => (blocking.has(r.id) || r.blocked_by?.length) || ((!this.hideOwn || !r.own) && (!this.hideIdle || r.state !== 'idle'))).filter((r) => !this.q || [r.id, r.user, r.db, r.app, r.client, r.query].some((x) => String(x ?? '').toLowerCase().includes(this.q)));
    const top = this.list.scrollTop;
    clear(this.list).append(h('div', { class: 'act-r act-hd' }, ['ID', 'User', 'Database', 'From', 'State', 'For', 'Query'].map((t) => h('span', {}, t))));
    for (const r of show) {
      const state = r.blocked_by?.length ? `waits for ${r.blocked_by.join(', ')}` : blocking.has(r.id) ? `blocks others · ${r.state}` : r.state || '';
      const row = h('div', { class: 'act-r' + (r.id === this.sel ? ' on' : '') + (r.blocked_by?.length ? ' bad' : blocking.has(r.id) || /idle in/.test(r.state || '') ? ' warn' : ''), title: r.wait || '' },
        h('span', { class: 'mono' }, String(r.id)), h('span', {}, r.user || ''), h('span', {}, r.db || ''), h('span', {}, [r.app, r.client].filter(Boolean).join(' · ')), h('span', {}, state), h('span', { class: 'num' }, secs(r.secs)), h('span', { class: 'mono' }, (r.query || '').replace(/\s+/g, ' ').slice(0, 300)));
      row.addEventListener('mousedown', () => { this.sel = r.id; this.draw(); });
      row.addEventListener('contextmenu', (e) => { this.sel = r.id; this.draw(); contextMenu(e, [{ label: 'Cancel the query', icon: 'stop', onClick: () => this.kill(r) }, { label: 'End the session', icon: 'disconnect', danger: true, onClick: () => this.kill(r, true) }, '-', { label: 'Copy query', icon: 'copy', onClick: () => api.clipboard.write(r.query || '') }]); });
      this.list.append(row);
    }
    if (!show.length) this.list.append(h('div', { class: 'muted pad' }, this.q ? 'Nothing matches' : 'Nothing is running. Untick “Hide idle” to see every session.'));
    this.list.scrollTop = top;
    this.drawDetail(rows.find((r) => r.id === this.sel));
  }
  drawDetail(r) {
    const sig = r ? JSON.stringify([r.id, r.query, r.state]) : '';
    if (sig === this.sig) { const t = this.detail.querySelector('.act-for'); if (t && r) t.textContent = secs(r.secs); return; } // keep a selection in the text alive
    this.sig = sig;
    clear(this.detail);
    if (!r) { this.detail.append(h('div', { class: 'muted pad' }, 'Pick a session to see its query.')); return; }
    const facts = [['Session', r.id], ['User', r.user], ['Database', r.db], ['Application', r.app], ['Client', r.client], ['State', r.state], ['Waiting', r.wait], ['Blocked by', r.blocked_by?.join(', ')], ['Transaction open', r.tx_secs != null ? secs(r.tx_secs) : '']].filter(([, v]) => v != null && v !== '');
    this.detail.append(h('div', { class: 'act-btns' }, r.state !== 'idle' ? h('button', { class: 'btn sm', onclick: () => this.kill(r) }, icon('stop'), 'Cancel query') : null, this.conn.type !== 'mongo' ? h('button', { class: 'btn sm danger', onclick: () => this.kill(r, true) }, icon('disconnect'), 'End session') : null, h('span', { class: 'grow' }), h('b', { class: 'act-for' }, secs(r.secs))),
      h('div', { class: 'pd-props' }, facts.flatMap(([k, v]) => [h('div', { class: 'pd-k' }, k), h('div', { class: 'pd-v' }, String(v))])),
      r.query ? h('pre', { class: 'act-sql' }, highlighted(r.query, app.dialectOf(this.conn.type))) : null,
      r.query && this.conn.type !== 'mongo' ? h('div', { class: 'act-btns' }, h('button', { class: 'btn sm', onclick: () => app.emit('open-editor', { connId: this.connId, db: r.db, text: r.query }) }, icon('code'), 'Open in editor'), h('button', { class: 'btn sm', onclick: () => app.emit('ask-agent', { at: { connId: this.connId }, send: true, text: `This query has been ${r.state} for ${secs(r.secs)}${r.wait ? ` (waiting: ${r.wait})` : ''}. What does it do, why could it be slow, and what can I do?\n\n\`\`\`sql\n${r.query}\n\`\`\`` }) }, icon('sparkles'), 'Ask the agent')) : null);
  }
  async kill(r, end) {
    if (end || this.conn.guard) { const ok = await confirmBox({ title: end ? `End session ${r.id}?` : `Cancel the query of session ${r.id}?`, message: end ? `The connection of ${r.user || 'this client'}${r.app ? ` (${r.app})` : ''} is closed and its open transaction is rolled back.` : 'The statement stops; the session stays open.', ok: end ? 'End session' : 'Cancel query', cancel: 'Keep it', danger: true }); if (!ok) return; }
    try { await api.server.kill(this.connId, r.id, { end: !!end }); toast(end ? `Session ${r.id} ended` : `Query of session ${r.id} cancelled`, 'ok'); } catch (e) { toast(e.message, 'error', 5000); }
    setTimeout(() => this.load(), 250);
  }
  command(cmd) { if (cmd === 'refresh') { this.load(); return true; } if (cmd === 'find') { this.search.focus(); return true; } return false; }
  shown() { this.tick(); }
  destroy() { this.gone = true; clearTimeout(this.t); }
}
