'use strict';
// Pelican's MCP server (Streamable HTTP, JSON responses) on 127.0.0.1.
//
// Every connection is closed to AI clients until you open it in the MCP window. Per connection you choose:
//   access  off | read | write          read-only runs inside a READ ONLY transaction (pg, MySQL) or a read-only
//                                       handle (SQLite), on top of a statement check; Db2 relies on the check
//   scope   all | custom                custom = only the schemas / tables you tick; the tables a statement touches
//                                       are read from the database's own planner (EXPLAIN), not guessed from text
//   confirm ask before every write      asked in the AI client (MCP elicitation); a dialog in Pelican when it can't
//
// The agent panel uses a second instance of this server (see agent.cjs) with its own token, access levels and a few
// tools that work on the window (deps.extra).
const http = require('http');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { readOnlyProblem, statementKind, splitStatements } = require('./lib/sqltext.cjs');

const lazy = { get EJSON() { return require('mongodb').BSON.EJSON; } }; // the MongoDB driver is big: load it when it is used
const als = new AsyncLocalStorage(); // { session, send } of the request being served
const GRANT_MS = 10 * 60 * 1000;
const ELICIT_MS = 4.5 * 60 * 1000; // AI clients give up on a tool call after about 5 minutes
const MAX_TOKENS = 18000; // AI clients cut (or refuse) longer answers
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const scopeKey = (db, schema) => `${db || ''}|${schema}`;
const same = (a, b, ci) => (ci ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);

/** Can this policy see db.schema.table? (table omitted = "anything in this schema"). */
function allowed(policy, db, schema, table, ci) {
  if (!policy || policy.access === 'off' || !policy.access) return false;
  if (policy.scope !== 'custom') return true;
  for (const [key, entry] of Object.entries(policy.allow || {})) {
    const [kdb, ks] = key.split('|');
    if (kdb && db && !same(kdb, db, ci)) continue;
    if (!same(ks, schema, ci)) continue;
    if (entry === '*' || table == null) return true;
    if (Array.isArray(entry) && entry.some((t) => same(t, table, ci))) return true;
  }
  return false;
}
function schemaVisible(policy, db, schema, ci) {
  if (policy.scope !== 'custom') return true;
  return Object.keys(policy.allow || {}).some((key) => { const [kdb, ks] = key.split('|'); return (!kdb || !db || same(kdb, db, ci)) && same(ks, schema, ci); });
}

class McpServer {
  /**
   * deps: {
   *   config() → { mcp, connections }, open(id) → { cfg, driver }, log(entry), activity(entry),
   *   confirm({ connection, sql, tool }) → Promise<bool>     the fallback when the client can't ask the user
   *   — agent panel only —
   *   ask(connection, 'read' | 'write') → Promise            the user decides about a connection that is not shared (enough)
   *   extra: { tools(), call(name, args, server) }, keep: true (activity entries carry rows for the chat), instructions
   * }
   */
  constructor(deps) { this.deps = deps; this.server = null; this.sessions = new Map(); this.pending = new Map(); this.grants = new Map(); this.seq = 0; }

  get settings() { return this.deps.config().mcp || {}; }
  policy(id) { return this.settings.policies?.[id] || { access: 'off' }; }
  enabledConnections() {
    return this.deps.config().connections.filter((c) => (this.policy(c.id).access || 'off') !== 'off');
  }

