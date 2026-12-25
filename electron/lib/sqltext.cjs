'use strict';
// SQL text helpers shared by the drivers, the MCP server and the tests: statement splitting,
// keyword scanning that ignores strings and comments, :name parameters, identifier quoting and literal escaping.

// ---- shared with src/lib/sqlsplit.js (a test keeps the two in sync) ----
/** Where the quoted text that starts at `s` ends (just past the closing quote). */
function quoteEnd(text, s, escapes) {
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
function maskCode(text, dialect) {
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
function splitStatements(text, dialect = 'pg') {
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
function statementAt(text, offset, dialect) {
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
function firstWord(sql, dialect) {
  const s = String(sql);
  const word = (t) => /[a-z_][a-z0-9_$]*/i.exec(maskCode(t, dialect))?.[0].toLowerCase();
  return word(s.slice(0, 2000)) || (s.length > 2000 && word(s)) || '';
}

/** Why a statement deserves a second look before it runs, or null. */
function dangerOf(sql, dialect) {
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
function findParams(sql, dialect) {
  if (dialect === 'mongo' || !sql.includes(':')) return [];
  return [...new Set([...maskCode(sql, dialect).matchAll(PARAM)].map((m) => m[1]))];
}
/** What the user typed for a parameter → SQL: numbers, NULL, TRUE / FALSE and 'quoted text' as they are, the rest as text. */
function paramLiteral(v, dialect) {
  const s = String(v ?? '');
  const t = s.trim();
  if (/^(null|true|false)$/i.test(t)) return t.toUpperCase();
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(t)) return t;
  if (/^'(?:[^']|'')*'$/.test(t)) return t;
  return "'" + (dialect === 'mysql' ? s.replace(/\\/g, '\\\\') : s).replace(/'/g, "''") + "'";
}
function fillParams(sql, values, dialect) {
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

/** Lower-case words of the statement that are real SQL keywords/identifiers (strings and comments removed). */
function codeWords(sql, dialect) {
  return maskCode(sql, dialect).toLowerCase().match(/[a-z_][a-z0-9_$]*/g) || [];
}

const READ_START = new Set(['select', 'with', 'show', 'explain', 'describe', 'desc', 'values', 'table', 'pragma']);
// Reserved words that only appear in a write (an unquoted column can't be called this), plus functions with side
// effects. pg / MySQL / SQLite also run MCP reads in a read-only transaction or handle, so this is a second wall;
// for DB2 it is the main one.
const WRITE_WORDS = new Set([
  'insert', 'update', 'delete', 'merge', 'create', 'drop', 'alter', 'truncate', 'grant', 'revoke', 'call', 'into',
  'outfile', 'dumpfile', 'nextval', 'setval', 'pg_terminate_backend', 'pg_cancel_backend', 'lo_import', 'lo_export',
  'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_write_file', 'dblink', 'dblink_exec', 'load_extension',
  'set_config', 'pg_advisory_lock', 'pg_notify',
]);
// words that are fine inside a read query even though they look like the ones above
const PRAGMA_READ = /^pragma\s+(table_info|table_xinfo|index_list|index_info|foreign_key_list|database_list|table_list)\b/i;

/** Conservative read-only check used by the MCP server: one statement, starts like a read, no write words. */
function readOnlyProblem(sql, dialect) {
  const stmts = splitStatements(sql, dialect);
  if (stmts.length !== 1) return stmts.length ? 'Only one statement per call is allowed.' : 'Empty query.';
  const words = codeWords(stmts[0].sql, dialect);
  const first = words[0];
  if (!READ_START.has(first)) return `"${first}" is not a read statement. This connection is read-only.`;
  if (first === 'pragma' && !PRAGMA_READ.test(stmts[0].sql)) return 'Only informational PRAGMAs are allowed.';
  if (first === 'explain' && words.includes('analyze')) return 'EXPLAIN ANALYZE runs the statement; use explain with analyze=false.';
  const bad = words.slice(1).find((w) => WRITE_WORDS.has(w));
  if (bad) return `"${bad.toUpperCase()}" is not allowed on a read-only connection.`;
  return null;
}

/** Does a statement only read? A WITH that ends in (or contains) INSERT / UPDATE / DELETE does not, nor does SELECT … INTO. */
function statementKind(sql, dialect) {
  const w = firstWord(sql, dialect);
  if (!READ_START.has(w)) return 'write';
  if (w === 'pragma') return PRAGMA_READ.test(String(sql).trim()) || !/[=(]/.test(maskCode(sql, dialect)) ? 'read' : 'write';
  if (w === 'with' || w === 'select' || w === 'explain') {
    const code = maskCode(sql, dialect);
    if (w === 'select') return /\binto\b/i.test(code) ? 'write' : 'read';
    if (w === 'explain' && !/\banaly[sz]e\b/i.test(code)) return 'read';
    if (/(?<!\bfor\s+(?:no\s+key\s+)?)\b(insert|update|delete|merge)\b/i.test(code)) return 'write';
  }
  return 'read';
}
// Asking again can give another answer (clocks, sequences, server state), so these results are not kept.
const VOLATILE = /\b(nextval|currval|lastval|setval|random|rand|randomblob|now|sysdate|clock_timestamp|statement_timestamp|current_timestamp|current_time|localtimestamp|curtime|uuid|uuid_generate_v\d|gen_random_uuid|last_insert_id|last_insert_rowid|changes|total_changes|sleep|pg_\w+|processlist|innodb_trx|performance_schema)\b/i;
function cacheable(sql, dialect) {
  if (dialect === 'mongo') return true;
  if (['show', 'explain', 'pragma', 'describe', 'desc'].includes(firstWord(sql, dialect))) return false;
  return !VOLATILE.test(maskCode(sql, dialect));
}

// ---------- quoting ----------
function quoteIdent(name, dialect) {
  const s = String(name);
  if (dialect === 'mysql') return '`' + s.replace(/`/g, '``') + '`';
  return '"' + s.replace(/"/g, '""') + '"';
}
function qualified(schema, table, dialect) {
  if (dialect === 'sqlite' && (!schema || schema === 'main')) return quoteIdent(table, dialect);
  return schema ? quoteIdent(schema, dialect) + '.' + quoteIdent(table, dialect) : quoteIdent(table, dialect);
}
/** A literal for dump files. */
function literal(v, dialect) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : `'${v}'`;
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return dialect === 'pg' ? (v ? 'TRUE' : 'FALSE') : (v ? '1' : '0');
  if (v instanceof Date) return `'${isoLocal(v, dialect)}'`;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    const hex = Buffer.from(v).toString('hex');
    if (dialect === 'pg') return `'\\x${hex}'`;
    if (dialect === 'db2') return `BX'${hex}'`;
    return `X'${hex}'`;
  }
  if (typeof v === 'object') v = JSON.stringify(v);
  let s = String(v).replace(/'/g, "''");
  if (dialect === 'mysql') s = s.replace(/\\/g, '\\\\');
  if (dialect === 'pg' && /[\0]/.test(s)) s = s.replace(/\0/g, '');
  return `'${s}'`;
}
function isoLocal(d, dialect) {
  const iso = d.toISOString();
  return dialect === 'mysql' || dialect === 'db2' ? iso.replace('T', ' ').replace('Z', '') : iso;
}

/** Placeholder for the n-th (1-based) parameter. */
const placeholder = (dialect, n) => (dialect === 'pg' ? '$' + n : '?');

/** Strip a trailing semicolon and comments at the end so the text can be wrapped in a subquery. */
function bareStatement(sql) {
  return String(sql).trim().replace(/;+\s*$/, '');
}

module.exports = { maskCode, splitStatements, statementAt, firstWord, dangerOf, findParams, fillParams, paramLiteral, codeWords, readOnlyProblem, statementKind, cacheable, quoteIdent, qualified, literal, placeholder, bareStatement };
