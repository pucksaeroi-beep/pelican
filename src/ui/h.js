// Tiny DOM helpers. Data always goes in as text (textContent / attributes), never innerHTML.
import { ICONS } from './icons.js';

// append() everywhere skips null / false and flattens arrays, so `cond ? el : null` children just work.
for (const proto of [Element.prototype, DocumentFragment.prototype]) {
  const native = proto.append;
  proto.append = function (...nodes) { return native.apply(this, nodes.flat(Infinity).filter((n) => n != null && n !== false)); };
}

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') { for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; } }
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (k === 'ref') v(el);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  add(el, children);
  return el;
}
export function add(el, ...kids) {
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
/** Static SVG icon (trusted strings from icons.js only). Parsed once per icon, then cloned. */
const parsed = new Map();
export function icon(name, cls = '') {
  let t = parsed.get(name);
  if (!t) { t = document.createElement('span'); t.innerHTML = ICONS[name] || ''; parsed.set(name, t); }
  const s = t.cloneNode(true);
  s.className = 'ic ' + cls;
  return s;
}
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const clear = (el) => { el.textContent = ''; return el; };
export const uid = (p = '') => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
export const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

const NF = new Intl.NumberFormat('en-US');
export function fmtNum(n) { return n == null ? '' : NF.format(Number(n)); }
export function fmtBytes(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}
/** Type names the way people say them: character varying(20) → varchar(20). */
export function shortType(t) {
  return String(t || '').replace(/^character varying/i, 'varchar').replace(/^character\b/i, 'char').replace(/^timestamp(\(\d\))? without time zone/i, 'timestamp$1').replace(/^timestamp(\(\d\))? with time zone/i, 'timestamptz$1').replace(/^time without time zone/i, 'time').replace(/^double precision/i, 'float8');
}
export function fmtMs(ms) { return ms == null ? '' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s'; }
export function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  return Math.round(s / 3600) + 'h ago';
}
export function timeOf(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) + ' ' + d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** Drag handle that resizes something; onMove gets the pointer delta from the start. */
export function dragger(handle, { axis = 'x', onStart, onMove, onEnd }) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = axis === 'x' ? e.clientX : e.clientY;
    const ctx = onStart?.(e);
    document.body.classList.add(axis === 'x' ? 'resizing-x' : 'resizing-y');
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => onMove((axis === 'x' ? ev.clientX : ev.clientY) - start, ctx, ev);
    const up = (ev) => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing-x', 'resizing-y');
      onEnd?.((axis === 'x' ? ev.clientX : ev.clientY) - start, ctx);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
}