  start() {
    const { port = 7429 } = this.settings;
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => this.handle(req, res).catch((e) => { try { res.writeHead(500); res.end(String(e.message)); } catch { /* closed */ } }));
      srv.once('error', reject);
      srv.requestTimeout = 0; // a call may wait for the user
      srv.listen(port, '127.0.0.1', () => { this.server = srv; this.port = srv.address().port; resolve(this.port); });
    });
  }
  stop() { return new Promise((r) => { if (!this.server) return r(); this.server.close(() => r()); this.server.closeAllConnections?.(); this.server = null; }); }
  get running() { return !!this.server; }

  async handle(req, res) {
    const send = (code, body, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(body == null ? '' : JSON.stringify(body)); };
    // only this machine, and never a web page in a browser (DNS-rebinding / CSRF)
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return send(403, { error: 'forbidden host' });
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return send(403, { error: 'forbidden origin' });
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/mcp') return send(404, { error: 'not found — the endpoint is /mcp' });
    const token = this.settings.token;
    if (token && this.settings.requireToken !== false) {
      const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const a = Buffer.from(got); const b = Buffer.from(token);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return send(401, { error: 'missing or wrong token (Authorization: Bearer …)' }, { 'WWW-Authenticate': 'Bearer' });
    }
    const sid = String(req.headers['mcp-session-id'] || '');
    if (req.method === 'DELETE') { this.sessions.delete(sid); return send(200, null); }
    if (req.method !== 'POST') return send(405, null, { Allow: 'POST' });

    const parts = [];
    let size = 0;
    for await (const chunk of req) { parts.push(chunk); size += chunk.length; if (size > 4e6) return send(413, { error: 'too large' }); }
    let msg;
    try { msg = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return send(400, rpcError(null, -32700, 'Parse error')); }
    const list = Array.isArray(msg) ? msg : [msg];
    // answers to our own questions (elicitation)
    for (const m of list) if (m && m.method === undefined && m.id != null && this.pending.has(m.id)) { this.pending.get(m.id)(m.error ? null : m.result); this.pending.delete(m.id); }
    const reqs = list.filter((m) => m && (m.method !== undefined || !('result' in m || 'error' in m)));
    if (!reqs.length) return send(202, null);
    let session = this.sessions.get(sid) || null;
    const headers = {};
    const init = reqs.find((m) => m.method === 'initialize');
    if (init) {
      session = { id: crypto.randomUUID(), elicit: !!init.params?.capabilities?.elicitation, client: init.params?.clientInfo?.title || init.params?.clientInfo?.name || '' };
      this.sessions.set(session.id, session);
      if (this.sessions.size > 200) this.sessions.delete(this.sessions.keys().next().value);
      headers['Mcp-Session-Id'] = session.id;
    }
    // A tool call may have to ask the user something first, so it answers as an event stream when the client can read one.
    const sse = session?.elicit && !this.deps.ask && /text\/event-stream/.test(String(req.headers.accept || '')) && reqs.some((m) => m.method === 'tools/call');
    if (!sse) {
      const replies = [];
      for (const m of reqs) { const r = await als.run({ session }, () => this.rpc(m)); if (r) replies.push(r); }
      if (!replies.length) return send(202, null, headers);
      return send(200, Array.isArray(msg) ? replies : replies[0], headers);
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', ...headers });
    const write = (obj) => { try { res.write(`event: message\ndata: ${JSON.stringify(obj)}\n\n`); } catch { /* closed */ } };
    const ctx = { session, send: write, closed: false };
    res.on('close', () => { ctx.closed = true; });
    for (const m of reqs) { const r = await als.run(ctx, () => this.rpc(m)); if (r) write(r); }
    res.end();
  }

  /** Ask the user through the AI client. Returns the result, or null when this client can't. */
  async elicit(message, requestedSchema) {
    const ctx = als.getStore();
    if (!ctx?.send || !ctx.session?.elicit || ctx.closed) return null;
    const id = `pelican-${++this.seq}`;
    const answer = new Promise((resolve) => {
      const t = setTimeout(() => { this.pending.delete(id); resolve({ action: 'cancel' }); }, ELICIT_MS);
      this.pending.set(id, (r) => { clearTimeout(t); resolve(r || { action: 'cancel' }); });
    });
    ctx.send({ jsonrpc: '2.0', id, method: 'elicitation/create', params: { message, requestedSchema } });
    return answer;
  }
  /** May this change run? Throws when the user says no. */
  async approve(c, sql, tool) {
    if (this.policy(c.id).confirmWrites === false || (this.grants.get(c.id) || 0) > Date.now()) return;
    const r = await this.elicit(`Pelican: change data on “${c.name}”?\n\n${sql.length > 1500 ? sql.slice(0, 1500) + '…' : sql}`, { type: 'object', properties: {
      allow_10_min: { type: 'boolean', title: 'Allow changes on this connection for 10 minutes', default: false } } });
    if (r) {
      if (r.action !== 'accept') throw denied('The user declined this change.');
      if (r.content?.allow_10_min) this.grants.set(c.id, Date.now() + GRANT_MS);
      return;
    }
    if (!(await this.deps.confirm({ connection: c.name, id: c.id, sql, tool }))) throw denied('The user declined this change.');
  }

  async rpc(m) {
    if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return m && m.id != null ? rpcError(m.id, -32600, 'Invalid request') : null;
    const isNote = m.id === undefined || m.id === null;
    try {
      let result;
      switch (m.method) {
        case 'initialize': {
          const want = m.params?.protocolVersion;
          result = {
            protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[1],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'pelican', title: 'Pelican database client', version: require('../package.json').version },
            instructions: this.deps.instructions ?? INSTRUCTIONS,
          };
          break;
        }
        case 'ping': result = {}; break;
        case 'tools/list': result = { tools: this.tools() }; break;
        case 'tools/call': result = await this.call(m.params?.name, m.params?.arguments || {}, m.params?._meta || {}); break;
        case 'resources/list': result = { resources: [] }; break;
        case 'prompts/list': result = { prompts: [] }; break;
        default:
          if (m.method.startsWith('notifications/')) return null;
          return isNote ? null : rpcError(m.id, -32601, `Method not found: ${m.method}`);
      }
      return isNote ? null : { jsonrpc: '2.0', id: m.id, result };
    } catch (e) {
      return isNote ? null : rpcError(m.id, -32603, e.message);
    }
  }

  tools() {
    const conns = this.enabledConnections();
    const names = conns.map((c) => c.name);
    const anyWrite = !!this.deps.ask || conns.some((c) => this.policy(c.id).access === 'write');
    const sql = conns.some((c) => c.type !== 'mongo');
    const mongo = conns.some((c) => c.type === 'mongo');
    const conn = { type: 'string', description: `Connection name. Open connections: ${names.length ? names.join(', ') : '(none — the user has not shared any)'}` };
    const where = {
      database: { type: 'string', description: 'PostgreSQL: database name (default: the connection\'s database).' },
      schema: { type: 'string', description: 'Schema (PostgreSQL / Db2), database (MySQL) or database (MongoDB) to use for unqualified names.' },
    };
    const t = [
      { name: 'list_connections', title: 'List database connections', description: 'Database connections the user has shared with you, with their access level (read or write) and scope.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      { name: 'list_tables', title: 'List tables', description: 'Schemas and tables (or MongoDB databases and collections) you may use on a connection, with estimated row counts. On a big database pass schema or filter, or use search_schema.', inputSchema: { type: 'object', properties: { connection: conn, ...where, filter: { type: 'string', description: 'Only names containing this text.' } }, required: ['connection'] }, annotations: { readOnlyHint: true } },
      { name: 'search_schema', title: 'Find tables and columns by name', description: 'Tables and columns whose name contains any of the given words, across all shared schemas. The quickest way to find where something is stored in a database you do not know.', inputSchema: { type: 'object', properties: { connection: conn, text: { type: 'string', description: 'One or more words, e.g. "invoice customer_id".' }, database: where.database, schema: { type: 'string' } }, required: ['connection', 'text'] }, annotations: { readOnlyHint: true } },
      { name: 'describe_table', title: 'Describe a table', description: 'Columns (type, nullability, default, primary key), indexes, foreign keys, partitioning (key and partitions with their bounds) and the CREATE statement of one table or collection.', inputSchema: { type: 'object', properties: { connection: conn, schema: { type: 'string' }, table: { type: 'string' }, database: where.database }, required: ['connection', 'schema', 'table'] }, annotations: { readOnlyHint: true } },
    ];
    if (sql) {
      t.push({ name: 'query', title: 'Run a read-only SQL query', description: 'Run one SELECT / WITH / SHOW / EXPLAIN statement and get rows back as JSON. Reads only; the connection\'s scope limits which tables you can touch.', inputSchema: { type: 'object', properties: { connection: conn, sql: { type: 'string' }, ...where, max_rows: { type: 'integer', minimum: 1, maximum: 5000, description: 'Default 200.' } }, required: ['connection', 'sql'] }, annotations: { readOnlyHint: true } });
      t.push({ name: 'explain', title: 'Explain a query', description: 'The execution plan of one SQL statement as a tree (node type, table, estimated cost and rows). analyze=true also runs it (reads only, unless the connection allows writes) and adds real timings.', inputSchema: { type: 'object', properties: { connection: conn, sql: { type: 'string' }, ...where, analyze: { type: 'boolean' } }, required: ['connection', 'sql'] }, annotations: { readOnlyHint: true } });
      if (anyWrite) t.push({ name: 'execute', title: 'Run a SQL statement that changes data', description: 'Run one INSERT / UPDATE / DELETE / DDL statement on a connection where the user allowed writes. The user may be asked to approve it first.', inputSchema: { type: 'object', properties: { connection: conn, sql: { type: 'string' }, ...where }, required: ['connection', 'sql'] }, annotations: { destructiveHint: true } });
    }
    if (mongo) {
      t.push({ name: 'mongo_find', title: 'Find MongoDB documents', description: 'find() on a collection. filter / projection / sort are MongoDB Extended JSON objects (use {"$oid": "…"} and {"$date": "…"}).', inputSchema: { type: 'object', properties: { connection: conn, database: { type: 'string' }, collection: { type: 'string' }, filter: { type: 'object' }, projection: { type: 'object' }, sort: { type: 'object' }, limit: { type: 'integer', minimum: 1, maximum: 5000 } }, required: ['connection', 'collection'] }, annotations: { readOnlyHint: true } });
      t.push({ name: 'mongo_aggregate', title: 'Aggregate MongoDB documents', description: 'aggregate() on a collection. $out and $merge need write access. $lookup / $unionWith collections must be in scope.', inputSchema: { type: 'object', properties: { connection: conn, database: { type: 'string' }, collection: { type: 'string' }, pipeline: { type: 'array', items: { type: 'object' } }, limit: { type: 'integer' } }, required: ['connection', 'collection', 'pipeline'] }, annotations: { readOnlyHint: true } });
      if (anyWrite) t.push({ name: 'mongo_write', title: 'Change MongoDB documents', description: 'insertOne / insertMany / updateOne / updateMany / deleteOne / deleteMany on a collection where writes are allowed.', inputSchema: { type: 'object', properties: { connection: conn, database: { type: 'string' }, collection: { type: 'string' }, operation: { type: 'string', enum: ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany'] }, filter: { type: 'object' }, update: { type: 'object' }, document: { type: 'object' }, documents: { type: 'array', items: { type: 'object' } } }, required: ['connection', 'collection', 'operation'] }, annotations: { destructiveHint: true } });
    }
    return this.deps.extra ? [...t, ...this.deps.extra.tools(conn, where)] : t;
  }

  conn(name) {
    const all = this.enabledConnections();
    const c = all.find((x) => x.name === name) || all.find((x) => x.id === name) || all.find((x) => x.name.toLowerCase() === String(name || '').toLowerCase());
    if (!c) throw new UserError(`No shared connection called "${name}". Shared: ${all.map((x) => x.name).join(', ') || 'none'}.`);
    return c;
  }
  /** The policy of a connection after making sure it allows `need`; the agent panel can ask the user for more. */
  async access(c, need = 'read') {
    const short = () => { const a = this.policy(c.id).access || 'off'; return a === 'off' || a === 'ask' || (need === 'write' && a !== 'write'); };
    if (need === 'write' && c.readOnly) throw denied(`"${c.name}" is opened read-only in Pelican.`);
    if (short() && this.deps.ask) await this.deps.ask(c, need);
    if (!short()) return this.policy(c.id);
    if (need === 'write' && !['off', 'ask'].includes(this.policy(c.id).access || 'off')) throw denied(`"${c.name}" is read-only for ${this.deps.ask ? 'you' : 'AI clients'}. The user can change that in Pelican → AI access.`);
    throw denied(`The user did not share "${c.name}" with you.`);
  }

  async call(name, a, meta = {}) {
    const started = Date.now();
    const entry = { time: new Date().toISOString(), tool: name, connection: a.connection || '', sql: a.sql || (a.collection ? `${a.collection}${a.operation ? '.' + a.operation : ''}` : a.table ? `${a.schema ? a.schema + '.' : ''}${a.table}` : a.text || ''), ok: true, ...(this.deps.keep ? { use: meta['claudecode/toolUseId'] } : {}) };
    try {
      const out = await this.dispatch(name, a, entry);
      entry.ms = Date.now() - started;
      this.deps.activity(entry);
      return { content: [{ type: 'text', text: typeof out === 'string' ? out : fit(out) }] };
    } catch (e) {
      entry.ok = false; entry.error = e.message; entry.ms = Date.now() - started;
      entry.denied = e instanceof UserError && e.denied;
      this.deps.activity(entry);
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }
  }

  async dispatch(name, a, entry) {
    if (name === 'list_connections') {
      return this.enabledConnections().map((c) => {
        const p = this.policy(c.id);
        return { name: c.name, type: c.type, database: c.database || c.file || undefined, access: p.access === 'ask' ? 'the user is asked the first time you use it' : c.readOnly ? 'read' : p.access, scope: p.scope === 'custom' ? Object.entries(p.allow || {}).map(([k, v]) => `${k.replace(/^\|/, '').replace('|', '.')}${v === '*' ? '.*' : ` (${v.join(', ')})`}`) : 'everything', max_rows: p.maxRows || 200 };
      });
    }
    if (this.deps.extra?.has(name)) return this.deps.extra.call(name, a, entry, this);
    const c = this.conn(a.connection);
    const policy = await this.access(c);
    entry.connection = c.name;
    const { driver } = await this.deps.open(c.id);
    const ci = c.type === 'mysql';
    const db = c.type === 'postgres' ? (a.database || c.database || 'postgres') : null;
    const maxRows = Math.min(+a.max_rows || +a.limit || policy.maxRows || 200, policy.maxRows || 5000);

    if (name === 'list_tables') {
      const schemas = a.schema ? [a.schema] : await driver.schemas(db);
      const f = String(a.filter || '').toLowerCase();
      const found = [];
      for (const s of schemas) if (schemaVisible(policy, db, s, ci)) for (const o of await driver.objects(db, s)) if (allowed(policy, db, s, o.name, ci) && (!f || o.name.toLowerCase().includes(f))) found.push([s, o]);
      const out = {};
      const brief = found.length > 150; // details of hundreds of tables would drown everything else
      for (const [s, o] of found.slice(0, 1500)) (out[s] ||= []).push(brief ? `${o.name}${o.kind === 'view' ? ' (view)' : ''}${o.rows != null ? ` ~${o.rows}` : ''}` : { name: o.name, type: o.sub || o.kind, rows: o.rows ?? undefined, partition_key: o.partitionKey, partitions: o.partitions, comment: o.comment || undefined });
      return { connection: c.name, type: c.type, database: db || undefined, schemas: out, ...(brief ? { note: `${found.length} tables${found.length > 1500 ? ', the first 1500 are listed' : ''} (name ~rows). Use filter, schema or search_schema to narrow down.` } : {}) };
    }
    if (name === 'search_schema') {
      const words = String(a.text || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
      if (!words.length) throw new UserError('text is empty.');
      const hits = [];
      for (const s of a.schema ? [a.schema] : await driver.schemas(db)) {
        if (!schemaVisible(policy, db, s, ci)) continue;
        const cols = driver.allColumns ? await driver.allColumns(db, s) : Object.fromEntries((await driver.objects(db, s)).map((o) => [o.name, []]));
        for (const [t, list] of Object.entries(cols)) {
          if (!allowed(policy, db, s, t, ci)) continue;
          const inName = words.filter((w) => t.toLowerCase().includes(w));
          const match = list.filter(([n]) => words.some((w) => n.toLowerCase().includes(w)));
          const covered = words.filter((w) => inName.includes(w) || match.some(([n]) => n.toLowerCase().includes(w))).length;
          if (covered) hits.push({ score: covered * 10 + inName.length * 5 - t.length / 100, table: `${s}.${t}`, columns: match.slice(0, 30).map(([n, type]) => `${n} ${type}`) });
        }
      }
      hits.sort((x, y) => y.score - x.score);
      return { matches: hits.slice(0, 60).map(({ score, ...h }) => h), more: hits.length > 60 ? hits.length - 60 : undefined };
    }
    if (name === 'describe_table') {
      // a partition is in scope when the partitioned table it belongs to is
      const parts = driver.partitions ? await driver.partitions(db, a.schema, a.table).catch(() => null) : null;
      const owner = parts?.root || { schema: a.schema, table: a.table };
      if (!allowed(policy, db, owner.schema, owner.table, ci)) throw denied(`${a.schema}.${a.table} is outside this connection's scope.`);
      const [columns, indexes, fks, ddl] = await Promise.all([driver.columns(db, a.schema, a.table), driver.indexes(db, a.schema, a.table), driver.foreignKeys(db, a.schema, a.table), driver.ddl(db, a.schema, a.table).catch(() => '')]);
      const out = { table: `${a.schema}.${a.table}`, columns: columns.map((x) => ({ name: x.name, type: x.type, nullable: x.nullable, default: x.default ?? undefined, primary_key: x.pk || undefined, comment: x.comment || undefined })), indexes: indexes.map((i) => ({ name: i.name, columns: i.columns, unique: i.unique })), foreign_keys: fks.filter((f) => allowed(policy, db, f.ref_schema, f.ref_table, ci)).map((f) => ({ name: f.name, definition: f.def })) };
      if (parts?.key) {
        out.partitioning = {
          partition_by: parts.key,
          partitions: parts.partitions.slice(0, 500).map((x) => ({ name: `${x.schema}.${x.name}`, bound: x.bound, rows: x.rows ?? undefined, ...(x.level > 1 ? { parent: x.parent } : {}), ...(x.key ? { partition_by: x.key } : {}) })),
          note: `Filter on the partition key (${parts.key.replace(/^\w+\s*/, '')}) so PostgreSQL scans only the partitions that can match. Querying ${a.schema}.${a.table} reads all of its partitions.`,
        };
        if (parts.partitions.length > 500) out.partitioning.more = parts.partitions.length - 500;
      }
      if (parts?.partitionOf) out.partition_of = { table: `${parts.partitionOf.schema}.${parts.partitionOf.table}`, bound: parts.partitionOf.bound, top_level: `${parts.root.schema}.${parts.root.table}` };
      out.ddl = ddl;
      return out;
    }
    if (c.type === 'mongo') return this.mongo(name, a, c, policy, driver, maxRows, entry);

    if (name === 'query' || name === 'explain' || name === 'execute') {
      const sql = String(a.sql || '').trim();
      if (!sql) throw new UserError('sql is empty.');
      if (splitStatements(sql, driver.dialect).length !== 1) throw new UserError('Send exactly one statement per call.');
      const kind = statementKind(sql, driver.dialect);
      const write = name === 'execute' || (name === 'explain' && a.analyze && kind === 'write');
      if (write && !(name === 'execute' && kind === 'read')) await this.access(c, 'write');
      if (name === 'query' || (name === 'explain' && a.analyze && !write)) { const p = readOnlyProblem(sql, driver.dialect); if (p) throw denied(p + (policy.access === 'write' ? ' Use the execute tool for changes.' : '')); }
      if (name === 'execute' && kind === 'read') throw new UserError('This is a read statement; use the query tool.');
      // scope: which tables does the statement touch, according to the database itself?
      if (policy.scope === 'custom') {
        let tables;
        try { tables = await driver.planTables(db, sql, { schema: a.schema }); } catch (e) { throw new UserError(e.message); }
        const bad = tables.filter((t) => !allowed(policy, db, t.schema, t.table, ci));
        if (bad.length) throw denied(`Not allowed on this connection: ${[...new Set(bad.map((t) => `${t.schema}.${t.table}`))].join(', ')}. Use list_tables to see what is shared.`);
        if (!tables.length && /\bfrom\b/i.test(sql)) throw denied('Could not tell which tables this statement reads, so it was blocked.');
      }
      if (name === 'explain') {
        const r = await driver.explain(db, sql, { analyze: !!a.analyze, schema: a.schema });
        return { plan: compactPlan(r.plan), analyzed: !!r.analyzed };
      }
      if (name === 'execute') {
        await this.approve(c, sql, name);
        const r = await driver.query(db, sql, [], { maxRows, schema: a.schema });
        entry.rows = r.affected ?? r.rows.length;
        this.deps.log({ connId: c.id, sql, rows: r.affected ?? r.rows.length, type: 'mcp', ok: true, write: true });
        if (this.deps.keep && r.columns.length) entry.result = keep(r);
        return { command: r.command, affected_rows: r.affected ?? undefined, rows: r.rows.length ? r.rows : undefined, columns: r.columns.length ? r.columns.map((x) => x.name) : undefined };
      }
      const r = await driver.query(db, sql, [], { maxRows, readOnly: true, schema: a.schema });
      entry.rows = r.rows.length;
      if (this.deps.keep) entry.result = keep(r);
      this.deps.log({ connId: c.id, sql, rows: r.rows.length, type: 'mcp', ok: true });
      return { columns: r.columns.map((x) => ({ name: x.name, type: x.type })), rows: r.rows, row_count: r.rows.length, truncated: r.truncated || undefined };
    }
    throw new UserError(`Unknown tool: ${name}`);
  }

  async mongo(name, a, c, policy, driver, maxRows, entry) {
    const { EJSON } = lazy;
    const dbName = a.database || a.schema || c.database || driver.defaultDb();
    const check = (coll) => { if (!allowed(policy, null, dbName, coll, false)) throw denied(`${dbName}.${coll} is outside this connection's scope.`); };
    const ej = (v) => (v == null ? v : EJSON.deserialize(v, { relaxed: true }));
    const coll = () => driver.client.db(dbName).collection(a.collection);
    if (name === 'mongo_find') {
      check(a.collection);
      let cur = coll().find(ej(a.filter) || {}, a.projection ? { projection: ej(a.projection) } : {});
      if (a.sort) cur = cur.sort(ej(a.sort));
      const docs = await cur.limit(maxRows + 1).toArray();
      const truncated = docs.length > maxRows;
      entry.rows = Math.min(docs.length, maxRows);
      if (this.deps.keep) entry.result = keepDocs(docs.slice(0, maxRows), truncated);
      return { documents: docs.slice(0, maxRows).map((d) => EJSON.serialize(d, { relaxed: true })), count: Math.min(docs.length, maxRows), truncated: truncated || undefined };
    }
    if (name === 'mongo_aggregate') {
      check(a.collection);
      const pipeline = ej(a.pipeline) || [];
      if (!Array.isArray(pipeline)) throw new UserError('pipeline must be an array.');
      let writes = false;
      for (const st of pipeline) {
        const k = Object.keys(st)[0];
        if (k === '$out' || k === '$merge') { writes = true; check(typeof st[k] === 'string' ? st[k] : st[k].coll || st[k].into); }
        const from = st.$lookup?.from || st.$graphLookup?.from || (typeof st.$unionWith === 'string' ? st.$unionWith : st.$unionWith?.coll);
        if (from) check(from);
      }
      if (writes) { await this.access(c, 'write'); await this.approve(c, `db.${a.collection}.aggregate(${JSON.stringify(a.pipeline)})`, name); }
      const docs = await coll().aggregate(writes ? pipeline : [...pipeline, { $limit: maxRows + 1 }]).toArray();
      entry.rows = Math.min(docs.length, maxRows);
      if (this.deps.keep) entry.result = keepDocs(docs.slice(0, maxRows), docs.length > maxRows);
      return { documents: docs.slice(0, maxRows).map((d) => EJSON.serialize(d, { relaxed: true })), truncated: docs.length > maxRows || undefined };
    }
    if (name === 'mongo_write') {
      check(a.collection);
      await this.access(c, 'write');
      const ops = { insertOne: () => coll().insertOne(ej(a.document)), insertMany: () => coll().insertMany(ej(a.documents) || []), updateOne: () => coll().updateOne(ej(a.filter) || {}, ej(a.update)), updateMany: () => coll().updateMany(ej(a.filter) || {}, ej(a.update)), deleteOne: () => coll().deleteOne(ej(a.filter) || {}), deleteMany: () => coll().deleteMany(ej(a.filter) || {}) };
      if (!ops[a.operation]) throw new UserError('Unknown operation.');
      const text = `db.${a.collection}.${a.operation}(${JSON.stringify(a.filter || a.document || a.documents || {})}${a.update ? ', ' + JSON.stringify(a.update) : ''})`;
      await this.approve(c, text, name);
      const r = await ops[a.operation]();
      this.deps.log({ connId: c.id, sql: text, rows: r.modifiedCount ?? r.deletedCount ?? r.insertedCount ?? 1, type: 'mcp', ok: true, write: true });
      return EJSON.serialize(r, { relaxed: true });
    }
    throw new UserError(`"${c.name}" is MongoDB: use mongo_find, mongo_aggregate${policy.access === 'write' ? ' or mongo_write' : ''}.`);
  }
}

/** Rows for the chat next to a tool call (the model gets the full answer, the panel shows the start of it). */
function keep(r) { return { columns: r.columns.map((x) => ({ name: x.name, type: x.type })), rows: r.rows.slice(0, 200).map((row) => row.map((v) => (typeof v === 'string' && v.length > 500 ? v.slice(0, 500) + '…' : v))), total: r.rows.length, truncated: !!r.truncated }; }
function keepDocs(docs, truncated) {
  const { cell } = require('./drivers/base.cjs');
  const names = [...new Set(docs.slice(0, 200).flatMap((d) => Object.keys(d)))];
  return keep({ columns: names.map((name) => ({ name, type: '' })), rows: docs.map((d) => names.map((n) => cell(d[n]))), truncated });
}
/** Roughly how many tokens a text costs: about 3 characters each for Latin text and digits, 1 for Thai and others. */
function tokens(s) { let n = 0; for (let i = 0; i < s.length; i++) n += s.charCodeAt(i) < 128 ? 0.33 : 1; return n; }
/** The answer as JSON, cut to a size AI clients accept: rows (or documents, or matches) are dropped from the end. */
function fit(out) {
  const text = JSON.stringify(out);
  if (text.length < MAX_TOKENS || tokens(text) <= MAX_TOKENS) return text;
  const key = ['rows', 'documents', 'matches'].find((k) => Array.isArray(out[k]) && out[k].length > 1);
  if (!key) return text.slice(0, Math.floor(text.length * (MAX_TOKENS / tokens(text)))) + '… (cut: the answer was too long)';
  const list = out[key];
  let used = tokens(JSON.stringify({ ...out, [key]: [] })) + 60;
  let n = 0;
  while (n < list.length && (used += tokens(JSON.stringify(list[n])) + 1) <= MAX_TOKENS) n++;
  if (!n) { const t = tokens(JSON.stringify(list[0])); return fit({ ...out, [key]: undefined, first: JSON.stringify(list[0]).slice(0, Math.floor(JSON.stringify(list[0]).length * Math.min(1, (MAX_TOKENS - 500) / t))), note: 'Even one row is too long. Select fewer columns or cut long text with left() / substr().' }); }
  return JSON.stringify({ ...out, [key]: list.slice(0, n), truncated: true, note: `Only the first ${n} of ${list.length} fit in one answer. Select fewer columns, aggregate, or page with LIMIT / OFFSET.` });
}

class UserError extends Error {}
function denied(msg) { const e = new UserError(msg); e.denied = true; return e; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }
function compactPlan(n) {
  const o = { node: n.label };
  if (n.detail) o.detail = n.detail;
  for (const k of ['cost', 'rows', 'actualRows', 'time', 'loops']) if (n[k] != null) o[k] = n[k];
  if (n.children?.length) o.children = n.children.map(compactPlan);
  return o;
}

const INSTRUCTIONS = `Pelican is the user's desktop database client. It shares only the connections the user opened for AI access, each read-only or read-write, optionally limited to some schemas or tables.
Start with list_connections, then list_tables (or search_schema on a big database) and describe_table before writing SQL. Use query for reads (one statement per call; results are capped by max_rows) and explain to look at a plan. PostgreSQL partitioned tables: list_tables shows the parent with partition_key; describe_table lists its partitions and bounds. Query the parent and filter on the partition key so only the matching partitions are scanned; scope set on the parent covers its partitions. Writes (execute, mongo_write) exist only where the user allowed them and may need the user's approval. If a call is denied, tell the user what you needed rather than retrying around it.`;

module.exports = { McpServer, UserError, denied, allowed, scopeKey, fit, tokens };
