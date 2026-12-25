// Statement splitting, parameters and safety checks for the editor. Same code as electron/lib/sqltext.cjs
// (test/sqltext.test.cjs keeps them in sync).
// ---- shared with src/lib/sqlsplit.js (a test keeps the two in sync) ----
/** Where the quoted text that starts at `s` ends (just past the closing quote). */
export function quoteEnd(text, s, escapes) {
  const q = text[s];
  const re = escapes ? (q === '"' ? /[\\"]/g : /[\\']/g) : null;
  let i = s + 1;
  for (;;) {
    let at;
    if (re) { re.lastIndex = i; const m = re.exec(text); at = m ? m.index : -1; } else at = text.indexOf(q, i);
    if (at < 0) return text.length;
    if (text[at] === '\\') { i = at + 2; continue; }
    if (text[at + 1] === q) { i = at + 2; continue; }
    return at + 1;
  }
}

/** The SQL with strings, quoted names and comments blanked out. Same length, so offsets still fit the original. */
export function maskCode(text, dialect) {
  const n = text.length;
  const special = /['"`#$/-]/g; // the only characters that can start something that is not code
  let out = '';
  let from = 0;
  while (special.lastIndex < n) {
    const m = special.exec(text);
    if (!m) break;
    const s = m.index;
    const c = m[0];
    let e = -1;
    if (c === '-') { if (text[s + 1] === '-') e = text.indexOf('\n', s); else continue; if (e < 0) e = n; }
    else if (c === '#') { if (dialect !== 'mysql') continue; e = text.indexOf('\n', s); if (e < 0) e = n; }
    else if (c === '/') { if (text[s + 1] !== '*') continue; e = text.indexOf('*/', s + 2); e = e < 0 ? n : e + 2; }
    else if (c === '$') {
      const tag = dialect === 'pg' && /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(s, s + 64));
      if (!tag) continue;
      e = text.indexOf(tag[0], s + tag[0].length);
      e = e < 0 ? n : e + tag[0].length;
    } else if (c === '`') { if (dialect !== 'mysql' && dialect !== 'sqlite') continue; e = quoteEnd(text, s, false); }
    else e = quoteEnd(text, s, dialect === 'mysql' || (c === "'" && dialect === 'pg' && /(^|[^A-Za-z0-9_])[eE]$/.test(text.slice(Math.max(0, s - 2), s))));
    out += text.slice(from, s) + ' '.repeat(e - s);
    from = special.lastIndex = e;
  }
  return out + text.slice(from);
}

/** Split a script into statements on top-level semicolons. Returns [{sql, start, end}] with offsets into text. */
export function splitStatements(text, dialect = 'pg') {
  const code = maskCode(text, dialect);
  const out = [];
  let start = 0;
  let depth = 0; // BEGIN ... END blocks (triggers / procedures) keep their inner semicolons
  const push = (a, b) => {
    if (!code.slice(a, b).trim()) return; // nothing, or only comments
    const raw = text.slice(a, b);
    const sql = raw.trim();
    const at = a + raw.length - raw.trimStart().length;
    out.push({ sql, start: at, end: at + sql.length });
  };
  const re = /;|\bend\s+(?:if|loop|while|repeat|for)\b|\bend\s+case\b|\b(?:begin|case|end)\b/gi;
  for (let m; (m = re.exec(code));) {
    const w = m[0].toLowerCase();
    if (w === ';') { if (!depth) { push(start, m.index); start = m.index + 1; } }
    else if (w === 'begin') { if (/\b(create|replace)\b[\s\S]*\b(trigger|procedure|function)\b/i.test(code.slice(start, m.index))) depth++; }
    else if (depth > 0) { if (w === 'case') depth++; else if (w === 'end' || /case$/.test(w)) depth--; }
  }
  push(start, text.length);
  return out;
}

/** Statement under the cursor (or the last one before it). */
export function statementAt(text, offset, dialect) {
  const all = splitStatements(text, dialect);
  if (!all.length) return null;
  let best = all[0];
  for (const s of all) {
    if (s.start <= offset) best = s;
    if (offset >= s.start && offset <= s.end + 1) return s;
  }
  return best;
}

/** The first keyword of a statement, lower case, past comments and opening brackets. */
export function firstWord(sql, dialect) {
  const s = String(sql);
  const word = (t) => /[a-z_][a-z0-9_$]*/i.exec(maskCode(t, dialect))?.[0].toLowerCase();
  return word(s.slice(0, 2000)) || (s.length > 2000 && word(s)) || '';
}

/** Why a statement deserves a second look before it runs, or null. */
export function dangerOf(sql, dialect) {
  if (dialect === 'mongo') {
    const m = /\.(deleteMany|remove)\(\s*(?:\{\s*\})?\s*\)|\.(drop|dropDatabase)\(\s*\)/.exec(sql);
    return m ? (m[2] ? 'This drops a whole collection.' : 'This deletes every document in the collection.') : null;
  }
  const code = maskCode(sql, dialect);
  const w = firstWord(sql, dialect);
  if ((w === 'delete' || w === 'update') && !/\bwhere\b/i.test(code)) return w === 'delete' ? 'DELETE without WHERE removes every row of the table.' : 'UPDATE without WHERE changes every row of the table.';
  if (w === 'truncate') return 'TRUNCATE removes every row of the table.';
  if (w === 'drop') return `DROP removes the ${(/\bdrop\s+(?:materialized\s+)?(\w+)/i.exec(code) || [])[1]?.toLowerCase() || 'object'} for good.`;
  if (w === 'alter' && /\bdrop\b(?!\s+(?:default|not\b|constraint|index|identity|expression))/i.test(code)) return 'This drops a column (or partition) and its data.';
  return null;
}

/** Names written as :name in the code of a statement, in order, each once. (`::type`, `a[1:n]` and `:=` are not.) */
const PARAM = /(?<![:\w$\]])\:([A-Za-z_]\w*)/g;
export function findParams(sql, dialect) {
  if (dialect === 'mongo' || !sql.includes(':')) return [];
  return [...new Set([...maskCode(sql, dialect).matchAll(PARAM)].map((m) => m[1]))];
}
/** What the user typed for a parameter → SQL: numbers, NULL, TRUE / FALSE and 'quoted text' as they are, the rest as text. */
export function paramLiteral(v, dialect) {
  const s = String(v ?? '');
  const t = s.trim();
  if (/^(null|true|false)$/i.test(t)) return t.toUpperCase();
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(t)) return t;
  if (/^'(?:[^']|'')*'$/.test(t)) return t;
  return "'" + (dialect === 'mysql' ? s.replace(/\\/g, '\\\\') : s).replace(/'/g, "''") + "'";
}
export function fillParams(sql, values, dialect) {
  let out = '';
  let from = 0;
  for (const m of maskCode(sql, dialect).matchAll(PARAM)) {
    if (!(m[1] in values)) continue;
    out += sql.slice(from, m.index) + paramLiteral(values[m[1]], dialect);
    from = m.index + m[0].length;
  }
  return out + sql.slice(from);
}
// ---- end shared ----
