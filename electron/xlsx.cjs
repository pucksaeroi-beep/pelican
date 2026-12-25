'use strict';
// Just enough of the .xlsx format to write big sheets in a stream and to read the values of a sheet back.
// An .xlsx file is a zip of XML parts; both halves are small, so there is no library.
const fs = require('fs');
const zlib = require('zlib');
const { once } = require('events');
const { pipeline } = require('stream/promises');

const MAX_ROWS = 1048576;
const MAX_TEXT = 32767;
const esc = (s) => String(s).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** 0 → A, 26 → AA */
function colName(i) { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; }

// ---------------- writing ----------------
class Zip {
  constructor(file) { this.out = fs.createWriteStream(file); this.at = 0; this.entries = []; this.out.on('error', (e) => { this.error = e; }); }
  async put(b) { if (this.error) throw this.error; this.at += b.length; if (!this.out.write(b)) await once(this.out, 'drain'); }
  /** Add one file whose content comes from an (async) iterable of strings. */
  async add(name, parts) {
    const n = Buffer.from(name);
    const at = this.at;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0808, 6); head.writeUInt16LE(8, 8); head.writeUInt32LE(0x00210000, 10); head.writeUInt16LE(n.length, 26);
    await this.put(Buffer.concat([head, n]));
    let crc = 0; let size = 0; let packed = 0;
    await pipeline(
      async function* () { for await (const s of parts) { const b = Buffer.from(s); crc = zlib.crc32(b, crc); size += b.length; yield b; } },
      zlib.createDeflateRaw({ level: 5 }),
      async (src) => { for await (const d of src) { packed += d.length; await this.put(d); } },
    );
    if (size > 0xfffffff0 || this.at > 0xfffffff0) throw new Error('This is too big for one Excel file. Export it as CSV instead.');
    const tail = Buffer.alloc(16);
    tail.writeUInt32LE(0x08074b50, 0); tail.writeUInt32LE(crc >>> 0, 4); tail.writeUInt32LE(packed, 8); tail.writeUInt32LE(size, 12);
    await this.put(tail);
    this.entries.push({ n, crc, packed, size, at });
  }
  async end() {
    const start = this.at;
    for (const e of this.entries) {
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0808, 8); c.writeUInt16LE(8, 10); c.writeUInt32LE(0x00210000, 12);
      c.writeUInt32LE(e.crc >>> 0, 16); c.writeUInt32LE(e.packed, 20); c.writeUInt32LE(e.size, 24); c.writeUInt16LE(e.n.length, 28); c.writeUInt32LE(e.at, 42);
      await this.put(Buffer.concat([c, e.n]));
    }
    const z = Buffer.alloc(22);
    z.writeUInt32LE(0x06054b50, 0); z.writeUInt16LE(this.entries.length, 8); z.writeUInt16LE(this.entries.length, 10); z.writeUInt32LE(this.at - start, 12); z.writeUInt32LE(start, 16);
    await this.put(z);
    this.out.end();
    await once(this.out, 'close');
  }
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
/** One cell. Numbers keep up to 15 digits in Excel, so longer ones are written as text. */
function cellXml(v, ref, style = '') {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'boolean') return `<c r="${ref}"${style} t="b"><v>${v ? 1 : 0}</v></c>`;
  if (typeof v === 'number') return Number.isFinite(v) ? `<c r="${ref}"${style}><v>${v}</v></c>` : cellXml(String(v), ref, style);
  const s = String(v);
  return `<c r="${ref}"${style} t="inlineStr"><is><t${/^\s|\s$|\n/.test(s) ? ' xml:space="preserve"' : ''}>${esc(s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s)}</t></is></c>`;
}

/**
 * Write a workbook. `chunks` yields { columns: [{ name }], rows: [[value]] }; values are numbers, booleans, strings or null.
 * More rows than a sheet can hold continue on the next sheet.
 */
