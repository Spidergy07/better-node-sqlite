'use strict';
// The point of the package: an ORM written for better-sqlite3 runs unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Kysely, SqliteDialect } = require('kysely');
const Database = require('..');

test('Kysely SqliteDialect works without changes', async () => {
  const db = new Kysely({ dialect: new SqliteDialect({ database: new Database(':memory:') }) });
  await db.schema.createTable('person').addColumn('id', 'integer', (c) => c.primaryKey()).addColumn('name', 'text').execute();
  await db.insertInto('person').values([{ name: 'a' }, { name: 'b' }]).execute();
  const rows = await db.selectFrom('person').select(['id', 'name']).where('name', '=', 'b').execute();
  assert.deepEqual(rows, [{ id: 2, name: 'b' }]);
  await db.destroy();
});
