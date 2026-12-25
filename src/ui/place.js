// "Which connection, database and schema?" as a row of selects that load as you pick.
import { h, clear } from './h.js';
import { ENGINES } from './icons.js';
import { app, api } from '../app.js';

export class PlacePicker {
  /** at: { connId, db, schema }; filter(conn) → may it be picked; onChange(at) after everything has loaded. */
  constructor({ at = {}, filter = () => true, onChange, schemaLabel = 'Schema' }) {
    Object.assign(this, { at: { connId: at.connId || null, db: at.db ?? null, schema: at.schema ?? null }, filter, onChange });
    const sel = (key) => { const e = h('select', { class: 'input' }); e.addEventListener('change', () => { this.at[key] = e.value; if (key === 'connId') this.at.db = this.at.schema = null; if (key === 'db') this.at.schema = null; this.load(key); }); return e; };
    this.connSel = sel('connId'); this.dbSel = sel('db'); this.schemaSel = sel('schema');
    this.dbField = h('label', { class: 'field' }, h('span', {}, 'Database'), this.dbSel);
    this.schemaLabel = h('span', {}, schemaLabel);
    this.schemaField = h('label', { class: 'field' }, this.schemaLabel, this.schemaSel);
    this.error = h('div', { class: 'err-text sm', style: { display: 'none' } });
    this.el = h('div', { class: 'place' }, h('div', { class: 'frow' }, h('label', { class: 'field' }, h('span', {}, 'Connection'), this.connSel), this.dbField, this.schemaField), this.error);
    const list = app.state.connections.filter(filter);
    if (!list.some((c) => c.id === this.at.connId)) this.at = { connId: list[0]?.id || null, db: null, schema: null };
    this.connSel.append(list.map((c) => h('option', { value: c.id, selected: c.id === this.at.connId }, `${c.name} — ${ENGINES[c.type]?.name || c.type}`)));
    if (!list.length) this.connSel.append(h('option', { value: '' }, 'No connections'));
    this.ready = this.load('connId');
  }
  get conn() { return app.conn(this.at.connId); }
  async load(from) {
    const seq = (this.seq = (this.seq || 0) + 1);
    const { at } = this; const c = this.conn;
    this.error.style.display = 'none';
    if (!c) return;
    try {
      if (from !== 'schema') {
        if (from === 'connId') { this.dbField.style.display = this.schemaField.style.display = 'none'; await app.connect(c.id); }
        if (c.type === 'postgres') { const dbs = await api.meta.databases(c.id); at.db ||= c.database || dbs[0]; clear(this.dbSel).append(dbs.map((d) => h('option', { value: d, selected: d === at.db }, d))); this.dbField.style.display = dbs.length > 1 ? '' : 'none'; }
        const schemas = await api.meta.schemas(c.id, at.db);
        if (seq !== this.seq) return;
        if (!schemas.includes(at.schema)) at.schema = schemas[0] ?? null;
        this.schemaLabel.textContent = c.type === 'mysql' || c.type === 'mongo' ? 'Database' : 'Schema';
        clear(this.schemaSel).append(schemas.map((s) => h('option', { value: s, selected: s === at.schema }, s)));
        this.schemaField.style.display = c.type === 'sqlite' && schemas.length < 2 ? 'none' : '';
      }
      await this.onChange?.({ ...at });
    } catch (e) { if (seq === this.seq) { this.error.textContent = e.message; this.error.style.display = ''; } }
  }
}