async function writeXlsx(file, chunks, { sheet = 'Sheet1', header = true } = {}) {
  const zip = new Zip(file);
  const it = chunks[Symbol.asyncIterator]();
  let cur = await it.next();
  const columns = cur.value?.columns || [];
  const refs = columns.map((_, i) => colName(i));
  let pos = 0; // next row in the current chunk
  let sheets = 0;
  do {
    const widths = columns.map((c, i) => Math.min(60, Math.max(8, c.name.length + 4, ...(cur.value?.rows || []).slice(0, 100).map((r) => (r[i] == null ? 0 : String(r[i]).length + 2)))));
    const last = columns.length ? refs[columns.length - 1] : 'A';
    sheets++;
    await zip.add(`xl/worksheets/sheet${sheets}.xml`, (async function* () {
      yield `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${header ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : ''}`
        + `${columns.length ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : ''}<sheetData>`;
      let n = 0;
      if (header) { n = 1; yield `<row r="1">${columns.map((c, i) => cellXml(c.name, refs[i] + 1, ' s="1"')).join('')}</row>`; }
      while (!cur.done && n < MAX_ROWS) {
        const { rows } = cur.value;
        let buf = '';
        for (; pos < rows.length && n < MAX_ROWS; pos++) {
          n++;
          buf += `<row r="${n}">`;
          for (let i = 0; i < columns.length; i++) buf += cellXml(rows[pos][i], refs[i] + n);
          buf += '</row>';
          if (buf.length > 65536) { yield buf; buf = ''; }
        }
        if (buf) yield buf;
        if (pos >= rows.length) { cur = await it.next(); pos = 0; }
      }
      yield `</sheetData>${header && columns.length ? `<autoFilter ref="A1:${last}${n}"/>` : ''}</worksheet>`;
    })());
  } while (!cur.done);
  const names = Array.from({ length: sheets }, (_, i) => esc((String(sheet).replace(/[[\]:*?/\\']/g, ' ').trim() || 'Sheet').slice(0, 25) + (i ? ` ${i + 1}` : '')).replace(/"/g, '&quot;'));
  await zip.add('[Content_Types].xml', [`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`]);
  await zip.add('_rels/.rels', [`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`]);
  await zip.add('xl/workbook.xml', [`${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`]);
  await zip.add('xl/_rels/workbook.xml.rels', [`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`]);
  await zip.add('xl/styles.xml', [`${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf xfId="0"/><xf xfId="0" fontId="1" applyFont="1"/></cellXfs></styleSheet>`]);
  await zip.end();
}

// ---------------- reading ----------------
/** The parts of a zip: name → () => Buffer */
function readZip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('This is not an .xlsx file.');
  const parts = new Map();
  let at = buf.readUInt32LE(e + 16);
  for (let i = buf.readUInt16LE(e + 10); i > 0; i--) {
    const method = buf.readUInt16LE(at + 10); const packed = buf.readUInt32LE(at + 20); const size = buf.readUInt32LE(at + 24);
    const [n, x, c] = [28, 30, 32].map((o) => buf.readUInt16LE(at + o));
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + n);
    parts.set(name, () => {
      if (size > 1.5e9) throw new Error('This sheet is too big to open. Save it as CSV and import that.');
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + packed);
      return method === 0 ? raw : zlib.inflateRawSync(raw, { maxOutputLength: Math.max(size, 1024) });
    });
    at += 46 + n + x + c;
  }
  return parts;
}
const unesc = (s) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (m, h, d, n) => (h ? String.fromCodePoint(parseInt(h, 16)) : d ? String.fromCodePoint(+d) : { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[n] ?? m));
const attr = (tag, k) => { const m = new RegExp(`\\b${k}="([^"]*)"`).exec(tag); return m ? unesc(m[1]) : null; };
const textOf = (xml) => { let s = ''; for (const m of xml.replace(/<rPh[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) s += unesc(m[1]); return s; };

function readXlsx(file) {
  const parts = readZip(fs.readFileSync(file));
  const part = (n) => { const f = parts.get(n); return f ? f().toString('utf8') : ''; };
  const rels = Object.fromEntries([...part('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].map((m) => [attr(m[0], 'Id'), attr(m[0], 'Target')]));
  const wb = part('xl/workbook.xml');
  const sheets = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((m) => ({ name: attr(m[0], 'name'), part: 'xl/' + String(rels[attr(m[0], 'r:id')] || '').replace(/^\/?(xl\/)?/, '') })).filter((s) => parts.has(s.part));
  if (!sheets.length) throw new Error('No sheets were found in this file.');
  const base1904 = /<workbookPr\b[^>]*date1904="(1|true)"/.test(wb);
  let shared = null;
  const strings = () => (shared ||= [...part('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((m) => textOf(m[1] || '')));
  let dates = null;
  const isDate = (style) => {
    if (!dates) {
      const css = part('xl/styles.xml');
      const custom = Object.fromEntries([...css.matchAll(/<numFmt\b[^>]*>/g)].map((m) => [attr(m[0], 'numFmtId'), attr(m[0], 'formatCode')]));
      const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(css)?.[1] || '';
      dates = [...xfs.matchAll(/<xf\b[^>]*>/g)].map((m) => { const id = +attr(m[0], 'numFmtId'); const f = (custom[id] || '').replace(/"[^"]*"|\\.|\[[^\]]*\]/g, ''); return (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || /[ymdhs]/i.test(f); });
    }
    return !!dates[style || 0];
  };
  const day = (n) => {
    const d = new Date(Math.round((n - (base1904 ? 24107 : 25569)) * 86400000));
    if (Number.isNaN(+d)) return String(n);
    const iso = d.toISOString();
    return n < 1 ? iso.slice(11, 19) : Number.isInteger(n) ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
  };
  /** Rows of a sheet as arrays of string | number | boolean | null. */
  function* rows(i = 0) {
    const xml = part(sheets[i].part);
    const reRow = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
    let next = 1;
    for (let r; (r = reRow.exec(xml));) {
      const at = +(attr(r[1], 'r') || next);
      while (next < at) { yield []; next++; }
      next = at + 1;
      const out = [];
      let c = 0;
      for (const m of (r[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = /\br="([A-Z]+)/.exec(m[1])?.[1];
        if (ref) { c = 0; for (const ch of ref) c = c * 26 + ch.charCodeAt(0) - 64; c--; }
        while (out.length < c) out.push(null);
        const t = attr(m[1], 't');
        const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(m[2] || '')?.[1];
        out[c++] = t === 'inlineStr' ? textOf(m[2] || '') : v == null ? null : t === 's' ? strings()[+v] ?? null : t === 'b' ? v === '1' : t === 'str' || t === 'e' || t === 'd' ? unesc(v) : isDate(+attr(m[1], 's')) ? day(+v) : +v;
      }
      yield out;
    }
  }
  return { sheets: sheets.map((s) => s.name), rows };
}

module.exports = { writeXlsx, readXlsx, colName };
