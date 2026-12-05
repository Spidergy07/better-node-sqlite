'use strict';
// ORMs written for better-sqlite3, given this package instead.
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('..');

// Drizzle's driver does require('better-sqlite3') itself; point that at this package, like an npm alias would.
require('node:module').registerHooks({
  resolve: (specifier, context, next) => next(specifier === 'better-sqlite3' ? require.resolve('..') : specifier, context),
});

test('Drizzle better-sqlite3 driver', async () => {
  const { drizzle } = require('drizzle-orm/better-sqlite3');
  const { sqliteTable, integer, text } = require('drizzle-orm/sqlite-core');
  const { eq } = require('drizzle-orm');
  const client = new Database(':memory:');
  client.exec('create table person (id integer primary key, name text)');
  const person = sqliteTable('person', { id: integer('id').primaryKey(), name: text('name') });
  const db = drizzle(client);
  db.insert(person).values([{ name: 'a' }, { name: 'b' }]).run();
  assert.deepEqual(db.select().from(person).where(eq(person.name, 'b')).all(), [{ id: 2, name: 'b' }]);
  db.transaction((tx) => { tx.insert(person).values({ name: 'c' }).run(); });
  assert.equal(db.select().from(person).all().length, 3);
});

test('Knex better-sqlite3 client', async () => {
  const Client = require('knex/lib/dialects/better-sqlite3');
  class NodeSqliteClient extends Client { _driver() { return Database; } }
  const knex = require('knex')({ client: NodeSqliteClient, connection: { filename: ':memory:' }, useNullAsDefault: true });
  await knex.schema.createTable('person', (t) => { t.increments('id'); t.string('name'); });
  await knex('person').insert([{ name: 'a' }, { name: 'b' }]);
  assert.deepEqual(await knex('person').where({ name: 'b' }).select('id', 'name'), [{ id: 2, name: 'b' }]);
  await knex.transaction(async (trx) => { await trx('person').insert({ name: 'c' }); });
  assert.equal((await knex('person').count({ n: '*' }))[0].n, 3);
  await knex.destroy();
});

test('Prisma better-sqlite3 driver adapter', async () => {
  const { PrismaBetterSqlite3 } = require('@prisma/adapter-better-sqlite3');
  const adapter = await new PrismaBetterSqlite3({ url: ':memory:' }).connect();
  const str = { scalarType: 'string', arity: 'scalar' };
  const insert = (name, q = adapter) => q.executeRaw({ sql: 'insert into person (name) values (?)', args: [name], argTypes: [str] });
  const count = async () => (await adapter.queryRaw({ sql: 'select count(*) as n from person', args: [], argTypes: [] })).rows[0][0];

  await adapter.executeScript('create table person (id integer primary key, name text unique not null)');
  assert.equal(await insert('a'), 1);
  await insert('b');
  const r = await adapter.queryRaw({ sql: 'select id, name from person where name = ?', args: ['b'], argTypes: [str] });
  assert.deepEqual(r.columnNames, ['id', 'name']);
  assert.deepEqual(r.rows, [[2, 'b']]);

  // Prisma maps errors from better-sqlite3's code names, so these must match.
  await assert.rejects(insert('a'), (e) => e.cause?.kind === 'UniqueConstraintViolation');
  await assert.rejects(insert(null), (e) => e.cause?.kind === 'NullConstraintViolation');

  const tx = await adapter.startTransaction();
  await insert('c', tx);
  // Prisma's engine sends ROLLBACK itself, then calls rollback() to release the adapter's lock.
  await tx.executeRaw({ sql: 'ROLLBACK', args: [], argTypes: [] });
  await tx.rollback();
  assert.equal(await count(), 2);
  await adapter.dispose();
});
