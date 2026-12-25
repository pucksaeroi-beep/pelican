// Saving edits made in a grid back to one table: which rows and columns can be changed, the list of changes, the bar
// with Preview / Discard / Save. Used by table tabs and by query results that come from a single table.
import { h, icon, clear } from './h.js';
import { typeIcon } from './grid.js';
import { modal, confirmBox, toast } from './overlay.js';
import { createEditor } from './code.js';
import { app, api } from '../app.js';

export class RowEditor {
  /**
   * o: { conn, target: { connId, db, schema, table }, why() → extra reason it is read-only | null, reload(), onState() }
   * names: table column behind each grid column (null = not a column of the table); by default the grid's own names
   */
  constructor(o) {
    Object.assign(this, o);
    this.mongo = this.conn.type === 'mongo';
    this.docs = []; // MongoDB: the documents behind the rows (relaxed EJSON), for _id and value types
    this.meta = null; // columns of the table, once loaded
    this.names = null;
    this.bar = h('div', { class: 'edit-bar', style: { display: 'none' } });
    this.config = {
      why: () => this.readOnlyReason(), colWhy: (c, ri) => this.colReason(c, ri), editText: (ri, c, v) => this.editText(ri, c, v),
      skipOnCopy: (c) => { const m = this.metaOf(c); return this.mongo ? this.name(c) === '_id' : !!(m && (m.pk || m.auto)); },
      onChange: () => this.draw(), onSave: () => this.save(),
    };
  }
  setMeta(meta) {
    this.meta = meta;
    const pks = meta.filter((m) => m.pk).length;
    for (const m of meta) m.auto = m.ident === 'a' || m.ident === 'd' || m.ident === true || /^nextval\(/i.test(String(m.default || '')) || /auto_increment/i.test(m.extra || '') || (this.conn.type === 'sqlite' && m.pk && /^integer$/i.test(m.type) && pks === 1);
  }
  name(c) { return this.names ? this.names[c] : this.grid.columns[c]?.name; }
  metaOf(c) { const n = this.name(c); return n == null ? undefined : this.meta?.find((m) => m.name === n); }
  /** Columns that pick out one row: the primary key, or every comparable column when there is none. */
  keyCols() {
    if (!this.meta) return [];
    if (this.mongo) return ['_id'];
    const pk = this.meta.filter((m) => m.pk).map((m) => m.name);
    if (pk.length || this.names) return pk; // a query result needs the real key: other columns may be missing from it
    return this.meta.filter((m) => !/json|xml|clob|blob|bytea|binary|geometry|graphic/i.test(m.type || '')).map((m) => m.name);
  }
  readOnlyReason() {
    if (this.conn.readOnly) return 'This connection is opened read-only (Edit connection to change it).';
    const own = this.why?.();
    if (own) return own;
    if (this.metaError) return 'Columns could not be read: ' + this.metaError;
    if (!this.meta) return 'Loading the table\'s columns…';
    const keys = this.keyCols();
    if (!keys.length) return this.names ? `${this.target.table} has no primary key, so its rows can only be edited in a table tab.` : 'This table has no primary key or comparable column, so a row cannot be picked out safely.';
    const missing = this.names && keys.find((k) => !this.names.includes(k));
    if (missing) return `Add the key column “${missing}” to the query to edit these rows.`;
    return null;
  }
  colReason(c, ri) {
    const col = this.grid.columns[c];
    if (!col) return 'Unknown column';
    const m = this.metaOf(c);
    const added = this.grid.added.has(ri);
    if (this.mongo) return col.name === '_id' && !added ? '_id cannot be changed. Duplicate the document (⌘D) to give it a new _id.' : null;
    if (!m) return `${col.name} is not a column of this table.`;
    if (typeIcon(m.type) === 'binary' || typeIcon(col.type) === 'binary') return 'Binary values cannot be edited in the grid.';
    if (m.gen === 's' || (/GENERATED/i.test(m.extra || '') && !/DEFAULT_GENERATED/i.test(m.extra || ''))) return `${col.name} is a generated column.`;
    if (m.ident === 'a') return `${col.name} is GENERATED ALWAYS — the database fills it in.`;
    const v = this.grid.rows[ri]?.[c];
    if (typeof v === 'string' && v.length >= 20000 && v.endsWith('…')) return 'This value is too long to edit in the grid — use an UPDATE in the SQL editor.';
    return null;
  }
  editText(ri, c) {
    if (!this.mongo) return null;
    const d = this.docs[ri]?.[this.name(c)];
    if (d && typeof d === 'object' && !this.grid.changes.get(ri)?.has(c)) {
      if ('$oid' in d) return d.$oid;
      if ('$date' in d) return typeof d.$date === 'string' ? d.$date : d.$date.$numberLong ? new Date(+d.$date.$numberLong).toISOString() : String(d.$date);
      for (const k of ['$numberDecimal', '$numberLong', '$numberInt', '$numberDouble']) if (k in d) return d[k];
      return JSON.stringify(d, null, 2);
    }
    return null;
  }
  firstEditable() { const { grid } = this; const i = grid.columns.findIndex((c, ci) => !this.colReason(ci, grid.rows.length - 1) && !this.metaOf(ci)?.auto && c.name !== '_id'); return Math.max(0, i); }
  addRow() { const r = this.grid.addRow(); if (r != null) this.grid.startEdit(r, this.firstEditable()); }

  changes() {
    const p = this.grid.pending();
    const keys = this.keyCols();
    const idx = (name) => (this.names ? this.names.indexOf(name) : this.grid.columns.findIndex((c) => c.name === name));
    const key = (ri, row) => (this.mongo ? [{ col: '_id', v: this.docs[ri]?._id }] : keys.map((k) => ({ col: k, v: row[idx(k)] ?? null })));
    const orig = (ri, c) => (this.mongo ? this.docs[ri]?.[this.name(c)] : undefined);
    // a value of the same field in some loaded document, so a new document's field gets the same type
    const sample = (name) => { for (const d of this.docs) if (d && d[name] !== undefined && d[name] !== null) return d[name]; return undefined; };
    return [
      ...p.deletes.map((d) => ({ op: 'delete', key: key(d.ri, d.row) })),
      ...p.updates.map((u) => ({ op: 'update', key: key(u.ri, u.row), set: [...u.set].map(([c, v]) => ({ col: this.name(c), v, orig: orig(u.ri, c) })) })),
      ...p.inserts.map((n) => ({ op: 'insert', values: [...n.values].filter(([, v]) => v !== undefined).map(([c, v]) => ({ col: this.name(c), v, orig: this.mongo ? sample(this.name(c)) : undefined })), firstCol: this.meta?.[0]?.name })),
    ];
  }
  dirty() { return this.grid.dirty(); }
  draw() {
    const n = this.grid.counts();
    const total = n.updated + n.added + n.deleted;
    this.bar.style.display = total ? '' : 'none';
    if (!!total !== !!this.shown) { this.shown = total; this.onState?.(); }
    clear(this.bar);
    if (!total) return;
    const parts = [n.updated && `${n.updated} edited`, n.added && `${n.added} new`, n.deleted && `${n.deleted} to delete`].filter(Boolean);
    this.bar.append(icon('edit'), h('b', {}, `${total} unsaved change${total > 1 ? 's' : ''}`), h('span', { class: 'muted' }, parts.join(' · ')), h('span', { class: 'grow' }),
      h('button', { class: 'btn sm ghost', onclick: () => this.preview() }, icon('code'), 'Preview SQL'),
      h('button', { class: 'btn sm', onclick: () => this.grid.revertAll() }, icon('undo'), 'Discard'),
      this.saveBtn = h('button', { class: 'btn sm primary', onclick: () => this.save() }, icon('save'), 'Save', h('kbd', {}, '⌘S')));
  }
  async okToDiscard() {
    this.grid.commitEdit(false);
    if (!this.grid.dirty()) return true;
    const n = this.grid.counts();
    const total = n.updated + n.added + n.deleted;
    const ok = await confirmBox({ title: 'Discard unsaved changes?', message: `${total} change${total > 1 ? 's' : ''} to ${this.target.table} have not been saved.`, ok: 'Discard', danger: true });
    if (ok) this.grid.revertAll();
    return ok;
  }
  async preview() {
    this.grid.commitEdit(false);
    try {
      const text = await api.data.previewEdits({ ...this.target, changes: this.changes() });
      const host = h('div', { class: 'preview-code' });
      let ed;
      const m = modal({ title: 'Changes to save', subtitle: this.mongo ? 'Run one after another, in this order.' : 'Run together in one transaction — if any statement does not touch exactly one row, nothing is saved.', width: 760, body: host, onClose: () => ed?.destroy(),
        foot: [h('span', { class: 'grow' }), h('button', { class: 'btn', onclick: () => { api.clipboard.write(text); toast('Copied', 'ok', 1200); } }, icon('copy'), 'Copy'), h('button', { class: 'btn', onclick: () => m.close() }, 'Close'), h('button', { class: 'btn primary', onclick: () => { m.close(); this.save(); } }, icon('save'), 'Save')] });
      ed = createEditor({ parent: host, doc: text, lang: app.dialectOf(this.conn.type), readOnly: true, fontSize: app.state.settings.fontSize });
    } catch (e) { toast(e.message, 'error', 6000); }
  }
  async save() {
    this.grid.commitEdit(false);
    if (!this.grid.dirty() || this.saving) return;
    let changes;
    try { changes = this.changes(); } catch (e) { toast(e.message, 'error'); return; }
    if (this.conn.guard && !(await confirmBox({ title: `Save to ${this.conn.name}?`, message: `${changes.length} change${changes.length > 1 ? 's' : ''} to ${this.target.table}. This connection is marked as production.`, ok: 'Save', danger: true }))) return;
    this.saving = true;
    if (this.saveBtn) this.saveBtn.disabled = true;
    try {
      await api.data.applyEdits({ ...this.target, changes });
      toast(`Saved ${changes.length} change${changes.length > 1 ? 's' : ''} to ${this.target.table}`, 'ok', 2200);
      // keep rows where they are (a reload without ORDER BY can shuffle them); new rows need the database's
      // defaults (ids…) and MongoDB documents their stored form, so those reload
      if (this.mongo || this.grid.added.size) { this.grid.revertAll(); await this.reload(); }
      else { this.grid.applySaved(); this.draw(); }
    } catch (e) {
      toast(e.message, 'error', 8000);
    } finally { this.saving = false; if (this.saveBtn) this.saveBtn.disabled = false; }
  }
}
