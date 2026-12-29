/*
 * The module the runtime adds to every app worker. Its source is a string so the platform can
 * hand it to the Worker Loader; it has no imports.
 */

/** The module name app workers import it by. */
export const BINDINGS_SHIM_MODULE = "__rootstock/bindings.js";

/** The env key that maps each binding name to its kind ("sql", "kv", "blob", "queue"). */
export const BINDINGS_KEY = "__rootstock_bindings";

/** The env key with the host's decision on each resource the app asked for (env.RS.resources). */
export const RESOURCES_KEY = "__rootstock_resources";

export const BINDINGS_SHIM_SOURCE = `// Wraps the platform's binding stubs in env into the shapes of @graftweb/rootstock-protocol.
// Plain JavaScript without imports: the runtime adds it to every app worker as
// "__rootstock/bindings.js". wrapEnv() is idempotent and leaves unknown keys untouched.

const WRAPPED = Symbol.for("rootstock.bindings.wrapped");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class RootstockError extends Error {
  constructor(error) {
    super(error.message);
    this.name = "RootstockError";
    this.code = error.code;
    this.hint = error.hint;
    this.detail = error.detail;
    this.requestId = error.requestId;
  }
}

function unwrap(result) {
  if (result && result.ok === true) return result.value;
  if (result && result.ok === false) throw new RootstockError(result.error);
  throw new RootstockError({ code: "E_INTERNAL", message: "unexpected binding response" });
}

function invalid(message) {
  return new RootstockError({ code: "E_REQUEST_INVALID", message });
}

// ---- SQL ----

function sqlValue(value) {
  if (value === null || typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  if (value === undefined) throw invalid("SQL parameters cannot be undefined; use null");
  throw invalid("unsupported SQL parameter type: " + Object.prototype.toString.call(value));
}

class SqlStatement {
  constructor(stub, sql, params, budget) {
    this.stub = stub;
    this.sql = sql;
    this.params = params;
    this.budget = budget;
  }
  bind(...values) {
    return new SqlStatement(this.stub, this.sql, values.map(sqlValue), this.budget);
  }
  query(fields) {
    // budget only when the app gave one, so a binding of another version sees what it knows.
    return this.stub.query(Object.assign({ sql: this.sql, params: this.params }, fields, this.budget === undefined ? {} : { budget: this.budget }));
  }
  async all() {
    return unwrap(await this.query({ mode: "all" }));
  }
  async first(column) {
    return unwrap(await this.query({ mode: "first", column }));
  }
  async run() {
    return unwrap(await this.query({ mode: "run" }));
  }
  async raw(options) {
    const columnNames = Boolean(options && options.columnNames);
    return unwrap(await this.query({ mode: "raw", columnNames }));
  }
}

class SqlDatabase {
  constructor(stub, budget) {
    this.stub = stub;
    this.budget = budget;
  }
  prepare(sql) {
    if (typeof sql !== "string") throw invalid("prepare() takes a SQL string");
    return new SqlStatement(this.stub, sql, [], this.budget);
  }
  async batch(statements, options) {
    const list = Array.from(statements, (s) => {
      if (!(s instanceof SqlStatement)) throw invalid("batch() takes statements from prepare()");
      return { sql: s.sql, params: s.params };
    });
    const expect = options && options.expect;
    if (this.budget !== undefined) return unwrap(await this.stub.batch(list, expect, this.budget));
    return unwrap(await (expect === undefined ? this.stub.batch(list) : this.stub.batch(list, expect)));
  }
  async exec(sql) {
    return unwrap(await this.stub.exec(sql));
  }
  withBudget(budget) {
    const valid = budget !== null && typeof budget === "object" && Object.keys(budget).every((k) => k === "rowsRead") && Number.isSafeInteger(budget.rowsRead) && budget.rowsRead > 0;
    if (!valid) throw invalid("a SQL budget is { rowsRead }, a positive integer");
    return new SqlDatabase(this.stub, { rowsRead: budget.rowsRead });
  }
}

// ---- KV ----

function toBytes(value) {
  if (typeof value === "string") return encoder.encode(value).buffer;
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  throw invalid("a value must be a string, an ArrayBuffer or a typed array");
}

function decodeAs(bytes, type) {
  if (bytes === null) return null;
  if (type === "arrayBuffer") return bytes;
  const text = decoder.decode(bytes);
  return type === "json" ? JSON.parse(text) : text;
}

function typeOf(options) {
  const type = typeof options === "string" ? options : options && options.type;
  if (type === undefined || type === "text" || type === "json" || type === "arrayBuffer") return type || "text";
  throw invalid("unsupported type " + type + "; use text, json or arrayBuffer");
}

class KvStore {
  constructor(stub) {
    this.stub = stub;
  }
  async get(key, options) {
    const type = typeOf(options);
    const entry = unwrap(await this.stub.get(key));
    return decodeAs(entry ? entry.value : null, type);
  }
  async getWithMetadata(key, options) {
    const type = typeOf(options);
    const entry = unwrap(await this.stub.get(key));
    return entry ? { value: decodeAs(entry.value, type), metadata: entry.metadata ?? null } : { value: null, metadata: null };
  }
  async put(key, value, options) {
    const o = options || {};
    unwrap(await this.stub.put(key, toBytes(value), { ttlSeconds: o.ttlSeconds ?? o.expirationTtl, metadata: o.metadata }));
  }
  async delete(key) {
    unwrap(await this.stub.delete(key));
  }
  async list(options) {
    return unwrap(await this.stub.list(options || {}));
  }
}

// ---- Blob ----

function blobBody(body) {
  if (body instanceof ReadableStream) return body;
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.stream();
  return toBytes(body);
}

function blobObject(entry) {
  let used = false;
  const read = () => {
    if (used) return Promise.reject(new TypeError("the body has already been read"));
    used = true;
    return new Response(entry.body).arrayBuffer();
  };
  const object = Object.assign({}, entry.meta);
  Object.defineProperties(object, {
    body: {
      get() {
        used = true;
        return entry.body;
      },
    },
    bodyUsed: {
      get() {
        return used;
      },
    },
    arrayBuffer: { value: read },
    text: {
      value: async () => decoder.decode(await read()),
    },
    json: {
      value: async () => JSON.parse(decoder.decode(await read())),
    },
  });
  return object;
}

class BlobStore {
  constructor(stub) {
    this.stub = stub;
  }
  async get(key, options) {
    const entry = unwrap(await this.stub.get(key, options || {}));
    if (entry === null) return null;
    return entry.body ? blobObject(entry) : entry.meta;
  }
  async head(key) {
    return unwrap(await this.stub.head(key));
  }
  async put(key, body, options) {
    const o = Object.assign({}, options);
    if (typeof Blob !== "undefined" && body instanceof Blob) o.size = body.size;
    return unwrap(await this.stub.put(key, blobBody(body), o));
  }
  async delete(keys) {
    unwrap(await this.stub.delete(Array.isArray(keys) ? keys : [keys]));
  }
  async list(options) {
    return unwrap(await this.stub.list(options || {}));
  }
}

// ---- Queue ----

function message(body, options) {
  let text;
  try {
    text = JSON.stringify(body);
  } catch (error) {
    throw invalid("a queue message must be JSON serializable: " + error.message);
  }
  if (text === undefined) throw invalid("a queue message must be JSON serializable");
  const o = options || {};
  return { body: text, delaySeconds: o.delaySeconds, dedupKey: o.dedupKey };
}

class Queue {
  constructor(stub) {
    this.stub = stub;
  }
  async send(body, options) {
    unwrap(await this.stub.send([message(body, options)]));
  }
  async sendBatch(messages) {
    unwrap(await this.stub.send(Array.from(messages, (m) => message(m.body, m))));
  }
}

const WRAPPERS = { sql: SqlDatabase, kv: KvStore, blob: BlobStore, queue: Queue };

export function wrapEnv(env) {
  if (!env || env[WRAPPED]) return env;
  const kinds = env.__rootstock_bindings || {};
  const out = Object.assign({}, env);
  for (const name of Object.keys(kinds)) {
    const Wrapper = WRAPPERS[kinds[name]];
    const raw = env[name];
    if (Wrapper && raw && !(raw instanceof Wrapper)) out[name] = new Wrapper(raw);
  }
  Object.defineProperty(out, WRAPPED, { value: true });
  return out;
}
`;
