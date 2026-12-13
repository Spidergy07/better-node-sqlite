# better-node-sqlite

[![ci](https://github.com/Spidergy07/better-node-sqlite/actions/workflows/ci.yml/badge.svg)](https://github.com/Spidergy07/better-node-sqlite/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/better-node-sqlite)](https://www.npmjs.com/package/better-node-sqlite) [![downloads](https://img.shields.io/npm/dm/better-node-sqlite)](https://www.npmjs.com/package/better-node-sqlite)

The `better-sqlite3` API, running on Node's built-in `node:sqlite`. Nothing to compile: no node-gyp, no prebuilt binaries, no Python or Visual Studio on Windows, no rebuild for Electron or a new Node major.

```sh
npm install better-node-sqlite
```

It needs Node 24 or newer. Use it in place of `better-sqlite3`:

```js
const Database = require('better-node-sqlite');
const db = new Database('app.db');
const row = db.prepare('select * from users where id = ?').get(1);
```

To fix a dependency that pulls in `better-sqlite3` and fails to install, alias it in your `package.json` without touching its code. npm then installs this package wherever `better-sqlite3` was asked for, with no native build:

```json
{ "overrides": { "better-sqlite3": "npm:better-node-sqlite" } }
```

If a library only lists `better-sqlite3` as a peer dependency (Drizzle does), add the alias as your own dependency too, and point the override at it so npm accepts it for the peer range:

```json
{
  "dependencies": { "better-sqlite3": "npm:better-node-sqlite@^0.1.1" },
  "overrides": { "better-sqlite3": "$better-sqlite3" }
}
```

This also works in Electron's main process (tested on Electron 45), with no `electron-rebuild`.

## Why

`node:sqlite` is close to a drop-in replacement, but it binds parameters differently ([nodejs/node#67353](https://github.com/nodejs/node/issues/67353)), returns null-prototype rows, and lacks `transaction()`, `pragma()`, `pluck()` and the rest. Kysely, Knex, Drizzle and Prisma were written against `better-sqlite3`, so they can't take a `node:sqlite` database as is. This package adds what they expect on top of `node:sqlite`.

## Works with

Tested in `test/` with no changes to the libraries:

- Kysely: `new SqliteDialect({ database: new Database(file) })`
- Drizzle: `drizzle-orm/better-sqlite3` (it imports `better-sqlite3` as a peer dependency, so use the dependency + override form above)
- Prisma 7: `@prisma/adapter-better-sqlite3`, with the `overrides` alias above (the adapter depends on `better-sqlite3` directly); unique and not-null violations map to Prisma's error kinds
- Knex: subclass the better-sqlite3 client and return this package from `_driver()`

```js
const Client = require('knex/lib/dialects/better-sqlite3');
class NodeSqliteClient extends Client { _driver() { return require('better-node-sqlite'); } }
const knex = require('knex')({ client: NodeSqliteClient, connection: { filename: 'app.db' }, useNullAsDefault: true });
```

## Supported

- `new Database(fileOrBuffer, { readonly, fileMustExist, timeout, verbose })`, with or without `new`
- `prepare`, `exec`, `pragma` (with `simple`), `explain`, `transaction` (+ `deferred` / `immediate` / `exclusive`, nesting through savepoints)
- `function`, `aggregate`, `table`, `backup`, `serialize`, `loadExtension`, `unsafeMode`, `defaultSafeIntegers`, `close`, `open`, `inTransaction`
- Statement: `run`, `get`, `all`, `iterate`, `pluck`, `expand`, `raw`, `safeIntegers`, `bind`, `columns`, `toString`, `busy`, `reader`, `readonly`, `source`
- better-sqlite3 parameter binding: arrays and one named-parameter object, in any position
- Buffers for BLOB inputs, rows, function/aggregate arguments and serialized databases
- `SqliteError` with better-sqlite3's `code` names (`SQLITE_CONSTRAINT_UNIQUE`, `SQLITE_BUSY`, ...); errors thrown inside your own SQL functions pass through as is

## Not supported

- Opening a database from file descriptors; `node:sqlite` has no equivalent
- The `nativeBinding` option; there is no native addon
- `UPDATE ... LIMIT` and `DELETE ... LIMIT`; Node's SQLite build leaves out `SQLITE_ENABLE_UPDATE_DELETE_LIMIT`
- `Statement.readonly` is inferred from the statement's first keyword, because `node:sqlite` does not expose `sqlite3_stmt_readonly()`

## Compatibility

`npm run test:upstream` runs better-sqlite3's own test suite against this package. On Node 26.13.1 it passes 320 of 361. The 41 failures: 35 file-descriptor tests, 2 native entrypoint/binding tests, 2 that need better-sqlite3's compiled test extension, and 2 `UPDATE`/`DELETE ... LIMIT` tests.

CI runs that suite on every push and every Monday against the newest Node 26 release, and fails if fewer than 320 tests pass. The package's own tests run on Linux, macOS and Windows with Node 24 and 26.

## Performance

Overhead compared with calling `node:sqlite` directly (`node bench/overhead.js`, Node 26, Apple M-series, in-memory database, 10k rows):

| Case | node:sqlite | better-node-sqlite |
|---|---|---|
| `get` by primary key, 100k times | 62 ms | 66 ms |
| `all` over 10k rows, 20 times | 75 ms | 83 ms |
| `iterate` over 10k rows, 20 times | 100 ms | 105 ms |
| `run` insert, 100k in one transaction | 25 ms | 32 ms |

## Reporting a difference

If code that works with `better-sqlite3` behaves differently here, [open an issue](https://github.com/Spidergy07/better-node-sqlite/issues) with a short snippet and your Node version.

## License

MIT
