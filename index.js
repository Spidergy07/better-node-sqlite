'use strict';
// better-sqlite3's API on top of the built-in node:sqlite. No native code, nothing to compile.
const { DatabaseSync, backup: sqliteBackup } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const codes = require('./codes');

class SqliteError extends Error {
  constructor(message, code) {
    if (typeof code !== 'string') throw new TypeError('Expected second argument to be a string');
    super('' + message);
    this.code = code;
    Error.captureStackTrace?.(this, SqliteError);
  }
}
Object.defineProperty(SqliteError.prototype, 'name', { value: 'SqliteError', writable: true });

// node:sqlite throws a generic Error with a numeric errcode; better-sqlite3 throws SqliteError with the code's name.
// Other errors (bad arguments, errors thrown inside user functions) pass through untouched, as in better-sqlite3.
function sqlite(fn) {
  try {
    return fn();
  } catch (e) {
    if (e?.code !== 'ERR_SQLITE_ERROR' || typeof e.errcode !== 'number') throw e;
    throw new SqliteError(e.message, codes[e.errcode] ?? codes[e.errcode & 0xff] ?? 'SQLITE_ERROR');
  }
}

function sqliteError(error) {
  if (error?.code !== 'ERR_SQLITE_ERROR' || typeof error.errcode !== 'number') return error;
  return new SqliteError(error.message, codes[error.errcode] ?? codes[error.errcode & 0xff] ?? 'SQLITE_ERROR');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

// better-sqlite3 rules: arrays flatten into anonymous params anywhere, one plain object anywhere is the named params.
// node:sqlite only reads a named object in first position and treats arrays as objects (nodejs/node#67353).
function bindArgs(args) {
  const anon = [];
  let named;
  for (const a of args) {
    if (Array.isArray(a)) for (const v of a) anon.push(v);
    else if (isPlainObject(a)) {
      if (named) throw new TypeError('You cannot specify named parameters in two different objects');
      named = a;
    } else anon.push(a);
  }
  return named ? [named, ...anon] : anon;
}

function parameterTokens(source) {
  const tokens = [];
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < source.length) {
        if (source[i++] !== quote) continue;
        if (source[i] === quote) i++;
        else break;
      }
      continue;
    }
    if (source.startsWith('--', i)) {
      i = source.indexOf('\n', i);
      if (i < 0) break;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    const token = source.slice(i).match(/^(\?(?:\d+)?|[:@$][A-Za-z_][A-Za-z0-9_]*)/)?.[0];
    if (token) {
      tokens.push(token);
      i += token.length;
    } else i++;
  }
  return tokens;
}

function validValue(value) {
  return value == null || ['string', 'number', 'bigint'].includes(typeof value) || value instanceof Uint8Array;
}

function booleanOption(options, key) {
  if (key in options && typeof options[key] !== 'boolean') throw new TypeError(`Expected the "${key}" option to be a boolean`);
  return options[key] || false;
}

function callback(db, fn, { state = false, result = false, safeIntegers = true } = {}) {
  const wrapped = function (...args) {
    if (db._hasCallbackError) throw new Error('callback failed');
    db._callbackDepth++;
    try {
      const current = state ? args[0] : undefined;
      const value = fn(...args.map((value, index) => {
        if (state && index === 0) return value;
        value = blob(value);
        return typeof value === 'bigint' && !safeIntegers ? Number(value) : value;
      }));
      if (state && value === undefined) return current;
      if (result && !validValue(value)) throw new TypeError('User-defined function returned an invalid value');
      return value;
    } catch (error) {
      db._hasCallbackError = true;
      db._callbackError = error;
      throw error instanceof Error ? error : new Error('User-defined function threw an exception');
    } finally {
      db._callbackDepth--;
    }
  };
  Object.defineProperty(wrapped, 'length', { value: fn.length });
  return wrapped;
}

// Parsed once per statement. ?NNN reuses an index, so the count is the highest index, not the number of tokens.
function parameterInfo(source) {
  let anonymous = 0;
  const names = new Set();
  for (const token of parameterTokens(source)) {
    if (token === '?') anonymous++;
    else if (token[0] === '?') anonymous = Math.max(anonymous, Number(token.slice(1)));
    else names.add(token.slice(1));
  }
  return { anonymous, names: [...names] };
}

function validateBindings({ anonymous, names }, args) {
  // Fast path for the common case: only positional scalar values.
  if (!names.length && args.length === anonymous) {
    let scalar = true;
    for (let i = 0; i < args.length && scalar; i++) {
      const v = args[i];
      scalar = v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' || v instanceof Uint8Array;
    }
    if (scalar) return args;
  }
  const packed = bindArgs(args);
  const named = packed.length && isPlainObject(packed[0]) ? packed[0] : null;
  const values = named ? packed.slice(1) : packed;
  for (const value of values) if (!validValue(value)) throw new TypeError('SQLite3 can only bind numbers, strings, bigints, buffers, and null');
  if (values.length !== anonymous) throw new RangeError('Too few parameter values were provided');
  if (names.length && !named) throw new TypeError('Missing named parameters object');
  for (const name of names) {
    if (!(name in named)) throw new RangeError(`Missing named parameter "${name}"`);
    if (!validValue(named[name])) throw new TypeError('SQLite3 can only bind numbers, strings, bigints, buffers, and null');
  }
  return packed;
}

function cloneBound(value) {
  return Buffer.isBuffer(value) ? Buffer.from(value) : value;
}

function blob(value) {
  return value instanceof Uint8Array && !Buffer.isBuffer(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : value;
}

function sqlValue(value, truncate = false) {
  if (value == null) return 'NULL';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buffer = Buffer.from(value);
    const shown = truncate ? buffer.subarray(0, 32) : buffer;
    return `x'${shown.toString('hex')}'${truncate && buffer.length > 32 ? `/*+${buffer.length - 32} bytes*/` : ''}`;
  }
  if (typeof value === 'string') {
    const buffer = Buffer.from(value);
    const shown = truncate && buffer.length > 32 ? buffer.subarray(0, 32).toString() : value;
    return `'${shown.replaceAll("'", "''")}'${truncate && buffer.length > 32 ? `/*+${buffer.length - 32} bytes*/` : ''}`;
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number') return Number.isInteger(value) ? `${value}.0` : String(value);
  return 'NULL';
}

// sqlite3_expanded_sql() is not exposed by node:sqlite until a statement executes.
// Bound statements need it before execution, so expand only parameter tokens while preserving all other SQL.
function expandSql(source, args, truncate = false) {
  const packed = Array.from(args);
  const named = packed.length && isPlainObject(packed[0]) ? packed[0] : null;
  const anon = named ? packed.slice(1) : packed;
  let ai = 0;
  let out = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const start = i++;
      while (i < source.length) {
        if (source[i++] !== quote) continue;
        if (source[i] === quote) i++;
        else break;
      }
      out += source.slice(start, i);
      continue;
    }
    if (source.startsWith('--', i)) {
      const end = source.indexOf('\n', i);
      if (end < 0) return out + source.slice(i);
      out += source.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      const next = end < 0 ? source.length : end + 2;
      out += source.slice(i, next);
      i = next;
      continue;
    }
    const token = source.slice(i).match(/^(\?(\d+)?|[:@$][A-Za-z_][A-Za-z0-9_]*)/)?.[0];
    if (token) {
      let value;
      if (token[0] === '?') value = token.length > 1 ? anon[Number(token.slice(1)) - 1] : anon[ai++];
      else value = named?.[token.slice(1)] ?? named?.[token];
      out += sqlValue(value, truncate);
      i += token.length;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// shortcut: node:sqlite does not expose sqlite3_stmt_readonly(), so Statement.readonly is guessed from the leading keyword; switch to it if Node adds it.
function readonlySql(source) {
  const sql = source.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '').toUpperCase();
  return /^(?:SELECT|VALUES|EXPLAIN|WITH\b|PRAGMA\b)/.test(sql) || /^BEGIN(?!\s+(?:IMMEDIATE|EXCLUSIVE))/.test(sql);
}

function trailingSql(source, consumed) {
  return source.slice(consumed).replace(/(?:\s|;|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/g, '');
}

const GeneratorFunctionPrototype = Object.getPrototypeOf(function* () {});

function tableDefinition(db, name, def) {
  if (typeof def !== 'object' || def === null) throw new TypeError('Expected a table definition object');
  if (!Object.hasOwn(def, 'columns') || !Array.isArray(def.columns)) throw new TypeError('Expected "columns" to be an array');
  const columns = [...def.columns];
  if (columns.some((column) => typeof column !== 'string')) throw new TypeError('Expected every column to be a string');
  if (!columns.length) throw new RangeError('Virtual tables must have at least one column');
  if (new Set(columns).size !== columns.length) throw new TypeError('Virtual table column names must be unique');
  if (!Object.hasOwn(def, 'rows') || typeof def.rows !== 'function' || Object.getPrototypeOf(def.rows) !== GeneratorFunctionPrototype) {
    throw new TypeError('Expected "rows" to be a generator function');
  }
  let parameters;
  if (Object.hasOwn(def, 'parameters')) {
    if (!Array.isArray(def.parameters)) throw new TypeError('Expected "parameters" to be an array');
    parameters = [...def.parameters];
    if (parameters.some((parameter) => typeof parameter !== 'string')) throw new TypeError('Expected every parameter to be a string');
  } else {
    if (!Number.isInteger(def.rows.length) || def.rows.length < 0) throw new TypeError('Expected function.length to be a positive integer');
    parameters = Array.from({ length: def.rows.length }, (_, index) => `$${index + 1}`);
  }
  if (parameters.length > 32) throw new RangeError('Virtual tables cannot have more than 32 parameters');
  if (new Set(parameters).size !== parameters.length) throw new TypeError('Virtual table parameter names must be unique');
  if (parameters.some((parameter) => columns.includes(parameter))) throw new TypeError('Columns and parameters cannot have the same name');
  const directOnly = booleanOption(def, 'directOnly');
  const safeIntegers = Object.hasOwn(def, 'safeIntegers') ? booleanOption(def, 'safeIntegers') : db._safeIntegers;
  const rows = function (...values) {
    const mask = db._activeTableMasks?.get(name.toLowerCase());
    const args = values.map((value, index) => {
      if (value === null && mask && !mask[index]) return undefined;
      if (value instanceof Uint8Array) return Buffer.from(value);
      return typeof value === 'bigint' && !safeIntegers ? Number(value) : value;
    });
    if (args.some((value) => value === null)) return [];
    let iterator;
    try {
      iterator = def.rows(...args)[Symbol.iterator]();
    } catch (error) {
      db._hasCallbackError = true;
      db._callbackError = error;
      throw error instanceof Error ? error : new Error('Virtual table callback failed');
    }
    return {
      next() {
        db._callbackDepth++;
        try {
          const item = iterator.next();
          if (item.done) return item;
          let row = item.value;
          if (Array.isArray(row)) {
            if (row.length !== columns.length) throw new TypeError(`Virtual table module "${name}" yielded an invalid row`);
            row = [...row];
          } else if (row && typeof row === 'object') {
            const keys = Object.keys(row);
            if (keys.length !== columns.length || keys.some((key) => !columns.includes(key))) {
              throw new TypeError(`Virtual table module "${name}" yielded an invalid row`);
            }
            row = columns.map((column) => row[column]);
          } else throw new TypeError(`Virtual table module "${name}" yielded an invalid row`);
          if (row.some((value) => !validValue(value))) {
            throw new TypeError(`Virtual table module "${name}" yielded an invalid value`);
          }
          row = row.map((value) => value === undefined ? null : value);
          return { value: row, done: false };
        } catch (error) {
          db._hasCallbackError = true;
          db._callbackError = error;
          throw error instanceof Error ? error : new Error('Virtual table callback failed');
        } finally {
          db._callbackDepth--;
        }
      },
      return() { return iterator.return?.() || { value: undefined, done: true }; },
      [Symbol.iterator]() { return this; },
    };
  };
  return {
    columns: [
      ...parameters.map((parameter) => ({ name: parameter, type: 'ANY', hidden: true })),
      ...columns.map((column) => ({ name: column, type: 'ANY' })),
    ],
    rows,
    directOnly,
    useBigIntArguments: true,
  };
}

class Statement {
  #s;
  #pluck = false;
  #raw = false;
  #expand = false;
  #bound;
  #isBound = false;
  #busy = false;
  #safeIntegers;
  #params;
  #cols;
  #schema;
  #ddl;
  #otherChanges;

  constructor(db, source) {
    this.database = db;
    this.source = source;
    this.#s = db._call(() => db._native.prepare(source));
    if (trailingSql(source, this.#s.sourceSQL.length)) throw new RangeError('The supplied SQL string contains more than one statement');
    this.#s.setAllowUnknownNamedParameters(true);
    this.#params = parameterInfo(this.#s.sourceSQL);
    this.#cols = this.#s.columns();
    this.#schema = db._schema;
    this.#ddl = /^\s*(?:CREATE|ALTER|DROP)\b/i.test(this.#s.sourceSQL);
    // node:sqlite reports the previous statement's changes for anything but INSERT/UPDATE/DELETE; better-sqlite3 reports 0.
    this.#otherChanges = !/^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(this.#s.sourceSQL);
    this.reader = this.#cols.length > 0;
    this.#s.setReturnArrays(true);
    this.readonly = readonlySql(this.#s.sourceSQL);
    this.#safeIntegers = db._safeIntegers;
    this.#s.setReadBigInts(true);
  }

  #args(a) {
    if (!this.#isBound) return validateBindings(this.#params, a);
    if (a.length) throw new TypeError('This statement already has bound parameters');
    return this.#bound;
  }

  #needReader() {
    if (!this.reader) throw new TypeError('This statement does not return data. Use run() instead');
  }

  #open() {
    this.database._assertOpen();
    if (this.#busy || this.database._callbackDepth) throw new TypeError('This statement is busy executing a query');
  }

  #value(value) {
    value = blob(value);
    return typeof value === 'bigint' && !this.#safeIntegers ? Number(value) : value;
  }

  // Rows are read as arrays and rebuilt here, which is faster than copying node:sqlite's null-prototype objects.
  #row(r) {
    if (r === undefined) return r;
    if (this.#pluck) return this.#value(r[0]);
    if (this.#raw) {
      for (let i = 0; i < r.length; i++) r[i] = this.#value(r[i]);
      return r;
    }
    // Column names are cached; refresh after a schema change on this connection, or a width change from another one.
    if (this.#schema !== this.database._schema || this.#cols.length !== r.length) {
      this.#cols = this.#s.columns();
      this.#schema = this.database._schema;
    }
    const cols = this.#cols;
    const result = {};
    for (let i = 0; i < cols.length; i++) {
      if (this.#expand) (result[cols[i].table || '$'] ||= {})[cols[i].name] = this.#value(r[i]);
      else result[cols[i].name] = this.#value(r[i]);
    }
    return result;
  }

  run(...a) {
    this.#open();
    if (!this.database._unsafe && this.database._iterating) throw new TypeError('This database connection is busy executing a query');
    const args = this.#args(a);
    if (this.database._verbose) this.database._trace(args.length ? expandSql(this.source, args, true) : this.source);
    const changeStatement = this.#otherChanges;
    const before = changeStatement ? this.database._totalChanges() : 0;
    if (this.#ddl) this.database._schema++;
    const r = this.database._statementCall(this.#s.sourceSQL, () => this.#s.run(...args));
    return {
      changes: Number(changeStatement ? this.database._totalChanges() - before : r.changes),
      lastInsertRowid: this.#value(r.lastInsertRowid),
    };
  }

  get(...a) {
    this.#open();
    this.#needReader();
    const args = this.#args(a);
    if (this.database._verbose) this.database._trace(args.length ? expandSql(this.source, args, true) : this.source);
    return this.#row(this.database._statementCall(this.#s.sourceSQL, () => this.#s.get(...args)));
  }

  all(...a) {
    this.#open();
    this.#needReader();
    const args = this.#args(a);
    if (this.database._verbose) this.database._trace(args.length ? expandSql(this.source, args, true) : this.source);
    return this.database._statementCall(this.#s.sourceSQL, () => this.#s.all(...args)).map((r) => this.#row(r));
  }

  iterate(...a) {
    this.#open();
    this.#needReader();
    const args = this.#args(a);
    const it = this.database._call(() => this.#s.iterate(...args));
    const statement = this;
    this.#busy = true;
    this.database._busy++;
    this.database._iterating++;
    let active = true;
    let traced = false;
    const finish = () => {
      if (!active) return;
      active = false;
      statement.#busy = false;
      statement.database._busy--;
      statement.database._iterating--;
    };
    return {
      next() {
        if (!active) return { value: undefined, done: true };
        if (statement.database._callbackDepth) throw new TypeError('This database connection is busy executing a query');
        try {
          if (!traced) {
            traced = true;
            if (statement.database._verbose) statement.database._trace(args.length ? expandSql(statement.source, args, true) : statement.source);
          }
          const item = statement.database._statementCall(statement.#s.sourceSQL, () => it.next());
          if (item.done) {
            item.value = undefined;
            finish();
          }
          else item.value = statement.#row(item.value);
          return item;
        } catch (error) {
          finish();
          throw error;
        }
      },
      return() {
        if (statement.database._callbackDepth) throw new TypeError('This database connection is busy executing a query');
        if (active) it.return?.();
        finish();
        return { value: undefined, done: true };
      },
      [Symbol.iterator]() { return this; },
    };
  }

  get busy() { return this.#busy; }

  pluck(on = true) {
    if (arguments.length && typeof on !== 'boolean') throw new TypeError('Expected first argument to be a boolean');
    if (this.#busy || this.database._callbackDepth) throw new TypeError('This statement is busy executing a query');
    this.#pluck = on;
    if (on) this.#raw = this.#expand = false;
    return this;
  }

  raw(on = true) {
    if (arguments.length && typeof on !== 'boolean') throw new TypeError('Expected first argument to be a boolean');
    if (this.#busy || this.database._callbackDepth) throw new TypeError('This statement is busy executing a query');
    this.#raw = on;
    if (on) this.#pluck = this.#expand = false;
    return this;
  }

  expand(on = true) {
    if (arguments.length && typeof on !== 'boolean') throw new TypeError('Expected first argument to be a boolean');
    if (this.#busy || this.database._callbackDepth) throw new TypeError('This statement is busy executing a query');
    this.#expand = on;
    if (on) this.#pluck = this.#raw = false;
    return this;
  }

  safeIntegers(on = true) {
    if (arguments.length && typeof on !== 'boolean') throw new TypeError('Expected first argument to be a boolean');
    if (this.#busy || this.database._callbackDepth) throw new TypeError('This statement is busy executing a query');
    this.#safeIntegers = on;
    return this;
  }

  bind(...a) {
    this.#open();
    if (this.#isBound) throw new TypeError('The bind() method can only be invoked once per statement object');
    this.#bound = validateBindings(this.#params, a).map((value) => {
      if (!isPlainObject(value)) return cloneBound(value);
      const copy = Object.create(null);
      for (const key of Object.keys(value)) copy[key] = cloneBound(value[key]);
      return copy;
    });
    this.#isBound = true;
    return this;
  }

  columns() {
    this.database._assertOpen();
    if (this.database._callbackDepth) throw new TypeError('This database connection is busy executing a query');
    this.#needReader();
    return this.#s.columns().map((c) => ({ ...c }));
  }

  toString() {
    return this.#isBound && this.database.open ? expandSql(this.source, this.#bound) : this.source;
  }
}

class DatabaseCore {
  constructor(filename = '', options = {}) {
    const serialized = Buffer.isBuffer(filename);
    if (filename == null) filename = '';
    if (options == null) options = {};
    if (!serialized && typeof filename !== 'string') throw new TypeError('Expected first argument to be a string');
    if (typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Expected second argument to be an options object');
    if ('readOnly' in options) throw new TypeError('Misspelled option "readOnly" should be "readonly"');
    for (const key of ['readonly', 'fileMustExist']) {
      if (key in options && typeof options[key] !== 'boolean') throw new TypeError(`Expected the "${key}" option to be a boolean`);
    }
    const timeout = 'timeout' in options ? options.timeout : 5000;
    if (!Number.isInteger(timeout) || timeout < 0) throw new TypeError('Expected the "timeout" option to be a positive integer');
    if (timeout > 0x7fffffff) throw new RangeError('Option "timeout" cannot be greater than 2147483647');
    if ('verbose' in options && options.verbose != null && typeof options.verbose !== 'function') {
      throw new TypeError('Expected the "verbose" option to be a function');
    }
    const originalName = serialized ? ':memory:' : filename;
    const name = originalName.trim();
    const memory = serialized || name === '' || name === ':memory:';
    if (options.readonly && memory && !serialized) throw new TypeError('In-memory/temporary databases cannot be readonly');
    if (!memory && !name.startsWith('file:') && !fs.existsSync(path.dirname(name))) {
      throw new TypeError('Cannot open database because the directory does not exist');
    }
    if (options.fileMustExist && !memory && !fs.existsSync(filename)) {
      throw new SqliteError('unable to open database file', 'SQLITE_CANTOPEN');
    }
    this._native = sqlite(() => new DatabaseSync(memory ? ':memory:' : name, {
      readOnly: !!options.readonly,
      timeout,
      allowExtension: true,
    }));
    this._native.enableLoadExtension(false);
    if (serialized) sqlite(() => this._native.deserialize(filename));
    // node:sqlite deserializes into a writable connection; query_only makes SQLite itself reject writes.
    if (serialized && options.readonly) this._native.exec('PRAGMA query_only = ON');
    this._safeIntegers = false;
    this._schema = 0;
    this._busy = 0;
    this._iterating = 0;
    this._unsafe = false;
    this._callbackDepth = 0;
    this._hasCallbackError = false;
    this._callbackError = undefined;
    this._moduleFactories = new Map();
    this._eponymousModules = new Set();
    this._tableParameters = new Map();
    this._activeTableMasks = null;
    this._moduleId = 0;
    this._verbose = options.verbose || null;
    this.name = serialized ? ':memory:' : name;
    this.memory = memory;
    this.readonly = !!options.readonly;
    try {
      sqlite(() => this._native.exec('PRAGMA cache_size = -16000'));
    } catch (error) {
      if (!(error instanceof SqliteError) || error.code !== 'SQLITE_BUSY') throw error;
    }
    this._changes = null;
  }

  get open() {
    return this._native.isOpen;
  }

  get inTransaction() {
    return this.open && this._native.isTransaction;
  }

  _assertOpen() {
    if (!this.open) throw new TypeError('The database connection is not open');
  }

  _assertReady() {
    this._assertOpen();
    if (!this._unsafe && (this._busy || this._callbackDepth)) throw new TypeError('This database connection is busy executing a query');
  }

  _call(fn) {
    this._busy++;
    try {
      return sqlite(fn);
    } catch (error) {
      if (this._hasCallbackError) {
        const callbackError = this._callbackError;
        this._hasCallbackError = false;
        this._callbackError = undefined;
        throw callbackError;
      }
      throw error;
    } finally {
      this._busy--;
    }
  }

  _statementCall(source, fn) {
    if (!this._tableParameters.size) return this._call(fn);
    const previous = this._activeTableMasks;
    this._activeTableMasks = this._tableMasks(source);
    try {
      return this._call(fn);
    } finally {
      this._activeTableMasks = previous;
    }
  }

  _tableMasks(source, rejectUnsupported = false) {
    const masks = new Map();
    for (const [name, parameters] of this._tableParameters) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const from = new RegExp(`\\b(?:FROM|JOIN)\\s+["\\\`]?(?:${escaped})["\\\`]?(?:\\s*\\(([^)]*)\\))?`, 'i').exec(source);
      if (!from) continue;
      const mask = Array(parameters.length).fill(false);
      if (from[1] !== undefined && from[1].trim()) {
        const count = from[1].split(',').length;
        for (let i = 0; i < Math.min(count, mask.length); i++) mask[i] = true;
      }
      for (let i = 0; i < parameters.length; i++) {
        const id = parameters[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const comparison = new RegExp(`["\\\`]?${id}["\\\`]?\\s*(=|IS|<|>)`, 'i').exec(source);
        if (!comparison) continue;
        if (comparison[1] !== '=' && rejectUnsupported) throw new SqliteError('unsupported constraint operator', 'SQLITE_ERROR');
        if (comparison[1] === '=') mask[i] = true;
      }
      masks.set(name, mask);
    }
    return masks;
  }

  _trace(source) {
    if (this._verbose) Reflect.apply(this._verbose, undefined, [source]);
  }

  _totalChanges() {
    return (this._changes ||= this._native.prepare('SELECT total_changes() AS value')).get().value;
  }

  prepare(source) {
    this._assertOpen();
    if (this._callbackDepth) throw new TypeError('This database connection is busy executing a query');
    if (typeof source !== 'string') throw new TypeError('Expected first argument to be a string');
    this._tableMasks(source, true);
    let statement;
    try {
      statement = new Statement(this, source);
    } catch (error) {
      if (error instanceof TypeError && /contains no statements/.test(error.message)) throw new RangeError('The supplied SQL string contains no statements');
      throw error;
    }
    return statement;
  }

  exec(source) {
    this._assertReady();
    if (typeof source !== 'string') throw new TypeError('Expected first argument to be a string');
    this._trace(source);
    source = this._virtualTableSql(source);
    this._schema++; // exec may change the schema; prepared statements refresh their column names
    this._call(() => this._native.exec(source));
    return this;
  }

  pragma(source, options = {}) {
    this._assertReady();
    if (typeof source !== 'string') throw new TypeError('Expected first argument to be a string');
    if (options == null) options = {};
    if (typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Expected second argument to be an options object');
    if ('simple' in options && typeof options.simple !== 'boolean') throw new TypeError('Expected the "simple" option to be a boolean');
    const simple = options.simple || false;
    const s = this.prepare(`PRAGMA ${source}`);
    if (!s.reader) return void s.run(), simple ? undefined : [];
    return simple ? s.pluck().get() : s.all();
  }

  transaction(fn) {
    this._assertReady();
    if (typeof fn !== 'function') throw new TypeError('Expected first argument to be a function');
    const db = this;
    // Nested calls use a savepoint; SQLite resolves a repeated savepoint name to the innermost one.
    const make = (begin) =>
      function (...args) {
        const nested = db.inTransaction;
        db.exec(nested ? 'SAVEPOINT bns' : begin);
        try {
          const result = fn.apply(this, args);
          if (result && typeof result.then === 'function') {
            throw new TypeError('Transaction function cannot return a promise');
          }
          db.exec(nested ? 'RELEASE bns' : 'COMMIT');
          return result;
        } catch (err) {
          if (db.inTransaction) db.exec(nested ? 'ROLLBACK TO bns; RELEASE bns' : 'ROLLBACK');
          throw err;
        }
      };
    const variants = {
      default: make('BEGIN'),
      deferred: make('BEGIN DEFERRED'),
      immediate: make('BEGIN IMMEDIATE'),
      exclusive: make('BEGIN EXCLUSIVE'),
    };
    for (const v of Object.values(variants)) Object.defineProperties(v, {
      default: { value: variants.default }, deferred: { value: variants.deferred },
      immediate: { value: variants.immediate }, exclusive: { value: variants.exclusive },
      database: { value: this, enumerable: true },
    });
    return variants.default;
  }

  explain(source) {
    this._assertOpen();
    if (typeof source !== 'string') throw new TypeError('Expected first argument to be a string');
    let index = 0;
    const tokens = parameterTokens(source);
    for (const token of tokens) {
      const at = source.indexOf(token, index);
      source = source.slice(0, at) + 'NULL' + source.slice(at + token.length);
      index = at + 4;
    }
    return this.prepare(`EXPLAIN ${source}`).all();
  }

  function(name, options, fn) {
    this._assertReady();
    if (typeof options === 'function') [fn, options] = [options, {}];
    if (options == null) options = {};
    if (typeof name !== 'string') throw new TypeError('Expected first argument to be a string');
    if (typeof fn !== 'function') throw new TypeError('Expected last argument to be a function');
    if (typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Expected second argument to be an options object');
    if (!name) throw new TypeError('User-defined function name cannot be an empty string');
    const varargs = booleanOption(options, 'varargs');
    const deterministic = booleanOption(options, 'deterministic');
    const directOnly = booleanOption(options, 'directOnly');
    const safeIntegers = 'safeIntegers' in options ? booleanOption(options, 'safeIntegers') : this._safeIntegers;
    if (!varargs) {
      if (!Number.isInteger(fn.length) || fn.length < 0) throw new TypeError('Expected function.length to be a positive integer');
      if (fn.length > 100) throw new RangeError('User-defined functions cannot have more than 100 arguments');
    }
    this._native.function(name, { varargs, deterministic, directOnly, useBigIntArguments: true }, callback(this, fn, { result: true, safeIntegers }));
    return this;
  }

  aggregate(name, options) {
    this._assertReady();
    if (typeof name !== 'string') throw new TypeError('Expected first argument to be a string');
    if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new TypeError('Expected second argument to be an options object');
    if (!name) throw new TypeError('User-defined function name cannot be an empty string');
    const step = options.step;
    const inverse = options.inverse;
    const result = options.result;
    if (typeof step !== 'function') throw new TypeError('Missing required option "step"');
    if (inverse != null && typeof inverse !== 'function') throw new TypeError('Expected the "inverse" option to be a function');
    if (result != null && typeof result !== 'function') throw new TypeError('Expected the "result" option to be a function');
    const varargs = booleanOption(options, 'varargs');
    const deterministic = booleanOption(options, 'deterministic');
    const directOnly = booleanOption(options, 'directOnly');
    const safeIntegers = 'safeIntegers' in options ? booleanOption(options, 'safeIntegers') : this._safeIntegers;
    if (!varargs) {
      for (const fn of inverse ? [step, inverse] : [step]) {
        if (!Number.isInteger(fn.length) || fn.length < 0) throw new TypeError('Expected function.length to be a positive integer');
      }
      if (Math.max(step.length, inverse?.length || 0) - 1 > 100) throw new RangeError('User-defined functions cannot have more than 100 arguments');
    }
    const nativeOptions = {
      start: typeof options.start === 'function'
        ? callback(this, options.start, { safeIntegers })
        : ('start' in options && options.start === undefined ? callback(this, () => undefined, { safeIntegers }) : ('start' in options ? options.start : null)),
      step: callback(this, step, { state: true, safeIntegers }),
      result: callback(this, result || ((value) => value), { result: true, safeIntegers }),
      varargs,
      deterministic,
      directOnly,
      useBigIntArguments: true,
    };
    if (inverse) nativeOptions.inverse = callback(this, inverse, { state: true, safeIntegers });
    this._native.aggregate(name, nativeOptions);
    return this;
  }

  table(name, factory) {
    this._assertReady();
    if (typeof name !== 'string') throw new TypeError('Expected first argument to be a string');
    if (!name) throw new TypeError('Virtual table module name cannot be an empty string');
    if (typeof factory === 'function') {
      this._moduleFactories.set(name.toLowerCase(), factory);
      return this;
    }
    if (typeof factory !== 'object' || factory === null) throw new TypeError('Expected second argument to be a function or table definition object');
    const definition = tableDefinition(this, name, factory);
    this._call(() => this._native.createModule(name, definition));
    this._eponymousModules.add(name.toLowerCase());
    this._tableParameters.set(name.toLowerCase(), (factory.parameters || Array.from({ length: factory.rows.length }, (_, index) => `$${index + 1}`)).slice());
    return this;
  }

  _virtualTableSql(source) {
    const match = /CREATE\s+VIRTUAL\s+TABLE\s+([^\s]+)\s+USING\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?/i.exec(source);
    if (!match) return source;
    const [, tableName, moduleName, argumentSource = ''] = match;
    const key = moduleName.toLowerCase();
    if (this._eponymousModules.has(key)) throw new SqliteError('virtual table modules registered with an object are eponymous-only', 'SQLITE_ERROR');
    const factory = this._moduleFactories.get(key);
    if (!factory) return source;
    const args = argumentSource ? argumentSource.split(',').map((value) => value.trim()) : [];
    const definition = factory.apply({ module: moduleName, database: 'main', table: tableName.replace(/^['"`]|['"`]$/g, '') }, args);
    const internalName = `__bns_${++this._moduleId}`;
    this._call(() => this._native.createModule(internalName, tableDefinition(this, moduleName, definition)));
    return source.slice(0, match.index) + `CREATE VIRTUAL TABLE ${tableName} USING "${internalName}"` + source.slice(match.index + match[0].length);
  }

  loadExtension(filename, entryPoint) {
    this._assertReady();
    if (typeof filename !== 'string') throw new TypeError('Expected first argument to be a string');
    if (entryPoint !== undefined && typeof entryPoint !== 'string') throw new TypeError('Expected second argument to be a string');
    this._native.enableLoadExtension(true);
    try {
      this._call(() => this._native.loadExtension(filename, entryPoint));
    } finally {
      this._native.enableLoadExtension(false);
    }
    return this;
  }

  serialize(options = {}) {
    this._assertReady();
    if (options == null) options = {};
    if (typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Expected first argument to be an options object');
    const attached = Object.hasOwn(options, 'attached') ? options.attached : 'main';
    if (typeof attached !== 'string') throw new TypeError('Expected the "attached" option to be a string');
    if (!attached) throw new TypeError('The "attached" option cannot be an empty string');
    return Buffer.from(this._call(() => this._native.serialize(attached)));
  }

  async backup(filename, options = {}) {
    this._assertOpen();
    if (options == null) options = {};
    if (typeof filename !== 'string') throw new TypeError('Expected first argument to be a string');
    if (typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Expected second argument to be an options object');
    filename = filename.trim();
    if (!filename) throw new TypeError('Backup filename cannot be an empty string');
    if (filename === ':memory:') throw new TypeError('Invalid backup filename ":memory:"');
    const attached = Object.hasOwn(options, 'attached') ? options.attached : 'main';
    const progress = Object.hasOwn(options, 'progress') ? options.progress : null;
    if (typeof attached !== 'string' || !attached) throw new TypeError('Expected the "attached" option to be a non-empty string');
    if (progress != null && typeof progress !== 'function') throw new TypeError('Expected the "progress" option to be a function');
    try {
      await fs.promises.access(path.dirname(filename));
    } catch {
      throw new TypeError('Cannot save backup because the directory does not exist');
    }
    const isNew = !fs.existsSync(filename);
    const escaped = attached.replaceAll('"', '""');
    let rate = 0;
    let useDefault = true;
    let copiedPages = 0;
    try {
      while (true) {
        this._assertOpen();
        const totalPages = Number(this._native.prepare(`PRAGMA "${escaped}".page_count`).get().page_count);
        copiedPages = Math.min(totalPages, copiedPages + rate);
        const remainingPages = totalPages - copiedPages;
        if (!remainingPages) {
          const transferred = await sqliteBackup(this._native, filename, { source: attached, rate: 0x7fffffff });
          return { totalPages: transferred, remainingPages: 0 };
        }
        if (useDefault) {
          useDefault = false;
          rate = 100;
        }
        if (progress) {
          const value = Reflect.apply(progress, undefined, [{ totalPages, remainingPages }]);
          if (value !== undefined) {
            if (typeof value !== 'number' || Number.isNaN(value)) throw new TypeError('Expected progress callback to return a number or undefined');
            rate = Math.max(0, Math.min(0x7fffffff, Math.round(value)));
          }
        }
        await new Promise(setImmediate);
      }
    } catch (error) {
      if (isNew) await fs.promises.unlink(filename).catch(() => {});
      throw sqliteError(error);
    }
  }

  unsafeMode(on = true) {
    this._assertOpen();
    if (arguments.length && typeof on !== 'boolean') throw new TypeError('Expected first argument to be a boolean');
    this._unsafe = on;
    this._native.enableDefensive(!on);
    return this;
  }

  defaultSafeIntegers(on = true) {
    if (arguments.length && typeof on !== 'boolean') throw new TypeError('Expected first argument to be a boolean');
    this._safeIntegers = on;
    return this;
  }

  close() {
    if (this.open && this._busy) throw new TypeError('This database connection is busy executing a query');
    if (this.open) sqlite(() => this._native.close());
    return this;
  }
}

const Database = new Proxy(DatabaseCore, {
  apply(Target, receiver, args) { return Reflect.construct(Target, args, Database); },
});
Object.defineProperty(DatabaseCore.prototype, 'constructor', { value: Database, writable: true });

module.exports = Database;
module.exports.SqliteError = SqliteError;
